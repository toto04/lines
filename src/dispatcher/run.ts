/** The dispatcher at work: it asks Lines for jobs, does them, and says how they went. */
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { BOX_VERSION } from "../shared/box.ts";
import { Dispatcher, type Lines, Unreachable } from "./dispatch.ts";
import { GitHub, type Owner } from "./github.ts";
import type { Now } from "./now.ts";
import { relay } from "./relay.ts";
import { exec, T3 } from "./t3.ts";

/** Lines doesn't know this machine any more. Nothing else that it asked for is done then. */
export class Gone extends Unreachable {}

/** How often it looks which repos are here. */
const LOOK_FOR_REPOS = 60_000;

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
  /** The organization and the person it was linked for. It works for no other organization, whatever Lines says later. */
  org?: string;
  login?: string;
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
  let owner: Owner = { login: way.login };
  /** The first answer comes at once, so that whoever has just started it knows that it works. */
  let first = way.linked;
  const lines: Lines = {
    // Lines keeps back what a version can't do yet: 2 can wake agents and ask for reviews, 3 can assign and settle. 4 checks
    // the PR head for automatic review requests. 5 says when it begins something, so Lines doesn't have to guess what
    // happened to it. 6 is the first that people get from their Lines, and 8 says which repos it has.
    poll: () => api(`poll?v=${BOX_VERSION}&${called}${first ? "&first=1" : ""}`),
    attempt: async (id, asks, previous, observed) => (await api<{ go: boolean }>("attempt", { id, asks, previous, ...observed })).go,
    unclear: async (id, how) => void (await api("sent", { id, unclear: how })),
    update: async (u) => void (await api("update", u)),
    sent: async (id, busy, error, reviewBase) => void (await api("sent", { id, busy, error, reviewBase })),
  };
  /** The organization the jobs are about, and who does them. */
  let now: { org: string; t3: T3; d: Dispatcher } | undefined;
  function start(org: string) {
    const gh = new GitHub(org, exec, () => owner);
    const t3 = new T3({ org });
    const d = new Dispatcher(lines, t3, gh.comment, gh.defaultBranch, gh.askReview, gh.assign, gh.readReviewPull, gh, gh.isOwner);
    return { org, t3, d };
  }
  /** Lines says before an agent is sent when its repo isn't here. No job waits for this, and none fails because of it. */
  let looking = false;
  let lookedForRepos = 0;
  let trouble = "";
  async function tellRepos(t3: T3) {
    if (looking || Date.now() - lookedForRepos < LOOK_FOR_REPOS) return;
    looking = true;
    try {
      const repos = await t3.ready();
      // They can be another organization's by now.
      if (now?.t3 === t3) await api("repos", { repos });
      trouble = "";
    } catch (e) {
      // What Lines knows from before stays. Without T3 Code this would say the same each minute.
      const why = e instanceof Error ? e.message : String(e);
      if (why !== trouble) console.error("repos:", why);
      trouble = why;
    }
    if (now?.t3 === t3) lookedForRepos = Date.now();
    looking = false;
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
      const { jobs, watch, org, name, login, github } = await lines.poll().catch((e: Error) => {
        way.tell?.({ trouble: e.message });
        throw e;
      });
      first = false;
      if (way.org && org && way.org.toLowerCase() !== org.toLowerCase()) {
        const e = new Error(`Lines is about ${org} now, but this machine was linked for ${way.org}. Get a new code on your page in Lines`);
        way.tell?.({ trouble: e.message });
        throw e;
      }
      // They can have another name on GitHub since. An older Lines doesn't say.
      if (login) owner = { login, github };
      way.tell?.({ name: name ?? host(), trouble: undefined });
      // Another organization means another database, and what is remembered about jobs from the last one is worth nothing there.
      if (!now || (org && now.org.toLowerCase() !== org.toLowerCase())) {
        if (!org)
          throw new Error("Lines doesn't say which organization it is about, so it's older than this dispatcher. Update the server");
        now = start(org);
        lookedForRepos = 0;
      }
      const { d, t3 } = now;
      void tellRepos(t3);
      // A job that fails is tried again after longer and longer waits, which gives T3 Code time to restart. The other agents
      // are looked at all the same.
      let failed: unknown;
      await d.batch(jobs).catch((e: unknown) => {
        if (e instanceof Unreachable) throw e;
        failed = e;
      });
      if (Date.now() - looked > 20_000) {
        looked = Date.now();
        await d.watch(watch);
      }
      if (failed) throw failed;
      wait = 0;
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
