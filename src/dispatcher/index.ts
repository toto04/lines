/** Runs on plain Node as well as Bun: no dependencies, only syntax Node can strip, and imports with their extension. */
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { Dispatcher, type Lines, Unreachable } from "./dispatch.ts";
import { GitHub } from "./github.ts";
import { relay } from "./relay.ts";
import { exec, T3 } from "./t3.ts";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};
const base = need("LINES_URL").replace(/\/$/, "");
/** What the page calls this machine: the name you give it, or else what it calls itself. */
const box = process.env.LINES_BOX?.trim();
const called = new URLSearchParams(box ? { name: box } : { host: hostname().replace(/\.(local|lan|home)$/i, "") });
const headers = {
  authorization: `Bearer ${need("LINES_AGENT_TOKEN")}`,
  "content-type": "application/json",
  ...(process.env.ACCESS_CLIENT_ID
    ? { "cf-access-client-id": process.env.ACCESS_CLIENT_ID, "cf-access-client-secret": need("ACCESS_CLIENT_SECRET") }
    : {}),
};

async function api<T>(path: string, body?: unknown): Promise<T> {
  // Without a valid service token, Cloudflare Access answers with a redirect to its sign-in page.
  const res = await fetch(`${base}/api/dispatch/${path}`, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
  }).catch((e: Error) => {
    throw new Unreachable(`Lines can't be reached. ${e.message}`);
  });
  if (!res.ok)
    throw new (res.status >= 500 || res.status < 400 ? Unreachable : Error)(
      `Lines answered ${res.status}${res.status >= 300 && res.status < 400 ? " (Cloudflare Access refused the service token)" : ""}`,
    );
  return (await res.json()) as T;
}
const lines: Lines = {
  // Lines keeps back what a version can't do yet: 2 can wake agents and ask for reviews, 3 can assign and settle. 4 checks
  // the PR head for automatic review requests. 5 says when it begins something, so Lines doesn't have to guess what
  // happened to it.
  poll: () => api(`poll?v=5&${called}`),
  attempt: async (id, asks, previous, observed) => (await api<{ go: boolean }>("attempt", { id, asks, previous, ...observed })).go,
  unclear: async (id, how) => void (await api("sent", { id, unclear: how })),
  update: async (u) => void (await api("update", u)),
  sent: async (id, busy, error, reviewBase) => void (await api("sent", { id, busy, error, reviewBase })),
};
/** The organization the jobs are about, and who does them. */
let now: { org: string; d: Dispatcher } | undefined;
function start(org: string) {
  const gh = new GitHub(org, exec);
  return new Dispatcher(lines, new T3({ org }), gh.comment, gh.defaultBranch, gh.askReview, gh.assign, gh.readReviewPull, gh);
}
console.log(`Dispatcher: ${base} → T3 Code`);
// Optional: the Lines MCP server for the agents on this machine, at http://127.0.0.1:<port>/mcp.
const port = process.env.LINES_MCP_PORT;
if (port) relay(`${base}/mcp`, headers).listen(Number(port), "127.0.0.1", () => console.log(`MCP: http://127.0.0.1:${port}/mcp`));
let looked = 0;
let wait = 0;
for (;;) {
  try {
    const { jobs, watch, org } = await lines.poll();
    // Another organization means another database, and what is remembered about jobs from the last one is worth nothing there.
    if (!now || (org && now.org.toLowerCase() !== org.toLowerCase())) {
      if (!org) throw new Error("Lines doesn't say which organization it is about, so it's older than this dispatcher. Update the server");
      now = { org, d: start(org) };
    }
    const { d } = now;
    await d.batch(jobs);
    // Only now: a job that fails is tried again after longer and longer waits, which gives T3 Code time to restart.
    wait = 0;
    if (Date.now() - looked > 20_000) {
      looked = Date.now();
      await d.watch(watch);
    }
  } catch (e) {
    wait = Math.min(60, wait * 2 || 2);
    console.error(e instanceof Error ? e.message : e, `(next try in ${wait}s)`);
    await sleep(wait * 1000);
  }
}
