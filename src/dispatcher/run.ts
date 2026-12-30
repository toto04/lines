/** The dispatcher at work: it asks Lines for jobs, does them, and says how they went. */
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { BOX_VERSION } from "../shared/box.ts";
import { Dispatcher, type Lines, Unreachable } from "./dispatch.ts";
import { GitHub } from "./github.ts";
import type { Now } from "./now.ts";
import { relay } from "./relay.ts";
import { exec, T3 } from "./t3.ts";

/** Lines doesn't know this machine any more. Nothing else that it asked for is done then. */
export class Gone extends Unreachable {}

/** What a machine calls itself. */
export const host = () => hostname().replace(/\.(local|lan|home)$/i, "");

export interface Way {
  /** The address of Lines. */
  url: string;
  token: string;
  /** What the page calls this machine, if that isn't what it calls itself. */
  name?: string;
  /** What Cloudflare Access wants to see, where it's in front of Lines. */
  access?: Record<string, string>;
  /** Where the agents on this machine find the Lines MCP server: http://127.0.0.1:<port>/mcp. */
  mcp?: number;
  /** The token came with a code, so nobody can put it right in the settings: `run` ends once Lines doesn't know it. */
  linked?: boolean;
  /** Hears how it goes, each time that changes. */
  tell?: (news: Pick<Now, "name" | "trouble" | "mcp">) => void;
}

export async function run(way: Way): Promise<never> {
  const called = new URLSearchParams(way.name ? { name: way.name } : { host: host() });
  const headers = { authorization: `Bearer ${way.token}`, "content-type": "application/json", ...way.access };

  async function api<T>(path: string, body?: unknown): Promise<T> {
    // Without a valid service token, Cloudflare Access answers with a redirect to its sign-in page.
    const res = await fetch(`${way.url}/api/dispatch/${path}`, {
      method: body ? "POST" : "GET",
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    }).catch((e: Error) => {
      throw new Unreachable(`Lines can't be reached. ${e.message}`);
    });
    // Only when Lines says so itself. One that has just started without its database, or something in front of it, may say 401 too.
    if (res.status === 401 && way.linked) {
      const { revoked } = (await res.json().catch(() => ({}))) as { revoked?: boolean };
      throw revoked ? new Gone("Lines doesn't know this machine any more") : new Unreachable("Lines answered 401");
    }
    const elsewhere = way.access
      ? "Cloudflare Access refused the service token"
      : "something in front of it wants a sign-in, or it has moved";
    if (!res.ok)
      throw new (res.status >= 500 || res.status < 400 ? Unreachable : Error)(
        `Lines answered ${res.status}${res.status >= 300 && res.status < 400 ? ` (${elsewhere})` : ""}`,
      );
    return (await res.json()) as T;
  }
  /** The first answer comes at once, so that whoever has just started it knows that it works. */
  let first = way.linked;
  const lines: Lines = {
    // Lines keeps back what a version can't do yet: 2 can wake agents and ask for reviews, 3 can assign and settle. 4 checks
    // the PR head for automatic review requests. 5 says when it begins something, so Lines doesn't have to guess what
    // happened to it. 6 is the first that people get from their Lines.
    poll: () => api(`poll?v=${BOX_VERSION}&${called}${first ? "&first=1" : ""}`),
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
  console.log(`Dispatcher: ${way.url} → T3 Code`);
  const mcp = way.mcp;
  const local = mcp === undefined ? null : relay(`${way.url}/mcp`, headers);
  const listen = () => local?.listen(mcp, "127.0.0.1");
  local?.on("listening", () => {
    console.log(`MCP: http://127.0.0.1:${mcp}/mcp`);
    way.tell?.({ mcp: undefined });
  });
  let taken = false;
  local?.on("error", (e) => {
    if (!way.linked) throw e;
    // Jobs don't need it. Whatever has the port may go.
    if (!taken) console.error(`Agents here can't reach Lines: ${e.message}. Trying again every 30s`);
    taken = true;
    way.tell?.({ mcp: e.message });
    setTimeout(listen, 30_000).unref();
  });
  listen();
  let looked = 0;
  let wait = 0;
  for (;;) {
    try {
      const { jobs, watch, org, name } = await lines.poll().catch((e: Error) => {
        way.tell?.({ trouble: e.message });
        throw e;
      });
      first = false;
      way.tell?.({ name: name ?? host(), trouble: undefined });
      // Another organization means another database, and what is remembered about jobs from the last one is worth nothing there.
      if (!now || (org && now.org.toLowerCase() !== org.toLowerCase())) {
        if (!org)
          throw new Error("Lines doesn't say which organization it is about, so it's older than this dispatcher. Update the server");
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
      if (e instanceof Gone) {
        local?.close();
        throw e;
      }
      wait = Math.min(60, wait * 2 || 2);
      console.error(e instanceof Error ? e.message : e, `(next try in ${wait}s)`);
      await sleep(wait * 1000);
    }
  }
}
