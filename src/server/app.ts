/** Every route. Built around plain Request → Response so tests can call it without a port. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { join, normalize } from "node:path";
import { z } from "zod";
import { refused } from "../dispatcher/outcome.ts";
import { COMMIT_SHA, isActive, reviewsChanges } from "../shared/logic";
import type { Key, Run } from "../shared/types";
import { Denied, type Role } from "./auth";
import { canSettle, follow, followTick, fullBrief, roleOf, stillAsks } from "./follow";
import { handleMcp } from "./mcp";
import {
  Conflict,
  DELIVERY_WAIT,
  DISPATCHER,
  DISPATCHER_ATTEMPTS,
  DISPATCHER_REVIEW_EVIDENCE,
  DISPATCHER_TIDY,
  isCommand,
  NotFound,
  type Store,
} from "./store";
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
  reviewRequest?: { head: string; at: string; updated: string };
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
  watch: z.object({ on: z.boolean() }),
  answer: z.object({ text: z.string().min(1).max(2000) }),
  task: z.object({ state: z.enum(["todo", "asked", "done"]) }),
  order: z.object({ ignored: z.boolean() }),
  addTask: z.object({
    title: z.string().min(2).max(120),
    who: z.string().min(1).max(40).default("You"),
    why: z.string().max(160).default(""),
    detail: z.string().max(6000).default(""),
    from: z
      .string()
      .regex(/^[\w.-]+#\d+$/)
      .nullable()
      .default(null),
    plan: z.string().max(60).optional(),
  }),
  mine: z.object({ key: z.string().max(120), text: z.string().max(8000) }),
  update: z.object({
    run: z.string(),
    state: z.enum(["working", "reported", "failed"]).optional(),
    thread: z.string().max(300).optional(),
    summary: z.string().max(4000).optional(),
    error: z.string().max(1000).optional(),
    waiting: z.boolean().optional(),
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
  sent: z.object({
    id: z.string(),
    busy: z.boolean().optional(),
    error: z.string().max(1000).optional(),
    unclear: z.enum(["later", "never"]).optional(),
    reviewBase: z.string().regex(COMMIT_SHA).optional(),
  }),
};

const json = (v: unknown, status = 200) => Response.json(v, { status, headers: { "cache-control": "no-store" } });
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript",
  css: "text/css",
  svg: "image/svg+xml",
  png: "image/png",
  woff2: "font/woff2",
  webmanifest: "application/manifest+json",
  json: "application/json",
};
const SECURITY = {
  "content-security-policy":
    "default-src 'self'; img-src 'self' data: https://github.com https://avatars.githubusercontent.com; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
};

export interface AppOptions {
  store: Store;
  auth: (req: Request) => Promise<Role>;
  /** Ask GitHub now. */
  poke: () => unknown;
  /** Read an issue and everything below it now. */
  look: (root: Key) => Promise<void>;
  dist: string;
  webhookSecret: string;
  pollMs?: number;
  beatMs?: number;
}

export function createApp(o: AppOptions) {
  const { store } = o;
  const read = async <T>(req: Request, s: z.ZodType<T>): Promise<T> => s.parse(await req.json());
  const heldMessage = (version: number, x: ReturnType<Store["outbox"]>[number]) =>
    (x.type === "wake" && version < DISPATCHER) || (version < DISPATCHER_ATTEMPTS && !!x.tried && x.asks !== undefined);

  /**
   * What the dispatcher should do now. What must not happen twice is only given out again with the time of the last attempt,
   * so that the dispatcher looks first. Older ones can't look: they get a command for GitHub once, and a message until they
   * say that they sent it.
   */
  function jobs(version: number): Job[] {
    rabbitTick(store);
    followTick(store);
    const place = (k: string | null) => {
      const m = k ? /^([\w.-]+)#(\d+)$/.exec(k) : null;
      return m ? { repo: m[1], number: Number(m[2]) } : {};
    };
    /** What its thread was started with. */
    const agent = (r: Run) => {
      const from = r.on?.startsWith("task:") ? store.model().task(r.on)?.from : null;
      return { id: r.id, run: r.id, title: r.title, created: r.created, ...place(r.on), ...(from ? { repo: from.split("#")[0] } : {}) };
    };
    const old = version < DISPATCHER;
    const behind = version < DISPATCHER_TIDY;
    const reviewEvidence = version >= DISPATCHER_REVIEW_EVIDENCE;
    const blind = version < DISPATCHER_ATTEMPTS;
    const now = new Date().toISOString();
    const out: Job[] = [];
    const last: Job[] = [];
    const threads = new Set<string>();
    for (const x of store.outbox()) {
      // Older servers left answers in the outbox when a run was cancelled.
      if (x.type === "say" && store.getRun(x.run).state === "cancelled") {
        store.sent(x.id);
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
          store.lost(x.id);
          continue;
        }
        threads.add(thread);
        if (held || (x.notBefore && x.notBefore > now)) continue;
        const r = store.getRun(x.run);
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
        if (blind && !x.tried) store.attempt(x.id);
      } else if (x.type === "stop") out.push(job);
      else if (behind || (x.notBefore && x.notBefore > now)) continue;
      else if (x.type === "settle") {
        if (last.length >= SETTLES) continue;
        const runs = store.onThread(thread);
        if (canSettle(store, runs)) last.push(job);
        else store.withdrawSettlement(x, runs);
      } else {
        const r = store.getRun(x.run);
        const i = r.on ? store.model().issue(r.on) : undefined;
        // It can have waited for days. Whoever took the issue after the agent was done keeps it.
        if (!isActive(r) || !i?.open || i.assignees.includes(store.me)) store.sent(x.id);
        else out.push({ type: "assign", id: x.id, run: x.run, text: store.me, ...place(i.key) });
      }
    }
    for (const r of store.activeRuns()) {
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
          if (!mine) job.reviewRequest = automatic(r);
        }
        if (blind) {
          // The first job that fails takes the rest with it there. So one at a time, and before everything else.
          if (
            r.state !== "queued" ||
            (r.notBefore && r.notBefore > now) ||
            out.some((x) => x.type === "comment" || x.type === "ask-review")
          )
            continue;
          if (store.attempt(r.id)) out.unshift(job);
        } else if (r.state === "queued" && !(r.notBefore && r.notBefore > now)) out.push(job);
        else if (r.state === "working" && !r.posted && !(r.notBefore && r.notBefore > now))
          out.push({ ...job, tried: r.tried ?? r.updated, tries: r.tries });
      } else if (r.state === "queued" && !(r.notBefore && r.notBefore > now) && !(blind && r.tried)) {
        out.push({
          type: "launch",
          ...agent(r),
          text: fullBrief(store.model(), r),
          ...(r.tried ? { tried: r.tried, tries: r.tries } : {}),
          ...(reviewEvidence && reviewsChanges(r) ? { ...place(r.pr), reviewRound: true } : {}),
        });
      }
    }
    if (!blind) {
      for (const r of store.uncertainCommands()) {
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
    if (!blind) for (const r of store.withoutThread()) if (!(r.notBefore && r.notBefore > now)) out.push({ type: "find", ...agent(r) });
    return [...out, ...last];
  }

  async function poll(signal: AbortSignal, version: string, called: { name?: string; host?: string }) {
    const org = store.org.name;
    if (signal.aborted) return { org, jobs: [], watch: [] };
    store.heard(version, Date.now(), called);
    const clientVersion = Number(version);
    store.withdrawWakes();
    let list = jobs(clientVersion);
    if (!list.length) {
      await new Promise<void>((done) => {
        const end = () => {
          off();
          clearTimeout(t);
          signal.removeEventListener("abort", end);
          done();
        };
        const off = store.onChange(end);
        const t = setTimeout(end, o.pollMs ?? 25_000);
        signal.addEventListener("abort", end, { once: true });
      });
      if (signal.aborted) return { org, jobs: [], watch: [] };
      store.withdrawWakes();
      list = jobs(clientVersion);
    }
    const messages = store.outbox().filter((x) => x.type === "say" || x.type === "wake");
    const delivering = new Set(messages.map((x) => x.thread));
    const held = new Set(messages.filter((x) => heldMessage(clientVersion, x)).map((x) => x.thread));
    return {
      org,
      jobs: list,
      watch: store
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
  function automatic(r: Run): Job["reviewRequest"] {
    const m = store.model();
    const p = r.on ? m.pull(r.on) : undefined;
    const request = typeof r.reviewRequest === "object" ? r.reviewRequest : { head: "", at: "" };
    return { ...request, updated: p && stillAsks(m, r) ? p.updated : "" };
  }

  const reviewRound = (r: Run, head?: string): Run["reviewRound"] =>
    head && reviewsChanges(r) ? { head: head.toLowerCase(), from: new Date().toISOString() } : undefined;

  function events(signal: AbortSignal) {
    const enc = new TextEncoder();
    let stop = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        if (signal.aborted) {
          c.close();
          return;
        }
        const say = (s: string) => {
          try {
            c.enqueue(enc.encode(s));
          } catch {
            stop();
          }
        };
        const tell = () => say(`data: ${store.tag}\n\n`);
        const off = store.onNews(tell);
        // Keeps the connection open, and says how long ago the dispatcher asked for work. Its polls change nothing else, so
        // no page has to read the world again for them, and the traffic is the same however often it asks.
        const beat = () => say(`event: beat\ndata: ${store.silence()}\n\n`);
        const t = setInterval(beat, o.beatMs ?? 20_000);
        stop = () => {
          off();
          clearInterval(t);
          signal.removeEventListener("abort", abort);
        };
        const abort = () => {
          stop();
          c.close();
        };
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

  function createRun(b: z.infer<typeof Body.run>): Run {
    const m = store.model();
    if (b.on && m.title(b.on) === undefined) throw new NotFound(`${b.on} isn't in Lines`);
    if (b.kind === "work" && b.on && m.issue(b.on)?.open === false) throw new Conflict("This issue is closed already");
    if (b.kind === "rabbit-trigger") {
      const p = b.on ? m.pull(b.on) : undefined;
      if (p?.state !== "open") throw new Conflict("Only open pull requests can be reviewed");
      const r = store.addRun({
        kind: b.kind,
        on: b.on,
        title: p.title,
        brief: m.brief(b.kind, p.key),
        state: "scheduled",
        notBefore: p.rabbit?.lifts ?? null,
      });
      rabbitTick(store);
      return store.getRun(r.id);
    }
    if (b.kind === "ask-review") {
      const p = b.on ? m.pull(b.on) : undefined;
      const who = b.brief?.trim() ?? "";
      if (p?.state !== "open") throw new Conflict("Only open pull requests can be reviewed");
      if (!LOGIN.test(who) || !m.w.team.includes(who)) throw new Conflict(`${who || "Nobody"} isn't on the team`);
      if (who === p.author) throw new Conflict("The author can't review their own pull request");
      if (m.w.dispatcher.old) throw new Conflict(`The dispatcher on ${m.w.box} has to be updated first`);
      return store.addRun({ kind: b.kind, on: b.on, title: p.title, brief: who, reviewRequest: "manual" });
    }
    const brief = b.brief?.trim() || (b.on ? m.brief(b.kind, b.on) : "");
    if (!brief) throw new Conflict("The brief is empty");
    const run = { kind: b.kind, on: b.on, title: (b.on && m.title(b.on)) || (brief.split("\n")[0] ?? "").slice(0, 90), brief };
    const p = b.on ? m.pull(b.on) : undefined;
    const stay = b.follow ?? true;
    const since = new Date().toISOString();
    if (b.kind === "review" && p)
      return store.addRun({
        ...run,
        pr: p.key,
        follow: stay && !p.outside ? follow("reviewer", { since, sha: p.head, asked: m.askedAgain(p) }) : null,
      });
    if (b.kind === "work" && b.on && m.issue(b.on)) return store.addRun({ ...run, follow: stay ? follow("author", { since }) : null });
    if (b.kind === "look-after") {
      if (p?.state !== "open" || p.author !== m.w.me) throw new Conflict("Agents only look after your own open pull requests");
      if (!stay) return store.addRun({ ...run, pr: p.key });
      // The agent that wrote it knows it best, so its thread goes on. Without one, a new agent starts at the first thing to do.
      const wrote = m.w.runs.find((r) => r.pr === p.key && r.thread && r.kind !== "review" && r.state !== "cancelled");
      const r = store.addRun({
        ...run,
        pr: p.key,
        state: "watching",
        follow: follow("author"),
        thread: wrote?.thread ?? null,
        link: wrote?.link ?? null,
      });
      followTick(store);
      return store.getRun(r.id);
    }
    return store.addRun({ ...run, pr: p?.key ?? null });
  }

  /** Starts or stops watching the pull request of a run that already exists. */
  function watch(id: string, on: boolean): Run {
    const r = store.getRun(id);
    if (!on) return store.updateRun(id, { follow: null, ...(r.state === "watching" ? { state: "reported" as const, seen: true } : {}) });
    const p = r.pr ? store.model().pull(r.pr) : undefined;
    const as = roleOf(r);
    if (!r.thread || p?.state !== "open" || p.outside || (as === "author" && p.author !== store.me))
      throw new Conflict("There is no open pull request to watch");
    if (store.activeRuns().some((x) => x.id !== id && x.pr === r.pr && x.follow?.as === as))
      throw new Conflict("An agent is already on this");
    if (isActive(r)) return store.updateRun(id, { follow: follow(as, { since: r.updated, sha: p.head }) });
    store.updateRun(id, { state: "watching", error: null, seen: true, follow: follow(as) });
    followTick(store);
    return store.getRun(id);
  }

  async function file(path: string): Promise<Response> {
    const p = normalize(path).replace(/^(\.\.[/\\])+/, "");
    const full = join(o.dist, p === "/" ? "index.html" : p);
    const found = full.startsWith(o.dist) && existsSync(full) && !full.endsWith("/");
    if (!found && /\.\w+$/.test(p)) return new Response("Not found", { status: 404 });
    const f = Bun.file(found ? full : join(o.dist, "index.html"));
    if (!(await f.exists())) return new Response("The web app isn't built yet. Run `bun run build`.", { status: 503 });
    const type = TYPES[(found ? full : "index.html").split(".").pop() ?? ""] ?? "application/octet-stream";
    return new Response(f, {
      headers: {
        ...SECURITY,
        "content-type": type,
        "cache-control": p.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      },
    });
  }

  async function webhook(req: Request): Promise<Response> {
    if (!o.webhookSecret) return new Response("Not found", { status: 404 });
    const body = await req.text();
    const want = Buffer.from(`sha256=${createHmac("sha256", o.webhookSecret).update(body).digest("hex")}`);
    const got = Buffer.from(req.headers.get("x-hub-signature-256") ?? "");
    if (want.length !== got.length || !timingSafeEqual(want, got)) return new Response("Bad signature", { status: 401 });
    o.poke();
    return new Response(null, { status: 202 });
  }

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const at = `${req.method} ${url.pathname}`;
    if (at === "GET /healthz") return json({ ok: true });
    if (at === "POST /webhooks/github") return webhook(req);

    const role = await o.auth(req);
    const only = (...r: Role[]) => {
      if (!r.includes(role)) throw new Denied("This token can't do that", 403);
    };
    if (url.pathname === "/mcp") {
      only("agent");
      return handleMcp(store, req, o);
    }
    if (at === "GET /api/widget") return json(store.model().widget());
    if (url.pathname.startsWith("/api/dispatch/")) {
      only("agent");
      if (at === "GET /api/dispatch/poll") {
        const q = url.searchParams;
        return json(await poll(req.signal, q.get("v") ?? "1", { name: q.get("name") ?? "", host: q.get("host") ?? "" }));
      }
      if (at === "POST /api/dispatch/attempt") {
        const { id, asks, previous, priorComments, threadRun } = await read(req, Body.attempt);
        return json({ go: store.attempt(id, asks ?? false, previous, { priorComments, threadRun }) });
      }
      if (at === "POST /api/dispatch/sent") {
        const s = await read(req, Body.sent);
        if (s.unclear === "later") store.lookLater(s.id);
        else if (s.unclear) store.lost(s.id);
        else if (s.busy) store.notNow(s.id, Date.now(), s.error);
        else if (s.error) store.refusedMessage(s.id, s.error);
        else {
          const job = store.outbox().find((x) => x.id === s.id);
          if (job?.type === "wake" && s.reviewBase) {
            const r = store.getRun(job.run);
            // This wake may be confirmed only when the next round is already on its way. Its commit says nothing about that one.
            const latest = !!job.tried && job.tried >= (r.woken ?? "");
            if (latest && (r.state === "working" || r.state === "question"))
              store.updateRun(r.id, { reviewRound: reviewRound(r, s.reviewBase) });
          }
          store.sent(s.id);
          store.posted(s.id);
          // Until GitHub is read again, a cancelled run would leave the issue looking free.
          if (job?.type === "assign") o.poke();
        }
        return json({ ok: true });
      }
      if (at === "POST /api/dispatch/update") {
        const { run, reviewBase, ...p } = await read(req, Body.update);
        const r = store.getRun(run);
        // Only now is an agent really on it: one that couldn't start leaves the issue as it was.
        if (p.thread && !r.thread && r.kind === "work" && r.on && r.state !== "cancelled") {
          const i = store.model().issue(r.on);
          if (i?.open && !i.assignees.includes(store.me)) store.assign(r);
        }
        // The user cancelled it, or Lines took it back because its issue or pull request was closed. Only a report sets `ended`.
        const unwanted = r.state === "cancelled" || (!isActive(r) && !r.ended);
        if (unwanted && !r.thread && p.thread) return json(store.tooLate(run, p.thread, p.link ?? null));
        // An older dispatcher says "it wasn't posted" also when it couldn't tell Lines that it was. Then nobody knows yet.
        const blind = Number(store.get("dispatcherV") ?? 1) < DISPATCHER_ATTEMPTS;
        if (isCommand(r) && p.state === "failed" && blind && !refused(p.error ?? "")) return json(r);
        // It was given up because nobody knew, and now somebody does.
        const late = !!r.unsure && r.state === "failed" && !!p.state;
        // The agent can ask or report before the dispatcher has registered its thread.
        if ((!isActive(r) && !late) || r.state === "watching" || (r.state === "question" && p.state === "working"))
          return json(
            store.updateRun(run, {
              thread: p.thread ?? r.thread,
              link: p.link ?? r.link,
              ...(p.thread && !r.thread && r.state === "question" ? { reviewRound: reviewRound(r, reviewBase) } : {}),
            }),
          );
        if (p.state !== "reported")
          return json(
            store.updateRun(run, {
              ...p,
              ...(p.state === "failed" && r.state === "queued" && !isCommand(r) ? { tried: null } : {}),
              ...(p.state ? { seen: false, unsure: false } : {}),
              ...(p.thread && !r.thread && p.state === "working" ? { reviewRound: reviewRound(r, reviewBase) } : {}),
            }),
          );
        const done = r.kind === "ask-review";
        const now = store.report(run, { summary: p.summary ?? "Finished without a report." });
        o.poke();
        // The page shows the new reviewer. There is nothing else to read.
        return json(done ? store.updateRun(run, { seen: true, unsure: false }) : now);
      }
      return json({ error: "Not found" }, 404);
    }

    only("user");
    if (req.method === "GET") {
      if (url.pathname === "/api/world") {
        // The page also reads in the background, when nobody looks at it.
        if (req.headers.get("x-lines-visit") === "1") store.seen();
        const tag = `"${store.tag}"`;
        // `now` moves on every call, so the tag follows the data instead of the bytes.
        if (req.headers.get("if-none-match") === tag) return new Response(null, { status: 304, headers: { etag: tag } });
        const gz = Bun.gzipSync(Buffer.from(JSON.stringify(store.world())));
        return new Response(gz, {
          headers: { "content-type": "application/json", "content-encoding": "gzip", etag: tag, "cache-control": "private, no-cache" },
        });
      }
      if (url.pathname === "/api/events") return events(req.signal);
      if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
      return file(url.pathname);
    }

    // A custom header can't be sent from another site without permission, so this stops forged requests.
    if (req.headers.get("x-lines") !== "1") throw new Denied("Missing header", 403);
    if (at === "POST /api/seen") {
      store.seen();
      return json({ ok: true });
    }
    if (at === "POST /api/sync") {
      o.poke();
      return json({ ok: true }, 202);
    }
    if (at === "POST /api/runs") return json(createRun(await read(req, Body.run)), 201);
    if (at === "POST /api/tasks") {
      const b = await read(req, Body.addTask);
      const plan = b.plan ?? (b.from ? store.model().planOf(b.from) : undefined) ?? "other";
      return json(
        store.addTask({
          ...b,
          plan,
          kind: b.who.toLowerCase() === "you" ? "hand" : "decide",
          gates: [],
          message: null,
          origin: "you",
          run: null,
        }),
        201,
      );
    }
    if (at === "PUT /api/mine") {
      const b = await read(req, Body.mine);
      store.note(b.key, b.text);
      return json({ ok: true });
    }
    const m = /^\/api\/(runs|tasks|questions|orders)\/([\w-]+)(?:\/(\w+))?$/.exec(url.pathname);
    if (m && req.method === "POST") {
      const [, what, id, verb] = m as unknown as [string, string, string, string | undefined];
      if (what === "runs" && verb === "cancel") return json(store.cancelRun(id));
      if (what === "runs" && verb === "seen") return json(store.updateRun(id, { seen: true }));
      if (what === "runs" && verb === "keep") return json(store.keep(id));
      if (what === "runs" && verb === "watch") return json(watch(id, (await read(req, Body.watch)).on));
      if (what === "tasks" && !verb) return json(store.updateTask(id, await read(req, Body.task)));
      if (what === "orders" && !verb) return json(store.ignoreOrder(id, (await read(req, Body.order)).ignored));
      if (what === "questions" && verb === "answer") return json(store.answer(id, (await read(req, Body.answer)).text));
    }
    return json({ error: "Not found" }, 404);
  }

  return async (req: Request): Promise<Response> => {
    try {
      return await route(req);
    } catch (e) {
      if (e instanceof Denied) return json({ error: e.message }, e.status);
      if (e instanceof NotFound) return json({ error: e.message }, 404);
      if (e instanceof Conflict) return json({ error: e.message }, 409);
      if (e instanceof z.ZodError) return json({ error: z.prettifyError(e) }, 400);
      if (e instanceof SyntaxError) return json({ error: "The body isn't valid JSON" }, 400);
      console.error(e);
      return json({ error: "Something broke in Lines" }, 500);
    }
  };
}
