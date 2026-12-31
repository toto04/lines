/** Every route. Built around plain Request → Response so tests can call it without a port. */
import { z } from "zod";
import { refused } from "../dispatcher/outcome.ts";
import { BOX_FILE, BOX_VERSION } from "../shared/box";
import { COMMIT_SHA, isActive, isFirst, type Model, reviewsChanges } from "../shared/logic";
import { atStart } from "../shared/org";
import type { AccountInfo, Key, LinkCode, Run, StatusInfo } from "../shared/types";
import { type Caller, Denied, type Front, type Role } from "./auth";
import { boxFile } from "./box-file";
import { Conflict, NotFound } from "./errors";
import { canSettle, follow, followTick, fullBrief, reviewOf, roleOf, stillAsks } from "./follow";
import { answered, file, json, ownPage, signedBody } from "./http";
import { handleMcp } from "./mcp";
import {
  DELIVERY_WAIT,
  DISPATCHER,
  DISPATCHER_ATTEMPTS,
  DISPATCHER_FIRST_REVIEW,
  DISPATCHER_REVIEW_EVIDENCE,
  DISPATCHER_TIDY,
  isCommand,
  type Outgoing,
  type Person,
} from "./person";
import type { Setup } from "./setup";
import type { Store } from "./store";
import { rabbitTick } from "./sync";

export interface Job {
  type: "launch" | "comment" | "say" | "stop" | "wake" | "ask-review" | "assign" | "settle" | "find";
  id: string;
  run: string;
  title?: string;
  repo?: string;
  number?: number;
  text?: string;
  thread?: string;
  /** For `launch` and `find`: the thread can't be older than this. */
  created?: string;
  /** When the dispatcher last began it, if it did. How often, and if the thread showed a question then. */
  tried?: string;
  tries?: number;
  asks?: boolean;
  threadRun?: string | null;
  /** A command timed out. Look for its outcome without sending it again. */
  checkOnly?: boolean;
  priorComments?: string[];
  reviewRound?: boolean;
  /** `first`: nobody was asked and nobody has reviewed. */
  reviewRequest?: { head: string; at: string; updated: string; first?: true };
}

export interface Watched {
  run: string;
  thread: string;
  /** What Lines knows already, so the dispatcher only reports changes. */
  waiting: boolean;
  link: boolean;
  /** There is a message to deliver or confirm before idle status can end the run. */
  delivering?: boolean;
}

/** Settling is slow and never urgent, so it doesn't hold up the agents that wait to start. */
const SETTLES = 3;
const LOGIN = /^[a-z\d](?:[a-z\d-]{0,38})$/i;
const KEY = /^(?:[\w.-]+#\d+|task:[\w-]+)$/;
const Body = {
  run: z.object({
    kind: z.enum(["review", "look-after", "ask-review", "rabbit-fix", "rabbit-trigger", "prepare", "work", "custom"]),
    on: z.string().regex(KEY).nullable(),
    brief: z.string().max(8000).optional(),
    /** Stay with the pull request until it's approved (reviews) or merged. */
    follow: z.boolean().optional(),
  }),
  token: z.object({ kind: z.enum(["widget", "agent"]), name: z.string().trim().min(1).max(60) }),
  /** `replace`: the owner knows that they have a machine already. */
  link: z.object({ code: z.string().max(40), name: z.string().max(300).default(""), replace: z.boolean().default(false) }),
  /** Empty: what the machine calls itself. */
  boxName: z.object({ name: z.string().trim().max(300) }),
  /** When the machine was linked, so that it's never another one than the page shows. */
  disconnect: z.object({ since: z.string().max(40) }),
  watch: z.object({ on: z.boolean() }),
  answer: z.object({ text: z.string().min(1).max(2000) }),
  task: z.object({ state: z.enum(["todo", "asked", "done"]) }),
  free: z.object({ from: z.string(), claim: z.string().optional() }),
  order: z.object({ ignored: z.boolean() }),
  addTask: z.object({
    title: z.string().min(2).max(120),
    asks: z.string().min(1).max(40).nullable().default(null),
    /** Nobody has it then, until somebody takes it. */
    anyone: z.boolean().default(false),
    why: z.string().max(160).default(""),
    detail: z.string().max(6000).default(""),
    from: z
      .string()
      .regex(/^[\w.-]+#\d+$/)
      .nullable()
      .default(null),
    plan: z.string().max(60).optional(),
  }),
  /** Only what is there changes. */
  settings: z.object({ reviews: z.enum(["off", "asked", "team"]).optional(), reviewer: z.string().max(60).nullable().optional() }),
  signOut: z.object({ everywhere: z.boolean().default(false) }),
  member: z.object({ admin: z.boolean().optional(), out: z.boolean().optional() }),
  goOn: z.object({ url: z.string().max(500) }),
  mine: z.object({ key: z.string().max(120), text: z.string().max(8000) }),
  update: z.object({
    run: z.string(),
    state: z.enum(["working", "reported", "failed"]).optional(),
    thread: z.string().max(300).optional(),
    summary: z.string().max(4000).optional(),
    error: z.string().max(1000).optional(),
    waiting: z.boolean().optional(),
    /** With `failed`: nobody was asked, because the pull request isn't what Lines saw. */
    changed: z.boolean().optional(),
    reviewBase: z.string().regex(COMMIT_SHA).optional(),
    link: z
      .url({ protocol: /^https$/ })
      .max(500)
      .optional(),
  }),
  attempt: z.object({
    id: z.string(),
    asks: z.boolean().optional(),
    previous: z.iso.datetime().optional(),
    priorComments: z.array(z.string()).optional(),
    threadRun: z.string().nullable().optional(),
  }),
  repos: z.object({ repos: z.array(z.string().regex(/^[\w.-]{1,100}$/)).max(2000) }),
  sent: z.object({
    id: z.string(),
    busy: z.boolean().optional(),
    error: z.string().max(1000).optional(),
    unclear: z.enum(["later", "never"]).optional(),
    reviewBase: z.string().regex(COMMIT_SHA).optional(),
  }),
};

export interface AppOptions {
  store: Store;
  /** What a request may do, and in whose name. */
  auth: (req: Request) => Promise<Caller>;
  /** Lets a request come as far as the page, which has the door to sign in. What the page shows is behind that. */
  front?: Front;
  /** Ends the session of this browser, or all of this person's, and returns the cookie that says so. */
  signOut?: (req: Request, user: string, everywhere: boolean) => string;
  /** Ask GitHub now. */
  poke: () => unknown;
  /** Read an issue and everything below it now. */
  look: (root: Key) => Promise<void>;
  dist: string;
  /** Where people open Lines, or "" if nobody has said it: then it's where a request came to. */
  address?: () => string;
  /** Cloudflare Access is in front of Lines. */
  access?: boolean;
  /** The secrets a webhook may be signed with. */
  webhookSecret: string | (() => string[]);
  /** GitHub says that something changed, and names these records. */
  hooked?: (ids: string[]) => unknown;
  setup?: Setup;
  status?: () => Promise<StatusInfo>;
  pollMs?: number;
  beatMs?: number;
}

/** The issues and pull requests that a webhook is about. Nothing else in it is used, and GitHub is asked about them again. */
function named(body: string): string[] {
  try {
    const e = JSON.parse(body) as Record<string, { node_id?: unknown } | undefined>;
    const about = ["issue", "pull_request", "sub_issue", "parent_issue", "blocked_issue", "blocking_issue"];
    return about.map((k) => e[k]?.node_id).filter((x) => typeof x === "string");
  } catch {
    return [];
  }
}

/**
 * Everything that needs a sign-in, and who may ask for it. Nothing here may tell anybody what belongs to somebody else:
 * tests/whose.test.ts asks for each of them, and fails at one that it doesn't know.
 */
export const ROUTES = {
  "GET /api/widget": ["user", "agent", "widget"],
  "POST /mcp": ["agent", "mcp"],
  "GET /api/dispatch/poll": ["agent"],
  "POST /api/dispatch/attempt": ["agent"],
  "POST /api/dispatch/sent": ["agent"],
  "POST /api/dispatch/update": ["agent"],
  "POST /api/dispatch/repos": ["agent"],
  "GET /api/world": ["user"],
  "GET /api/events": ["user"],
  // It names private repos that Lines leaves out. With a code from the server it's there for when nobody can sign in.
  "GET /api/status": ["admin", "setup"],
  "GET /api/account": ["user"],
  "POST /api/account/sign-out": ["user"],
  "POST /api/settings": ["user"],
  "POST /api/tokens": ["user"],
  "POST /api/tokens/:id/revoke": ["user"],
  "POST /api/box/code": ["user"],
  "POST /api/box/name": ["user"],
  "POST /api/box/disconnect": ["user"],
  "POST /api/members/:id": ["admin"],
  "POST /api/seen": ["user"],
  "POST /api/sync": ["user"],
  "POST /api/runs": ["user"],
  "POST /api/runs/:id/cancel": ["user"],
  "POST /api/runs/:id/seen": ["user"],
  "POST /api/runs/:id/keep": ["user"],
  "POST /api/runs/:id/more": ["user"],
  "POST /api/runs/:id/watch": ["user"],
  "POST /api/tasks": ["user"],
  "POST /api/tasks/:id": ["user"],
  "POST /api/tasks/:id/take": ["user"],
  "POST /api/tasks/:id/free": ["user"],
  "POST /api/orders/:id": ["user"],
  "POST /api/questions/:id/answer": ["user"],
  "PUT /api/mine": ["user"],
} as const satisfies Record<string, readonly (Role | "admin")[]>;
type Route = keyof typeof ROUTES;
interface Call {
  /** Whoever asks. Handlers get nothing else that knows about people. */
  my: Person;
  req: Request;
  url: URL;
  /** From the address, where it has one. */
  id: string;
  still?: () => boolean;
}

const missing = () => json({ error: "Not found" }, 404);

export function createApp(o: AppOptions) {
  const { store } = o;
  const read = async <T>(req: Request, s: z.ZodType<T>): Promise<T> => s.parse(await req.json());
  const heldMessage = (version: number, x: Outgoing) =>
    (x.type === "wake" && version < DISPATCHER) || (version < DISPATCHER_ATTEMPTS && !!x.tried && x.asks !== undefined);

  /**
   * What the dispatcher should do now. What must not happen twice is only given out again with the time of the last attempt,
   * so that the dispatcher looks first. Older ones can't look: they get a command for GitHub once, and a message until they
   * say that they sent it.
   */
  function jobs(my: Person, version: number): Job[] {
    rabbitTick(my);
    followTick(my);
    const place = (k: string | null) => {
      const m = k ? /^([\w.-]+)#(\d+)$/.exec(k) : null;
      return m ? { repo: m[1], number: Number(m[2]) } : {};
    };
    /** What its thread was started with. */
    const agent = (r: Run) => {
      const from = r.on?.startsWith("task:") ? my.model().task(r.on)?.from : null;
      return { id: r.id, run: r.id, title: r.title, created: r.created, ...place(r.on), ...(from ? { repo: from.split("#")[0] } : {}) };
    };
    const old = version < DISPATCHER;
    const behind = version < DISPATCHER_TIDY;
    const reviewEvidence = version >= DISPATCHER_REVIEW_EVIDENCE;
    const blind = version < DISPATCHER_ATTEMPTS;
    const now = new Date().toISOString();
    const out: Job[] = [];
    const last: Job[] = [];
    let seen: Model | undefined;
    const threads = new Set<string>();
    for (const x of my.outbox()) {
      // Older servers left answers in the outbox when a run was cancelled.
      if (x.type === "say" && my.getRun(x.run).state === "cancelled") {
        my.sent(x.id);
        continue;
      }
      // The agent's thread has to be found first. See `find` below.
      if ((x.type === "say" || x.type === "wake") && !x.thread) continue;
      const thread = x.thread ?? "";
      const job: Job = { type: x.type, id: x.id, run: x.run, thread, text: x.text };
      if (x.type === "say" || x.type === "wake") {
        if (threads.has(thread)) continue;
        const held = heldMessage(version, x);
        if (held && x.tried && Date.now() - +new Date(x.tried) >= DELIVERY_WAIT) {
          my.lost(x.id);
          continue;
        }
        threads.add(thread);
        if (held || (x.notBefore && x.notBefore > now)) continue;
        const r = my.getRun(x.run);
        const round = x.type === "wake" && reviewEvidence && reviewsChanges(r) ? { ...place(r.pr), reviewRound: true } : {};
        // The dispatcher recognizes the message by its id when it has to look if it arrived.
        // An older dispatcher may have answered a question, which won't be in the history.
        out.push({
          ...job,
          ...round,
          text: `${x.text}\n\nMessage id: ${x.id}`,
          tried: x.tried,
          tries: x.tries,
          asks: x.asks ?? !!x.tried,
          threadRun: x.threadRun,
        });
        if (blind && !x.tried) my.attempt(x.id);
      } else if (x.type === "stop") out.push(job);
      else if (behind || (x.notBefore && x.notBefore > now)) continue;
      else if (x.type === "settle") {
        if (last.length >= SETTLES) continue;
        const runs = my.onThread(thread);
        if (canSettle(my, runs, () => (seen ??= my.model()))) last.push(job);
        else my.withdrawSettlement(x, runs);
      } else {
        const r = my.getRun(x.run);
        const i = r.on ? my.model().issue(r.on) : undefined;
        // It can have waited for days. Whoever took the issue after the agent was done keeps it.
        if (!isActive(r) || !i?.open || i.assignees.includes(my.login)) my.sent(x.id);
        else out.push({ type: "assign", id: x.id, run: x.run, text: my.login, ...place(i.key) });
      }
    }
    for (const r of my.activeRuns()) {
      const at = place(r.on);
      if (isCommand(r)) {
        const job: Job = {
          type: r.kind === "ask-review" ? "ask-review" : "comment",
          id: r.id,
          run: r.id,
          text: r.brief,
          ...at,
          ...(r.priorComments ? { priorComments: r.priorComments } : {}),
        };
        if (r.kind === "ask-review") {
          const request = r.reviewRequest;
          const mine = request === "manual";
          if (old || (r.state === "queued" && (!request || request === "discarded" || (!mine && !reviewEvidence)))) continue;
          if (isFirst(r) && version < DISPATCHER_FIRST_REVIEW) continue;
          if (!mine) job.reviewRequest = automatic(my, r);
        }
        if (blind) {
          // The first job that fails takes the rest with it there. So one at a time, and before everything else.
          if (
            r.state !== "queued" ||
            (r.notBefore && r.notBefore > now) ||
            out.some((x) => x.type === "comment" || x.type === "ask-review")
          )
            continue;
          if (my.attempt(r.id)) out.unshift(job);
        } else if (r.state === "queued" && !(r.notBefore && r.notBefore > now)) out.push(job);
        else if (r.state === "working" && !r.posted && !(r.notBefore && r.notBefore > now))
          out.push({ ...job, tried: r.tried ?? r.updated, tries: r.tries });
      } else if (r.state === "queued" && !(r.notBefore && r.notBefore > now) && !(blind && r.tried)) {
        out.push({
          type: "launch",
          ...agent(r),
          text: fullBrief(my.model(), r),
          ...(r.tried ? { tried: r.tried, tries: r.tries } : {}),
          ...(reviewEvidence && reviewsChanges(r) ? { ...place(r.pr), reviewRound: true } : {}),
        });
      }
    }
    if (!blind) {
      for (const r of my.uncertainCommands()) {
        if (!r.tried || (r.notBefore && r.notBefore > now)) continue;
        out.push({
          type: r.kind === "ask-review" ? "ask-review" : "comment",
          id: r.id,
          run: r.id,
          ...place(r.on),
          text: r.brief,
          tried: r.tried,
          checkOnly: true,
          ...(r.priorComments ? { priorComments: r.priorComments } : {}),
        });
      }
    }
    // An older dispatcher can't look, and would start a second agent.
    if (!blind) for (const r of my.withoutThread()) if (!(r.notBefore && r.notBefore > now)) out.push({ type: "find", ...agent(r) });
    return [...out, ...last];
  }

  /**
   * `still`: the token that it came with is still good. `first`: it has just started and only wants to know that it's in
   * touch, so it doesn't wait for work.
   */
  async function poll(
    my: Person,
    signal: AbortSignal,
    version: string,
    called: { name?: string; host?: string; first?: boolean },
    still = () => true,
  ) {
    const org = my.org.name;
    if (signal.aborted) return { org, jobs: [], watch: [] };
    my.heard(version, Date.now(), called);
    const clientVersion = Number(version);
    my.withdrawWakes();
    let list = jobs(my, clientVersion);
    if (!list.length && !called.first) {
      await new Promise<void>((done) => {
        const end = () => {
          off();
          clearTimeout(t);
          signal.removeEventListener("abort", end);
          done();
        };
        const off = my.onChange(end);
        const t = setTimeout(end, o.pollMs ?? 25_000);
        signal.addEventListener("abort", end, { once: true });
      });
      if (signal.aborted) return { org, jobs: [], watch: [] };
      if (my.out) throw new Denied("This account can't use Lines any more", 403);
      // Another machine has its place now, and must get what there is.
      if (!still()) throw new Denied("This token was revoked", 401, false, true);
      my.withdrawWakes();
      list = jobs(my, clientVersion);
    }
    const messages = my.outbox().filter((x) => x.type === "say" || x.type === "wake");
    const delivering = new Set(messages.map((x) => x.thread));
    const held = new Set(messages.filter((x) => heldMessage(clientVersion, x)).map((x) => x.thread));
    return {
      org,
      name: my.box,
      login: my.login,
      github: my.github,
      jobs: list,
      watch: my
        .activeRuns()
        .filter((r) => r.thread && r.state === "working" && !held.has(r.thread))
        .map(
          (r): Watched => ({
            run: r.id,
            thread: r.thread as string,
            waiting: r.waiting,
            link: !!r.link,
            ...(r.thread && delivering.has(r.thread) ? { delivering: true } : {}),
          }),
        ),
    };
  }

  /**
   * What an automatic request rests on, for the dispatcher to compare with GitHub right before it asks. If it doesn't hold
   * any more, an attempt from before may still be looked up, but a time that never matches keeps it from being repeated.
   */
  function automatic(my: Person, r: Run): Job["reviewRequest"] {
    const m = my.model();
    const p = r.on ? m.pull(r.on) : undefined;
    const request = typeof r.reviewRequest === "object" ? r.reviewRequest : { head: "", at: "" };
    return { ...request, updated: p && stillAsks(m, r) ? p.updated : "" };
  }

  const reviewRound = (r: Run, head?: string): Run["reviewRound"] =>
    head && reviewsChanges(r) ? { head: head.toLowerCase(), from: new Date().toISOString() } : undefined;

  /** `still`: whoever opened it is still signed in. */
  function events(my: Person, signal: AbortSignal, still = () => true) {
    const enc = new TextEncoder();
    let stop = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        if (signal.aborted) {
          c.close();
          return;
        }
        const say = (s: string) => {
          // The page asks again then, and gets to the door.
          if (!still()) return abort();
          try {
            c.enqueue(enc.encode(s));
          } catch {
            stop();
          }
        };
        const tell = () => say(`data: ${my.tag}\n\n`);
        const off = my.onNews(tell);
        // Keeps the connection open, and says how long ago the dispatcher asked for work. Its polls change nothing else, so
        // no page has to read the world again for them, and the traffic is the same however often it asks.
        const beat = () => say(`event: beat\ndata: ${my.silence()}\n\n`);
        const t = setInterval(beat, o.beatMs ?? 20_000);
        stop = () => {
          off();
          clearInterval(t);
          signal.removeEventListener("abort", abort);
        };
        function abort() {
          stop();
          try {
            c.close();
          } catch {
            // It was closed already.
          }
        }
        signal.addEventListener("abort", abort, { once: true });
        tell();
        beat();
      },
      cancel: () => stop(),
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" },
    });
  }

  function createRun(my: Person, b: z.infer<typeof Body.run>): Run {
    const m = my.model();
    if (b.on && m.title(b.on) === undefined) throw new NotFound(`${b.on} isn't in Lines`);
    if (b.kind === "work" && b.on && m.issue(b.on)?.open === false) throw new Conflict("This issue is closed already");
    const t = b.on ? m.task(b.on) : undefined;
    if (!m.machine) throw new Conflict("No machine is connected to your account, so there is nothing that an agent could run on");
    const missing = m.notHere(b.kind, b.on, b.follow);
    if (missing) throw new Conflict(m.toHave(missing));
    const theirs = b.on && m.issue(b.on) && my.theirs(b.on);
    if (theirs) throw new Conflict(`${theirs}, and one is enough for an issue`);
    if (t && t.assignee !== my.login) throw new Conflict(t.assignee ? `${t.assignee} has this to-do` : "Take this to-do first");
    if (b.kind === "rabbit-trigger") {
      const p = b.on ? m.pull(b.on) : undefined;
      if (p?.state !== "open") throw new Conflict("Only open pull requests can be reviewed");
      const r = my.addRun({
        kind: b.kind,
        on: b.on,
        title: p.title,
        brief: m.brief(b.kind, p.key),
        state: "scheduled",
        notBefore: p.rabbit?.lifts ?? null,
      });
      rabbitTick(my);
      return my.getRun(r.id);
    }
    if (b.kind === "ask-review") {
      const p = b.on ? m.pull(b.on) : undefined;
      const who = b.brief?.trim() ?? "";
      if (p?.state !== "open") throw new Conflict("Only open pull requests can be reviewed");
      if (!LOGIN.test(who) || !m.w.team.includes(who)) throw new Conflict(`${who || "Nobody"} isn't on the team`);
      if (who === p.author) throw new Conflict("The author can't review their own pull request");
      if (m.w.dispatcher.old) throw new Conflict(`The dispatcher on ${m.w.box} has to be updated first`);
      return my.addRun({ kind: b.kind, on: b.on, title: p.title, brief: who, reviewRequest: "manual" });
    }
    const brief = b.brief?.trim() || (b.on ? m.brief(b.kind, b.on) : "");
    if (!brief) throw new Conflict("The brief is empty");
    const run = { kind: b.kind, on: b.on, title: (b.on && m.title(b.on)) || (brief.split("\n")[0] ?? "").slice(0, 90), brief };
    const p = b.on ? m.pull(b.on) : undefined;
    const stay = b.follow ?? true;
    const since = new Date().toISOString();
    if (b.kind === "review" && p) return my.addRun({ ...reviewOf(m, p), brief, ...(stay ? {} : { follow: null }) });
    if (b.kind === "work" && b.on && m.issue(b.on)) return my.addRun({ ...run, follow: stay ? follow("author", { since }) : null });
    if (b.kind === "look-after") {
      if (p?.state !== "open" || p.author !== m.w.me) throw new Conflict("Agents only look after your own open pull requests");
      if (!stay) return my.addRun({ ...run, pr: p.key });
      // Without that thread, a new agent starts at the first thing to do.
      const wrote = m.wrote(p.key);
      const r = my.addRun({
        ...run,
        pr: p.key,
        state: "watching",
        follow: follow("author"),
        thread: wrote?.thread ?? null,
        link: wrote?.link ?? null,
      });
      followTick(my);
      return my.getRun(r.id);
    }
    return my.addRun({ ...run, pr: p?.key ?? null });
  }

  /** Starts or stops watching the pull request of a run that already exists. */
  function watch(my: Person, id: string, on: boolean): Run {
    const r = my.getRun(id);
    if (!on) return my.updateRun(id, { follow: null, ...(r.state === "watching" ? { state: "reported" as const, seen: true } : {}) });
    const p = r.pr ? my.model().pull(r.pr) : undefined;
    const as = roleOf(r);
    if (!r.thread || p?.state !== "open" || p.outside || (as === "author" && p.author !== my.login))
      throw new Conflict("There is no open pull request to watch");
    if (my.activeRuns().some((x) => x.id !== id && x.pr === r.pr && x.follow?.as === as)) throw new Conflict("An agent is already on this");
    if (isActive(r)) return my.updateRun(id, { follow: follow(as, { since: r.updated, sha: p.head }) });
    my.updateRun(id, { state: "watching", error: null, seen: true, follow: follow(as) });
    followTick(my);
    return my.getRun(id);
  }

  async function webhook(req: Request): Promise<Response> {
    const body = await signedBody(req, typeof o.webhookSecret === "string" ? [o.webhookSecret] : o.webhookSecret());
    store.set("hookAt", new Date().toISOString());
    (o.hooked ?? o.poke)(named(body));
    return new Response(null, { status: 202 });
  }

  async function update(my: Person, req: Request): Promise<Response> {
    const { run, reviewBase, changed, ...p } = await read(req, Body.update);
    const r = my.getRun(run);
    // Once the copy of GitHub is new, Lines looks again.
    if (changed && p.state === "failed" && isActive(r) && isFirst(r)) {
      o.poke();
      return json(my.discardFirst(r));
    }
    // Only now is an agent really on it: one that couldn't start leaves the issue as it was.
    if (p.thread && !r.thread && r.kind === "work" && r.on && r.state !== "cancelled") {
      const i = my.model().issue(r.on);
      if (i?.open && !i.assignees.includes(my.login)) my.assign(r);
    }
    // It was given up because nobody knew, and now somebody does.
    const late = !!r.unsure && r.state === "failed" && !!p.state;
    // The user cancelled it, or Lines took it back because its issue or pull request was closed. Only a report sets `ended`.
    const unwanted = r.state === "cancelled" || (!isActive(r) && !r.ended && !late);
    if (unwanted && !r.thread && p.thread) return json(my.tooLate(run, p.thread, p.link ?? null));
    // An older dispatcher says "it wasn't posted" also when it couldn't tell Lines that it was. Then nobody knows yet.
    const blind = my.dispatcher < DISPATCHER_ATTEMPTS;
    if (isCommand(r) && p.state === "failed" && blind && !refused(p.error ?? "")) return json(r);
    // The agent can ask or report before the dispatcher has registered its thread.
    if ((!isActive(r) && !late) || r.state === "watching" || (r.state === "question" && p.state === "working"))
      return json(
        my.updateRun(run, {
          thread: p.thread ?? r.thread,
          link: p.link ?? r.link,
          ...(p.thread && !r.thread && r.state === "question" ? { reviewRound: reviewRound(r, reviewBase) } : {}),
        }),
      );
    if (p.state !== "reported")
      return json(
        my.updateRun(run, {
          ...(late ? { error: null } : {}),
          ...p,
          ...(p.state === "failed" && r.state === "queued" && !isCommand(r) ? { tried: null } : {}),
          ...(p.state ? { seen: false, unsure: false } : {}),
          ...(p.thread && !r.thread && p.state === "working" ? { reviewRound: reviewRound(r, reviewBase) } : {}),
        }),
      );
    const done = r.kind === "ask-review";
    const now = my.report(run, { summary: p.summary ?? "Finished without a report." });
    o.poke();
    // The page shows the new reviewer. There is nothing else to read.
    return json(done ? my.updateRun(run, { seen: true, unsure: false }) : now);
  }

  async function sent(my: Person, req: Request): Promise<Response> {
    const s = await read(req, Body.sent);
    if (s.unclear === "later") my.lookLater(s.id);
    else if (s.unclear) my.lost(s.id);
    else if (s.busy) my.notNow(s.id, Date.now(), s.error);
    else if (s.error) my.refusedMessage(s.id, s.error);
    else {
      const job = my.outbox().find((x) => x.id === s.id);
      if (job?.type === "wake" && s.reviewBase) {
        const r = my.getRun(job.run);
        // This wake may be confirmed only when the next round is already on its way. Its commit says nothing about that one.
        const latest = !!job.tried && job.tried >= (r.woken ?? "");
        if (latest && (r.state === "working" || r.state === "question")) my.updateRun(r.id, { reviewRound: reviewRound(r, s.reviewBase) });
      }
      my.sent(s.id);
      my.posted(s.id);
      // Until GitHub is read again, a cancelled run would leave the issue looking free.
      if (job?.type === "assign") o.poke();
    }
    return json({ ok: true });
  }

  function world({ my, req }: Call): Response {
    // The page also reads in the background, when nobody looks at it.
    if (req.headers.get("x-lines-visit") === "1") my.seen();
    const tag = `"${my.tag}"`;
    // `now` moves on every call, so the tag follows the data instead of the bytes.
    if (req.headers.get("if-none-match") === tag) return new Response(null, { status: 304, headers: { etag: tag } });
    const gz = Bun.gzipSync(Buffer.from(JSON.stringify(my.world())));
    return new Response(gz, {
      headers: { "content-type": "application/json", "content-encoding": "gzip", etag: tag, "cache-control": "private, no-cache" },
    });
  }

  async function addTask({ my, req }: Call): Promise<Response> {
    const { anyone, ...b } = await read(req, Body.addTask);
    const plan = b.plan ?? (b.from ? my.model().planOf(b.from) : undefined) ?? "other";
    const assignee = anyone ? null : my.login;
    return json(my.addTask({ ...b, plan, assignee, gates: [], message: null, origin: "person", run: null }), 201);
  }

  /** Says nothing about people, so it needs nobody. */
  const status = async () => (o.status ? json(await o.status()) : missing());

  const handlers: Record<Route, (c: Call) => Response | Promise<Response>> = {
    "GET /api/widget": ({ my }) => json(my.model().widget()),
    "POST /mcp": ({ my, req }) => handleMcp(my, req, o),
    "GET /api/dispatch/poll": async ({ my, req, still, url: { searchParams: q } }) => {
      const called = { name: q.get("name") ?? "", host: q.get("host") ?? "", first: q.has("first") };
      return json(await poll(my, req.signal, q.get("v") ?? "1", called, still));
    },
    "POST /api/dispatch/attempt": async ({ my, req }) => {
      const { id, asks, previous, priorComments, threadRun } = await read(req, Body.attempt);
      // The machine has it already, but they may have chosen or asked somebody else since.
      const r = my.maybeRun(id);
      if (r && isActive(r) && isFirst(r) && !stillAsks(my.model(), r)) {
        my.discardFirst(r);
        return json({ go: false });
      }
      return json({ go: my.attempt(id, asks ?? false, previous, { priorComments, threadRun }) });
    },
    "POST /api/dispatch/sent": ({ my, req }) => sent(my, req),
    "POST /api/dispatch/update": ({ my, req }) => update(my, req),
    "POST /api/dispatch/repos": async ({ my, req }) => {
      my.hasRepos((await read(req, Body.repos)).repos);
      return json({ ok: true });
    },
    "GET /api/world": world,
    "GET /api/events": ({ my, req, still }) => events(my, req.signal, still),
    "GET /api/status": status,
    "GET /api/account": ({ my }) =>
      json({
        signOut: !!o.signOut,
        tokens: my.tokens(),
        machine: my.linked,
        reviews: my.reviews?.mode ?? "off",
        reviewer: my.reviewer?.login ?? null,
        members: my.admin ? store.members() : null,
      } satisfies AccountInfo),
    "POST /api/account/sign-out": async ({ my, req }) => {
      const { everywhere } = await read(req, Body.signOut);
      if (!o.signOut) throw new Conflict("Nobody has to sign in here");
      // Somebody else could have made it with one of the sessions that end now.
      if (everywhere) store.linkCodes.end(my.id);
      return json({ ok: true }, 200, { "set-cookie": o.signOut(req, my.id, everywhere) });
    },
    "POST /api/settings": async ({ my, req }) => {
      const { reviews, reviewer } = await read(req, Body.settings);
      if (reviews) my.chooseReviews(reviews);
      if (reviewer !== undefined) my.chooseReviewer(reviewer);
      return json({ ok: true });
    },
    "POST /api/tokens": async ({ my, req }) => {
      const { kind, name } = await read(req, Body.token);
      return json({ token: my.makeToken(kind, name) }, 201);
    },
    "POST /api/tokens/:id/revoke": ({ my, id }) => {
      my.revokeToken(id);
      return json({ ok: true });
    },
    "POST /api/box/code": ({ my }) => json({ ...my.linkCode(), version: BOX_VERSION, access: !!o.access } satisfies LinkCode, 201),
    "POST /api/box/name": async ({ my, req }) => {
      my.rename((await read(req, Body.boxName)).name);
      return json({ ok: true });
    },
    "POST /api/box/disconnect": async ({ my, req }) => {
      my.disconnect((await read(req, Body.disconnect)).since);
      return json({ ok: true });
    },
    "POST /api/members/:id": async ({ my, req, id }) => {
      store.change(my, id, await read(req, Body.member));
      return json({ ok: true });
    },
    "POST /api/seen": ({ my }) => {
      my.seen();
      return json({ ok: true });
    },
    "POST /api/sync": () => {
      o.poke();
      return json({ ok: true }, 202);
    },
    "POST /api/runs": async ({ my, req }) => json(createRun(my, await read(req, Body.run)), 201),
    "POST /api/runs/:id/cancel": ({ my, id }) => json(my.cancelRun(id)),
    "POST /api/runs/:id/seen": ({ my, id }) => json(my.updateRun(id, { seen: true })),
    "POST /api/runs/:id/keep": ({ my, id }) => json(my.keep(id)),
    "POST /api/runs/:id/more": async ({ my, req, id }) => json(my.goOn(id, (await read(req, Body.goOn)).url)),
    "POST /api/runs/:id/watch": async ({ my, req, id }) => json(watch(my, id, (await read(req, Body.watch)).on)),
    "POST /api/tasks": addTask,
    "POST /api/tasks/:id": async ({ my, req, id }) => json(my.updateTask(id, await read(req, Body.task))),
    "POST /api/tasks/:id/take": ({ my, id }) => json(my.takeTask(id)),
    "POST /api/tasks/:id/free": async ({ my, req, id }) => {
      const { from, claim } = await read(req, Body.free);
      return json(my.freeTask(id, from, claim));
    },
    "POST /api/orders/:id": async ({ my, req, id }) => json(my.ignoreOrder(id, (await read(req, Body.order)).ignored)),
    "POST /api/questions/:id/answer": async ({ my, req, id }) => json(my.answer(id, (await read(req, Body.answer)).text)),
    "PUT /api/mine": async ({ my, req }) => {
      const b = await read(req, Body.mine);
      my.note(b.key, b.text);
      return json({ ok: true });
    },
  };

  /**
   * A machine that shows a code gets a token. The code says whose machine it is, so this needs no sign-in, and whoever has none
   * learns nothing.
   */
  async function link(req: Request): Promise<Response> {
    await o.front?.(req, undefined, true);
    const { code, name, replace } = await read(req, Body.link);
    const owner = store.linkCodes.owner(code);
    const my = owner && store.as(owner);
    if (!my || my.out) throw new Denied("This code is wrong or too old. Get a new one on your page in Lines.", 403);
    // The code stays good, so that whoever is asked can say yes.
    if (my.linked && !replace) return json({ error: `${atStart(my.box)} is connected already`, machine: my.box }, 409);
    return json({ token: my.linkMachine(name.trim()), login: my.login, org: my.org.name }, 201);
  }

  /** Which route it is, if it's one that needs a sign-in. */
  function routeOf(req: Request, { pathname }: URL): { route: Route | null; id: string } {
    // It answers every other method itself.
    if (pathname === "/mcp") return { route: "POST /mcp", id: "" };
    const m = /^(\/api\/(?:runs|tasks|questions|orders|members|tokens)\/)([\w-]+)((?:\/\w+)?)$/.exec(pathname);
    const at = `${req.method} ${m ? `${m[1]}:id${m[3]}` : pathname}`;
    return { route: Object.hasOwn(ROUTES, at) ? (at as Route) : null, id: m?.[2] ?? "" };
  }

  async function answer(req: Request, url: URL): Promise<Response> {
    const at = `${req.method} ${url.pathname}`;
    if (at === "GET /healthz") return json({ ok: true });
    if (at === "POST /webhooks/github") return webhook(req);

    if (at === "POST /api/box/link") return link(req);
    if (at === `GET ${BOX_FILE}`) {
      await o.front?.(req, undefined, true);
      // What is in front may speak https for Lines, and the token shouldn't travel without it.
      const secure = req.headers.get("x-forwarded-proto") === "https";
      return boxFile(o.dist, o.address?.() || (secure ? url.origin.replace(/^http:/, "https:") : url.origin));
    }

    const setup = await o.setup?.route(req, url);
    if (setup) return setup;
    if (req.method === "GET" && !/^\/(api|mcp)\b/.test(url.pathname)) {
      await o.front?.(req);
      return file(o.dist, url.pathname);
    }

    const { role, user, still, opened } = await o.auth(req);
    const { route, id } = routeOf(req, url);
    const may: readonly (Role | "admin")[] = route ? ROUTES[route] : url.pathname.startsWith("/api/dispatch/") ? ["agent"] : ["user"];
    if (role === "setup") {
      // Nobody knows who this is, so there is no `Person` for them.
      if (route === "GET /api/status") return status();
      throw new Denied("This browser isn't signed in", 401, true);
    }
    const my = store.as(user);
    const allowed = () => {
      if (still && !still())
        throw role === "user"
          ? new Denied("This browser isn't signed in", 401, true)
          : new Denied("This token was revoked", 401, false, true);
      if (my.out) throw new Denied("This account can't use Lines any more", 403);
      if (!may.includes(role) && !(role === "user" && my.admin && may.includes("admin")))
        throw new Denied(role === "user" && may.includes("admin") ? "Only an admin can do that" : "This token can't do that", 403);
    };
    allowed();
    if (role === "user" && req.method !== "GET") ownPage(req);
    if (!route) return missing();
    opened?.();
    // What a request brings along, and what GitHub has to say, can take a while. Somebody who was let in before that may not be
    // any more.
    const whole = req.body ? new Request(req, { body: await req.arrayBuffer() }) : req;
    allowed();
    const res = await handlers[route]({ my, req: whole, url, id, still });
    if (route === "GET /api/status") allowed();
    return res;
  }

  return (req: Request): Promise<Response> => answered(req, (url) => answer(req, url));
}
