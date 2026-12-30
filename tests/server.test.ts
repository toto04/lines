import { describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { Dispatcher, type Lines } from "../src/dispatcher/dispatch";
import { Refused } from "../src/dispatcher/outcome";
import type { Threads } from "../src/dispatcher/t3";
import { createApp, type Job } from "../src/server/app";
import { createFront } from "../src/server/auth";
import type { Store } from "../src/server/store";
import { rabbitTick } from "../src/server/sync";
import type { Run, World } from "../src/shared/types";
import { dispatcher, issue, LIMITED, pull, store } from "./helpers";

const AGENT = "agent-token-agent-token-agent";
const WIDGET = "widget-token-widget-token-wid";
const conf = { team: "team.example", aud: "aud-1", emails: [], agentToken: AGENT, widgetToken: WIDGET };
function setup(s: Store) {
  const front = createFront({ ...conf, mode: "off" });
  const app = createApp({
    store: s,
    auth: async (r) => {
      const at = await front(r);
      return { role: at === "browser" ? "user" : at, user: s.first.id };
    },
    poke: () => {},
    look: async () => {},
    dist: "/nonexistent",
    webhookSecret: "hook",
    pollMs: 20,
  });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { "x-lines": "1" }) => {
    const res = await app(
      new Request(`http://x${path}`, {
        method,
        headers: { "content-type": "application/json", ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
    return { status: res.status, body: (await res.json().catch(() => null)) as never };
  };
  const agent = { authorization: `Bearer ${AGENT}` };
  const mcp = async (name: string, args: unknown) => {
    const r = await call(
      "POST",
      "/mcp",
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      { ...agent, accept: "application/json, text/event-stream" },
    );
    const { result } = r.body as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: result.content[0]?.text ?? "", error: !!result.isError };
  };
  return { app, call, agent, mcp };
}

describe("who may do what", () => {
  test("Cloudflare Access tokens are checked, and service tokens need a Lines token too", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const other = await generateKeyPair("RS256");
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: "RS256" }] });
    const front = createFront({ ...conf, mode: "access", emails: ["me@example.org"] }, jwks);
    const jwt = (claims: Record<string, unknown>, o: { aud?: string; iss?: string; key?: CryptoKey; exp?: string } = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256" })
        .setIssuer(o.iss ?? "https://team.example")
        .setAudience(o.aud ?? "aud-1")
        .setIssuedAt()
        .setExpirationTime(o.exp ?? "5m")
        .sign(o.key ?? privateKey);
    const role = (token?: string, bearer?: string) =>
      front(
        new Request("http://x/", {
          headers: { ...(token && { "cf-access-jwt-assertion": token }), ...(bearer && { authorization: `Bearer ${bearer}` }) },
        }),
      ).catch((e: Error) => e.message);
    const me = await jwt({ email: "Me@example.org" });
    const service = await jwt({ common_name: "abc.access" });
    expect(await role(me)).toBe("browser");
    expect(await role(service, AGENT)).toBe("agent");
    expect(await role(service, WIDGET)).toBe("widget");
    expect(await role(service)).toMatch(/needs a Lines token/);
    // One that is here to get a Lines token can't have one yet, but it has to get past Access like all others.
    const linking = (jwt?: string) =>
      front(new Request("http://x/", { headers: { ...(jwt && { "cf-access-jwt-assertion": jwt }) } }), undefined, true).catch(
        (e: Error) => e.message,
      );
    expect(await linking(service)).toBe("browser");
    expect(await linking()).toMatch(/Not signed in/);
    expect(await linking(await jwt({ email: "you@example.org" }))).toMatch(/isn't on the list/);
    expect(await role(undefined, AGENT)).toMatch(/Not signed in/);
    expect(await role(await jwt({ email: "you@example.org" }))).toMatch(/isn't on the list/);
    for (const bad of [
      await jwt({ email: "me@example.org" }, { aud: "other" }),
      await jwt({ email: "me@example.org" }, { iss: "https://evil.example" }),
      await jwt({ email: "me@example.org" }, { key: other.privateKey }),
      await jwt({ email: "me@example.org" }, { exp: "-1m" }),
    ])
      expect(await role(bad)).toMatch(/isn't valid/);
    // Nobody can try out tokens that people made without getting past Access first.
    const asked: string[] = [];
    const theirs = (jwt?: string, bearer = "one-of-theirs") =>
      front(
        new Request("http://x/", { headers: { ...(jwt && { "cf-access-jwt-assertion": jwt }), authorization: `Bearer ${bearer}` } }),
        (t) => (asked.push(t), t === "one-of-theirs" ? { whose: "marco" } : null),
      ).catch((e: Error) => e.message);
    expect(await theirs()).toMatch(/Not signed in/);
    expect(await theirs(service, AGENT)).toBe("agent");
    expect(asked).toEqual([]);
    expect(await theirs(service)).toEqual({ whose: "marco" });
    expect(await theirs(service, "nobodys")).toBe("Unknown token");
  });
  test("tokens stay in their lane", async () => {
    const { call, agent } = setup(store());
    const widget = { authorization: `Bearer ${WIDGET}` };
    expect((await call("GET", "/api/widget", undefined, widget)).status).toBe(200);
    expect((await call("GET", "/api/dispatch/poll", undefined, widget)).status).toBe(403);
    expect((await call("GET", "/api/world", undefined, agent)).status).toBe(403);
    expect((await call("POST", "/api/runs", { kind: "custom", on: null, brief: "x" }, { ...agent, "x-lines": "1" })).status).toBe(403);
    expect((await call("GET", "/api/widget", undefined, { authorization: "Bearer nope" })).status).toBe(401);
    expect((await call("POST", "/mcp", {}, {})).status).toBe(403);
  });
  test("other sites can't send changes, and webhooks need the right signature", async () => {
    const { call } = setup(store());
    expect((await call("POST", "/api/runs", { kind: "custom", on: null, brief: "x" }, {})).status).toBe(403);
    expect((await call("POST", "/webhooks/github", {}, { "x-hub-signature-256": "sha256=00" })).status).toBe(401);
  });
  test("files outside the web app aren't served", async () => {
    const { app } = setup(store());
    expect((await app(new Request("http://x/..%2f..%2fetc/passwd.txt"))).status).toBe(404);
  });
});

describe("runs", () => {
  test("from the app to an agent and back", async () => {
    const s = store(issue("backend#1"), pull("backend#2"));
    const { call, agent, mcp } = setup(s);
    const run = (await call("POST", "/api/runs", { kind: "review", on: "backend#2" })).body as Run;
    expect(run.brief).toContain("/pull/2");
    expect((await call("POST", "/api/runs", { kind: "review", on: "backend#2" })).status).toBe(409);
    const { jobs } = (await call("GET", "/api/dispatch/poll", undefined, agent)).body as { jobs: Job[] };
    expect(jobs).toMatchObject([{ type: "launch", run: run.id, repo: "backend", number: 2 }]);
    await call("POST", "/api/dispatch/update", { run: run.id, state: "working", thread: "th1" }, agent);

    const q = JSON.parse((await mcp("lines_ask", { run: run.id, question: "Which one?", options: ["A", "B"] })).text) as { id: string };
    expect(s.first.getRun(run.id).state).toBe("question");
    expect((await call("POST", `/api/questions/${q.id}/answer`, { text: "A" })).status).toBe(200);
    expect((await call("POST", `/api/questions/${q.id}/answer`, { text: "B" })).status).toBe(409);
    const next = ((await call("GET", "/api/dispatch/poll", undefined, agent)).body as { jobs: Job[] }).jobs;
    expect(next).toMatchObject([{ type: "say", thread: "th1" }]);
    expect(next[0]?.text).toContain("Answer: A");
    await call("POST", "/api/dispatch/sent", { id: next[0]?.id }, agent);
    expect(s.first.outbox()).toEqual([]);

    await mcp("lines_report", { run: run.id, summary: "Reviewed. Two findings posted." });
    // The dispatcher notices the end later. It must not replace the agent's report.
    await call("POST", "/api/dispatch/update", { run: run.id, state: "reported", summary: "last message" }, agent);
    expect(s.first.getRun(run.id)).toMatchObject({ state: "watching", summary: "Reviewed. Two findings posted.", seen: false });
    await mcp("lines_report", { run: run.id, summary: "Everything is fixed.", finished: true });
    expect(s.first.getRun(run.id)).toMatchObject({ state: "reported", summary: "Everything is fixed." });
  });
  test("a report says which pull request came out of it", async () => {
    const s = store(issue("web#1"));
    const { call, mcp } = setup(s);
    const run = (await call("POST", "/api/runs", { kind: "work", on: "web#1" })).body as Run;
    const links = [{ label: "Pull request", url: "https://github.com/Acme/web/pull/7#issuecomment-1" }];
    expect((await mcp("lines_report", { run: run.id, summary: "Opened it.", links })).text).toContain("End your turn");
    expect(s.first.getRun(run.id)).toMatchObject({ state: "watching", pr: "web#7" });
  });
  test("a cancelled run stops its thread and refuses more notes", async () => {
    const s = store();
    const { call, agent, mcp } = setup(s);
    const run = (await call("POST", "/api/runs", { kind: "custom", on: null, brief: "Do a thing" })).body as Run;
    await call("POST", "/api/dispatch/update", { run: run.id, state: "working", thread: "th" }, agent);
    await call("POST", `/api/runs/${run.id}/cancel`, {});
    expect(s.first.outbox()).toMatchObject([{ type: "stop", thread: "th" }]);
    expect(await mcp("lines_note", { run: run.id, kind: "progress", text: "still going" })).toMatchObject({ error: true });
  });
  test("agents add to-dos once, and mistakes are explained", async () => {
    const s = store(issue("admin#146", { subs: 1 }), issue("admin#1", { parent: "admin#146" }));
    const { mcp } = setup(s);
    const todo = { title: "Ask about art. 11", asks: "Direttivo", why: "It blocks the next step", on: "admin#1", gates: ["admin#1"] };
    expect((await mcp("lines_todo", todo)).error).toBe(false);
    expect(await mcp("lines_todo", todo)).toMatchObject({ error: true });
    expect((await mcp("lines_todo", { ...todo, title: "Other", on: "admin#99" })).text).toContain("isn't in Lines");
    expect(s.first.world().tasks).toMatchObject([{ assignee: "me", asks: "Direttivo", by: "me", plan: "people", origin: "agent" }]);
    const m = s.first.model();
    expect(m.duties("me").todo.map((d) => d.verb)).toEqual(["Ask Direttivo"]);
    expect(m.state(m.issue("admin#1") as never)).toBe("blocked");
  });
});

test("says on the issue when GitHub doesn't let the user be assigned", async () => {
  const s = store(issue("web#1"));
  const { call, agent } = setup(s);
  dispatcher(s, "3");
  const run = (await call("POST", "/api/runs", { kind: "work", on: "web#1" })).body as Run;
  await call("POST", "/api/dispatch/update", { run: run.id, state: "working", thread: "th" }, agent);
  for (let i = 0; i < 8; i++) {
    const [o] = s.first.outbox();
    expect(o?.type).toBe("assign");
    await call("POST", "/api/dispatch/sent", { id: o?.id, busy: true, error: "No access" }, agent);
  }
  expect(s.first.outbox()).toEqual([]);
  expect(s.first.model().notesOn("web#1")).toMatchObject([{ kind: "warning", text: expect.stringContaining("No access") }]);
});

describe("CodeRabbit triggers", () => {
  const limited = (k: string, at: Date) => pull(k, { rabbit: { title: "Review rate limited", comment: LIMITED, at: at.toISOString() } });
  test("wait for the limit, go out one at a time, and try again when it is back", async () => {
    const t0 = new Date();
    const s = store(limited("web#1", t0), limited("web#2", t0));
    const { call, agent } = setup(s);
    const a = (await call("POST", "/api/runs", { kind: "rabbit-trigger", on: "web#1" })).body as Run;
    const b = (await call("POST", "/api/runs", { kind: "rabbit-trigger", on: "web#2" })).body as Run;
    expect(a.state).toBe("scheduled");
    expect((await call("GET", "/api/dispatch/poll", undefined, agent)).body as { jobs: Job[] }).toMatchObject({ jobs: [] });

    const later = +t0 + 62 * 60_000;
    rabbitTick(s.first, later);
    expect([s.first.getRun(a.id).state, s.first.getRun(b.id).state]).toEqual(["queued", "scheduled"]);
    const { jobs } = (await call("GET", "/api/dispatch/poll", undefined, agent)).body as { jobs: Job[] };
    expect(jobs).toMatchObject([{ type: "comment", repo: "web", number: 1, text: "@coderabbitai review" }]);
    // Asked again before CodeRabbit reacts: the comment must not go out twice.
    expect(((await call("GET", "/api/dispatch/poll", undefined, agent)).body as { jobs: Job[] }).jobs).toEqual([]);

    // Somebody else used the review: back to waiting.
    s.saveRaw([limited("web#1", new Date(later))]);
    rabbitTick(s.first, later + 60_000);
    expect(s.first.getRun(a.id).state).toBe("scheduled");
    // Then it works.
    s.saveRaw([pull("web#1", { rabbit: { title: "Finished", open: 3 } })]);
    rabbitTick(s.first, later + 120_000);
    expect(s.first.getRun(a.id)).toMatchObject({ state: "reported" });
  });
  test("a paused review is resumed, and silence is reported", async () => {
    const s = store(pull("web#1", { rabbit: { title: "Review paused", resolved: 1 } }));
    const { call, agent } = setup(s);
    const r = (await call("POST", "/api/runs", { kind: "rabbit-trigger", on: "web#1" })).body as Run;
    expect(((await call("GET", "/api/dispatch/poll", undefined, agent)).body as { jobs: Job[] }).jobs[0]?.text).toBe(
      "@coderabbitai resume",
    );
    rabbitTick(s.first, Date.now() + 21 * 60_000);
    expect(s.first.getRun(r.id).state).toBe("failed");
  });
});

test("time away starts at the last visit and stays put while you look around", () => {
  const s = store();
  const t = Date.now();
  s.first.seen(t - 5 * 36e5);
  s.first.seen(t);
  s.first.seen(t + 60_000);
  expect((s.first.world() as World).awaySince).toBe(new Date(t - 5 * 36e5).toISOString());
});

describe("dispatcher", () => {
  const make = (t: Partial<Threads> = {}) => {
    const log: unknown[] = [];
    const lines: Lines = {
      poll: async () => ({ jobs: [], watch: [] }),
      attempt: async () => true,
      unclear: async (id, how) => void log.push({ [how]: id }),
      update: async (u) => void log.push(u),
      sent: async (id, busy, error) => void log.push(error ? { error: id } : busy ? { busy: id } : { sent: id }),
    };
    const t3: Threads = {
      launch: async (l) => (log.push({ launch: [l.repo, l.base, l.run] }), "th9"),
      find: async () => null,
      say: async (...a) => void log.push({ say: a }),
      status: async () => ({ running: false, waiting: false, link: null, failed: false, last: "All done" }),
      heard: async () => "no",
      settle: async (thread) => (log.push({ settle: thread }), true),
      ...t,
    };
    return {
      log,
      d: new Dispatcher(
        lines,
        t3,
        async (...a) => void log.push({ comment: a }),
        async () => "dev",
        async (...a) => void log.push({ ask: a }),
        async (...a) => void log.push({ assign: a }),
      ),
    };
  };
  test("a repo that can't be read holds up nobody, and is said after a few tries", async () => {
    const log: unknown[] = [];
    const lines = {
      attempt: async () => true,
      unclear: async (id: string, how: string) => void log.push({ [how]: id }),
      update: async (u: object) => void log.push(u),
    } as unknown as Lines;
    const t3 = { find: async () => null, launch: async () => "th9" } as unknown as Threads;
    const d = new Dispatcher(
      lines,
      t3,
      async () => {},
      async () => {
        throw new Error("Could not resolve to a Repository");
      },
    );
    for (let i = 0; i < 5; i++)
      await d.batch([{ type: "launch", id: "r1", run: "r1", title: "T", text: "Do it", repo: "gone", number: 1 }]);
    expect(log).toEqual([
      ...Array(4).fill({ later: "r1" }),
      { run: "r1", state: "failed", error: "The agent couldn't be started. Could not resolve to a Repository" },
    ]);
  });
  test("starts threads in the right project, from the repo's default branch", async () => {
    const { d, log } = make();
    await d.run({ type: "launch", id: "r1", run: "r1", title: "T", text: "Do it", repo: "web", number: 1 });
    await d.run({ type: "launch", id: "r2", run: "r2", title: "T", text: "Do it" });
    expect(log).toEqual([
      { launch: ["web", "dev", "r1"] },
      { run: "r1", state: "working", thread: "th9" },
      { launch: [undefined, undefined, "r2"] },
      { run: "r2", state: "working", thread: "th9" },
    ]);
  });
  test("doesn't start a run twice when Lines couldn't be told", async () => {
    const { d, log } = make();
    const job = { type: "launch", id: "r1", run: "r1", title: "T", text: "Do it", repo: "web", number: 1 } as const;
    await d.run(job);
    await d.run(job);
    expect(log.filter((x) => (x as { launch?: unknown }).launch)).toHaveLength(1);
  });
  test("only posts CodeRabbit commands by itself", async () => {
    const { d, log } = make();
    await d.run({ type: "comment", id: "r", run: "r", repo: "web", number: 1, text: "LGTM, merging" });
    expect(log).toMatchObject([{ state: "failed" }]);
    await d.run({ type: "comment", id: "r", run: "r", repo: "web", number: 1, text: "@coderabbitai review" });
    expect(log[1]).toEqual({ comment: ["web", 1, "@coderabbitai review"] });
  });
  test("an agent that ends without a report is closed on the second look", async () => {
    const { d, log } = make();
    const list = [{ run: "r", thread: "t", waiting: false, link: true }];
    await d.watch(list);
    expect(log).toEqual([]);
    await d.watch(list);
    expect(log).toEqual([{ run: "r", state: "reported", summary: "All done" }]);
  });
  test("a wake-up never lands in a thread that is busy or shows a question", async () => {
    const job = { type: "wake", id: "o1", run: "r", thread: "t", text: "News" } as const;
    const busy = make({ status: async () => ({ running: true, waiting: true, link: null, failed: false, last: null }) });
    await busy.d.run(job);
    expect(busy.log).toEqual([{ busy: "o1" }]);
    const free = make();
    await free.d.run(job);
    expect(free.log).toEqual([{ say: ["t", "News"] }, { sent: "o1" }]);
  });
  test("a deleted thread doesn't hold up the others forever", async () => {
    const { d, log } = make({
      say: async () => {
        throw new Refused("No such thread");
      },
    });
    const job = { type: "say", id: "o1", run: "r", thread: "t", text: "Hi" } as const;
    for (let i = 0; i < 4; i++) expect(d.run(job)).rejects.toThrow("No such thread");
    await d.run(job);
    expect(log).toEqual([{ error: "o1" }]);
  });
  test("tells Lines that a thread waits for the user, once", async () => {
    const { d, log } = make({ status: async () => ({ running: true, waiting: true, link: "https://t3/x", failed: false, last: null }) });
    await d.watch([{ run: "r", thread: "t", waiting: false, link: false }]);
    await d.watch([{ run: "r", thread: "t", waiting: true, link: true }]);
    expect(log).toEqual([{ run: "r", waiting: true, link: "https://t3/x" }]);
  });
  test("notices a thread that was deleted, but not a T3 Code that restarts", async () => {
    const list = [{ run: "r", thread: "t", waiting: false, link: true }];
    const fails = (text: string) =>
      make({
        status: async () => {
          throw new Error(text);
        },
      });
    const gone = fails("Thread t is no longer available. Thread ids belong to one environment.");
    await gone.d.watch(list);
    expect(gone.log).toEqual([]);
    await gone.d.watch(list);
    expect(gone.log).toMatchObject([{ run: "r", state: "failed" }]);
    const down = fails("No T3 Code server is running");
    for (let i = 0; i < 5; i++) await down.d.watch(list);
    expect(down.log).toEqual([]);
  });
  test("settles threads that are free, and assigns without a thread", async () => {
    const settle = { type: "settle", id: "o1", run: "r", thread: "t" } as const;
    const free = make();
    await free.d.run(settle);
    await free.d.run({ type: "assign", id: "o2", run: "r", thread: "", text: "me", repo: "web", number: 1 });
    expect(free.log).toEqual([{ settle: "t" }, { sent: "o1" }, { assign: ["web", 1, "me"] }, { sent: "o2" }]);
    const busy = make({ status: async () => ({ running: true, waiting: false, link: null, failed: false, last: null }) });
    await busy.d.run(settle);
    const old = make({ settle: async () => false });
    await old.d.run(settle);
    expect([busy.log, old.log]).toEqual([[{ busy: "o1" }], [{ busy: "o1" }]]);
    // It never throws: that would hold up the agents behind it.
    const gone = make({
      settle: async () => {
        throw new Error("The thread was not found.");
      },
    });
    await gone.d.run(settle);
    expect(gone.log).toEqual([{ sent: "o1" }]);
    const down = make({
      settle: async () => {
        throw new Error("No T3 Code server is running");
      },
    });
    await down.d.run(settle);
    expect(down.log).toEqual([{ error: "o1" }]);
  });
  test("asks for reviews, but only real logins", async () => {
    const { d, log } = make();
    await d.run({ type: "ask-review", id: "r", run: "r", repo: "web", number: 1, text: "anna" });
    await d.run({ type: "ask-review", id: "r", run: "r", repo: "web", number: 1, text: "a -f x=y" });
    expect(log).toMatchObject([{ ask: ["web", 1, "anna"] }, { state: "reported" }, { state: "failed" }]);
  });
});
