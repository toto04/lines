import { describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { Dispatcher, type Lines } from "../src/dispatcher/dispatch";
import type { Threads } from "../src/dispatcher/t3";
import { createApp, type Job } from "../src/server/app";
import { createAuth } from "../src/server/auth";
import type { Store } from "../src/server/store";
import { rabbitTick } from "../src/server/sync";
import type { Run, World } from "../src/shared/types";
import { issue, LIMITED, pull, store } from "./helpers";

const AGENT = "agent-token-agent-token-agent";
const WIDGET = "widget-token-widget-token-wid";
const conf = { team: "team.example", aud: "aud-1", emails: [], agentToken: AGENT, widgetToken: WIDGET };
function setup(s: Store, auth = createAuth({ ...conf, mode: "off" })) {
  const app = createApp({ store: s, auth, poke: () => {}, dist: "/nonexistent", webhookSecret: "hook", pollMs: 20 });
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
    const auth = createAuth({ ...conf, mode: "access", emails: ["me@example.org"] }, jwks);
    const jwt = (claims: Record<string, unknown>, o: { aud?: string; iss?: string; key?: CryptoKey; exp?: string } = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256" })
        .setIssuer(o.iss ?? "https://team.example")
        .setAudience(o.aud ?? "aud-1")
        .setIssuedAt()
        .setExpirationTime(o.exp ?? "5m")
        .sign(o.key ?? privateKey);
    const role = (token?: string, bearer?: string) =>
      auth(
        new Request("http://x/", {
          headers: { ...(token && { "cf-access-jwt-assertion": token }), ...(bearer && { authorization: `Bearer ${bearer}` }) },
        }),
      ).catch((e: Error) => e.message);
    const me = await jwt({ email: "Me@example.org" });
    const service = await jwt({ common_name: "abc.access" });
    expect(await role(me)).toBe("user");
    expect(await role(service, AGENT)).toBe("agent");
    expect(await role(service, WIDGET)).toBe("widget");
    expect(await role(service)).toMatch(/needs a Lines token/);
    expect(await role(undefined, AGENT)).toMatch(/Not signed in/);
    expect(await role(await jwt({ email: "you@example.org" }))).toMatch(/isn't on the list/);
    for (const bad of [
      await jwt({ email: "me@example.org" }, { aud: "other" }),
      await jwt({ email: "me@example.org" }, { iss: "https://evil.example" }),
      await jwt({ email: "me@example.org" }, { key: other.privateKey }),
      await jwt({ email: "me@example.org" }, { exp: "-1m" }),
    ])
      expect(await role(bad)).toMatch(/isn't valid/);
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
    expect(s.getRun(run.id).state).toBe("question");
    expect((await call("POST", `/api/questions/${q.id}/answer`, { text: "A" })).status).toBe(200);
    expect((await call("POST", `/api/questions/${q.id}/answer`, { text: "B" })).status).toBe(409);
    const next = ((await call("GET", "/api/dispatch/poll", undefined, agent)).body as { jobs: Job[] }).jobs;
    expect(next).toMatchObject([{ type: "say", thread: "th1" }]);
    expect(next[0]?.text).toContain("Answer: A");
    await call("POST", "/api/dispatch/sent", { id: next[0]?.id }, agent);
    expect(s.outbox()).toEqual([]);

    await mcp("lines_report", { run: run.id, summary: "Reviewed. Two findings posted." });
    // The dispatcher notices the end later. It must not replace the agent's report.
    await call("POST", "/api/dispatch/update", { run: run.id, state: "reported", summary: "last message" }, agent);
    expect(s.getRun(run.id)).toMatchObject({ state: "reported", summary: "Reviewed. Two findings posted.", seen: false });
  });
  test("a cancelled run stops its thread and refuses more notes", async () => {
    const s = store();
    const { call, agent, mcp } = setup(s);
    const run = (await call("POST", "/api/runs", { kind: "custom", on: null, brief: "Do a thing" })).body as Run;
    await call("POST", "/api/dispatch/update", { run: run.id, state: "working", thread: "th" }, agent);
    await call("POST", `/api/runs/${run.id}/cancel`, {});
    expect(s.outbox()).toMatchObject([{ type: "stop", thread: "th" }]);
    expect(await mcp("lines_note", { run: run.id, kind: "progress", text: "still going" })).toMatchObject({ error: true });
  });
  test("agents add to-dos once, and mistakes are explained", async () => {
    const s = store(issue("admin#146", { subs: 1 }), issue("admin#1", { parent: "admin#146" }));
    const { mcp } = setup(s);
    const todo = { title: "Ask about art. 11", who: "Direttivo", why: "It blocks the next step", on: "admin#1", gates: ["admin#1"] };
    expect((await mcp("lines_todo", todo)).error).toBe(false);
    expect(await mcp("lines_todo", todo)).toMatchObject({ error: true });
    expect((await mcp("lines_todo", { ...todo, title: "Other", on: "admin#99" })).text).toContain("isn't in Lines");
    expect(s.world().tasks).toMatchObject([{ kind: "decide", plan: "people", origin: "agent" }]);
    const m = s.model();
    expect(m.duties("me").todo.map((d) => d.verb)).toEqual(["Ask Direttivo"]);
    expect(m.state(m.issue("admin#1") as never)).toBe("blocked");
  });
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
    rabbitTick(s, later);
    expect([s.getRun(a.id).state, s.getRun(b.id).state]).toEqual(["queued", "scheduled"]);
    const { jobs } = (await call("GET", "/api/dispatch/poll", undefined, agent)).body as { jobs: Job[] };
    expect(jobs).toMatchObject([{ type: "comment", repo: "web", number: 1, text: "@coderabbitai review" }]);
    // Asked again before CodeRabbit reacts: the comment must not go out twice.
    expect(((await call("GET", "/api/dispatch/poll", undefined, agent)).body as { jobs: Job[] }).jobs).toEqual([]);

    // Somebody else used the review: back to waiting.
    s.saveRaw([limited("web#1", new Date(later))]);
    rabbitTick(s, later + 60_000);
    expect(s.getRun(a.id).state).toBe("scheduled");
    // Then it works.
    s.saveRaw([pull("web#1", { rabbit: { title: "Finished", open: 3 } })]);
    rabbitTick(s, later + 120_000);
    expect(s.getRun(a.id)).toMatchObject({ state: "reported" });
  });
  test("a paused review is resumed, and silence is reported", async () => {
    const s = store(pull("web#1", { rabbit: { title: "Review paused", resolved: 1 } }));
    const { call, agent } = setup(s);
    const r = (await call("POST", "/api/runs", { kind: "rabbit-trigger", on: "web#1" })).body as Run;
    expect(((await call("GET", "/api/dispatch/poll", undefined, agent)).body as { jobs: Job[] }).jobs[0]?.text).toBe(
      "@coderabbitai resume",
    );
    rabbitTick(s, Date.now() + 21 * 60_000);
    expect(s.getRun(r.id).state).toBe("failed");
  });
});

test("time away starts at the last visit and stays put while you look around", () => {
  const s = store();
  const t = Date.now();
  s.seen(t - 5 * 36e5);
  s.seen(t);
  s.seen(t + 60_000);
  expect((s.world() as World).awaySince).toBe(new Date(t - 5 * 36e5).toISOString());
});

describe("dispatcher", () => {
  const make = (t: Partial<Threads> = {}) => {
    const log: unknown[] = [];
    const lines: Lines = {
      poll: async () => ({ jobs: [], watch: [] }),
      update: async (u) => void log.push(u),
      sent: async (id) => void log.push({ sent: id }),
    };
    const t3: Threads = {
      launch: async (l) => (log.push({ launch: [l.repo, l.base, l.run] }), "th9"),
      say: async (...a) => void log.push({ say: a }),
      status: async () => ({ running: false, failed: false, last: "All done" }),
      ...t,
    };
    return {
      log,
      d: new Dispatcher(
        lines,
        t3,
        async (...a) => void log.push({ comment: a }),
        async () => "dev",
      ),
    };
  };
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
    await d.watch([{ run: "r", thread: "t" }]);
    expect(log).toEqual([]);
    await d.watch([{ run: "r", thread: "t" }]);
    expect(log).toEqual([{ run: "r", state: "reported", summary: "All done" }]);
  });
});
