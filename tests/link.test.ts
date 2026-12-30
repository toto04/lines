/** Linking a machine: the code, the token that it gets for it, and what happens to the machine before. */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Job } from "../src/server/app";
import { LinkCodes } from "../src/server/link-codes";
import type { Person } from "../src/server/person";
import type { Store } from "../src/server/store";
import { BOX_VERSION } from "../src/shared/box";
import { browser, ENV, fresh, gh, open, until } from "./browser";

fresh();
afterEach(() => void setSystemTime());

const SETTINGS = ENV.agentToken;
const JSON_RPC = { accept: "application/json, text/event-stream", "content-type": "application/json" };
type Got = { token: string; login: string; org: string; error: string; machine: string };

/** Anna has set it up, and Marco has an account too. */
async function ready() {
  const l = open();
  await l.signIn();
  await l.connect("Acme");
  await l.read();
  const store = l.lines.store as Store;
  const marco = browser(l.lines);
  await marco.github("marco");
  const as = (login: string) => store.everybody().find((p) => p.login === login) as Person;
  const code = async (b: Pick<typeof marco, "call">) => {
    const r = await b.call("POST", "/api/box/code");
    expect(r.status).toBe(201);
    return (r.data as { code: string }).code;
  };
  /** What a machine sends. It has no cookies, and no header of the page. */
  const link = async (code: string, o: object = {}) => {
    const r = await browser(l.lines).call("POST", "/api/box/link", { code, name: "naydra", ...o }, { "x-lines": "" });
    return { status: r.status, ...(r.data as Got) };
  };
  const box = (token: string, method = "GET", to = "/api/dispatch/poll?v=5&host=naydra", body?: unknown) =>
    browser(l.lines).call(method, to, body, { authorization: `Bearer ${token}`, ...JSON_RPC });
  const jobs = async (token: string) => ((await box(token)).data as { jobs: Job[] }).jobs;
  const go = async (b: Pick<typeof marco, "call">, brief = "Go") => {
    const r = await b.call("POST", "/api/runs", { kind: "custom", on: null, brief });
    expect(r.status).toBe(201);
    return (r.data as { id: string }).id;
  };
  const disconnect = async (b: Pick<typeof marco, "call" | "account">) =>
    (await b.call("POST", "/api/box/disconnect", { since: (await b.account()).machine?.since ?? "" })).status;
  /** A poll that has nothing to do and waits by now. */
  const waits = async (login: string, token: string) => {
    const listeners = (as(login) as unknown as { listeners: Set<unknown> }).listeners;
    const before = listeners.size;
    const answer = box(token);
    await until(() => listeners.size > before);
    return { answer };
  };
  return { ...l, store, marco, as, code, link, box, jobs, go, disconnect, waits };
}

describe("a code", () => {
  test("gets a machine a token that works for its owner", async () => {
    const l = await ready();
    expect((await l.marco.world()).dispatcher.none).toBe(true);
    const code = await l.code(l.marco);
    expect(code).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    const got = await l.link(` ${code.toLowerCase().replace("-", " ")}`);
    expect(got).toEqual({ status: 201, token: expect.stringMatching(/^[\w-]{43}$/), login: "marco", org: "Acme" } as never);
    // It's there before it has asked for work, and what he sends waits for it.
    // The page knows by `since` that this one is new, and has nothing to say about a version it hasn't heard.
    const { since } = (await l.marco.account()).machine ?? {};
    expect(await l.marco.world()).toMatchObject({ box: "naydra", dispatcher: { at: null, none: false, since, update: null } });
    expect((await l.marco.account()).machine).toMatchObject({ name: "naydra", at: null, since: expect.any(String) });
    expect((await l.marco.account()).tokens).toEqual([]);
    const run = await l.go(l.marco);
    expect(await l.jobs(got.token)).toMatchObject([{ type: "launch", run }]);
    expect((await l.marco.account()).machine?.at).toEqual(expect.any(String));
    expect((await l.marco.world()).dispatcher).toMatchObject({ since, update: BOX_VERSION });
    // Only what a box needs.
    expect((await l.box(got.token, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
    for (const to of ["/api/world", "/api/account"]) expect([to, (await l.box(got.token, "GET", to)).status]).toEqual([to, 403]);
    for (const to of ["/api/box/code", "/api/box/disconnect"]) expect([to, (await l.box(got.token, "POST", to)).status]).toEqual([to, 403]);
    // Nobody finds it in the file.
    expect(JSON.stringify(l.store.db.query("SELECT * FROM box_tokens").all())).not.toContain(got.token);
  });

  test("works once, for ten minutes, and only the newest", async () => {
    const l = await ready();
    const old = await l.code(l.marco);
    const code = await l.code(l.marco);
    const wrong = await l.link("AAAA-AAAA");
    expect(wrong).toMatchObject({ status: 403, error: expect.stringContaining("wrong or too old") });
    expect(await l.link(old)).toEqual(wrong);
    expect((await l.link(code)).status).toBe(201);
    expect(await l.link(code, { replace: true })).toEqual(wrong);

    const slow = await l.code(l.marco);
    setSystemTime(Date.now() + 10 * 60_000 - 1000);
    expect((await l.link(slow)).status).toBe(409);
    setSystemTime(Date.now() + 1000);
    expect(await l.link(slow, { replace: true })).toEqual(wrong);
  });

  test("survives four mistakes, and not a fifth, without saying which half was right", () => {
    const codes = new LinkCodes();
    const other = (s: string) => (s.startsWith("A") ? "BBBB" : "AAAA");
    const mine = codes.make("marco").code;
    const [first, second] = mine.split("-") as [string, string];
    const annas = codes.make("anna").code;
    // Whoever doesn't know the first half can't use up anybody's tries.
    for (let i = 0; i < 50; i++) expect(codes.owner(`${other(first)}-${second}`)).toBeNull();
    for (const s of ["", first, mine + second]) expect(codes.owner(s)).toBeNull();
    for (let i = 0; i < 4; i++) expect(codes.owner(`${first}-${other(second)}`)).toBeNull();
    expect(codes.owner(mine)).toBe("marco");
    expect(codes.owner(`${first}-${other(second)}`)).toBeNull();
    expect([codes.owner(mine), codes.owner(annas)]).toEqual([null, "anna"]);
  });

  test("needs a sign-in to make, and ends when its owner leaves", async () => {
    const l = await ready();
    expect((await browser(l.lines).call("POST", "/api/box/code")).status).toBe(401);
    const code = await l.code(l.marco);
    const id = l.as("marco").id;
    l.store.leave(id, "left");
    expect((await l.link(code)).status).toBe(403);
    l.store.arrive({ id: gh.ids.marco as number, login: "marco" }, false);
    expect((await l.link(code)).status).toBe(403);
  });

  test("is asked for in a way that Lines understands", async () => {
    const l = await ready();
    expect((await l.link("x".repeat(41))).status).toBe(400);
    expect((await browser(l.lines).call("POST", "/api/box/link", "{")).status).toBe(400);
    // A name that doesn't fit into a sentence is no reason to refuse the machine.
    expect((await l.link(await l.code(l.marco), { name: "<b>" })).status).toBe(201);
    expect((await l.marco.world()).box).toBe("your machine");
  });
});

describe("a second machine", () => {
  test("asks first, and then the first one is out, also while it waits for work", async () => {
    const l = await ready();
    const first = (await l.link(await l.code(l.marco))).token;
    const run = await l.go(l.marco);
    expect(await l.jobs(first)).toHaveLength(1);
    await l.box(first, "POST", "/api/dispatch/attempt", { id: run });
    await l.box(first, "POST", "/api/dispatch/update", { run, state: "working", thread: "th" });

    const code = await l.code(l.marco);
    expect(await l.link(code, { name: "laptop" })).toEqual({
      ...{ status: 409, error: "naydra is connected already", machine: "naydra" },
    } as never);
    const waiting = await l.waits("marco", first);
    const second = (await l.link(code, { name: "laptop", replace: true })).token;
    expect((await waiting.answer).status).toBe(401);
    expect((await l.box(first)).status).toBe(401);
    expect((await l.box(first, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    expect(await l.marco.world()).toMatchObject({ box: "laptop", dispatcher: { at: null } });
    // It can be the same machine again. If it isn't, it says that it doesn't have this thread.
    const next = await l.go(l.marco, "Next");
    expect((await l.box(second, "GET", "/api/dispatch/poll?v=5&host=laptop")).data).toMatchObject({
      jobs: [{ type: "launch", run: next }],
      watch: [{ run, thread: "th" }],
    });
  });

  test("says itself which repos it has, and what the one before said is forgotten", async () => {
    const l = await ready();
    const repos = async () => (await l.marco.world()).dispatcher.repos;
    const has = async (token: string, list: unknown) => (await l.box(token, "POST", "/api/dispatch/repos", { repos: list })).status;
    const asks = (token: string) => l.box(token, "GET", "/api/dispatch/poll?v=8&first=1");
    const { token: first } = await l.link(await l.code(l.marco));
    await asks(first);
    expect(await repos()).toBeNull();
    expect([await has(first, ["web", "api"]), await repos()]).toEqual([200, ["api", "web"]]);
    for (const odd of [["../web"], ["a b"], [""], ["x".repeat(101)], "web", Array(2001).fill("web")])
      expect(await has(first, odd)).toBe(400);
    expect((await l.world()).dispatcher.repos).toBeNull();
    const { token } = await l.link(await l.code(l.marco), { replace: true });
    await asks(token);
    expect([await has(first, ["web"]), await repos()]).toEqual([401, null]);
    expect([await has(token, []), await repos()]).toEqual([200, []]);
    await l.disconnect(l.marco);
    expect(await repos()).toBeNull();
    expect(l.store.db.query("SELECT * FROM box_repos").all()).toEqual([]);
  });

  test("doesn't start an agent again that the first one may have started", async () => {
    const l = await ready();
    const first = (await l.link(await l.code(l.marco))).token;
    const [begun, queued] = [await l.go(l.marco), await l.go(l.marco)];
    expect((await l.box(first, "POST", "/api/dispatch/attempt", { id: begun })).data as object).toEqual({ go: true });
    const { token } = await l.link(await l.code(l.marco), { replace: true });
    const mine = l.as("marco");
    expect(mine.getRun(begun)).toMatchObject({ state: "failed", unsure: true, error: expect.stringContaining("naydra was starting") });
    // It only looks. The other one was never begun, so it can go out.
    expect(await l.jobs(token)).toMatchObject([
      { type: "launch", run: queued },
      { type: "find", run: begun },
    ]);
    // It's the same machine, and the agent is there.
    await l.box(token, "POST", "/api/dispatch/update", { run: begun, state: "working", thread: "th" });
    expect(mine.getRun(begun)).toMatchObject({ state: "working", thread: "th", unsure: false, error: null });
  });

  /** Marco's agent on web#1 was just starting when the same machine was linked again. */
  async function doubtful() {
    const l = await ready();
    const work = async () => {
      const r = await l.marco.call("POST", "/api/runs", { kind: "work", on: "web#1", brief: "" });
      return { status: r.status, id: (r.data as { id: string }).id };
    };
    const { token } = await l.link(await l.code(l.marco));
    const { id: x } = await work();
    await l.box(token, "POST", "/api/dispatch/attempt", { id: x });
    const { token: again } = await l.link(await l.code(l.marco), { replace: true });
    const my = l.as("marco");
    expect(my.getRun(x)).toMatchObject({ state: "failed", unsure: true });
    const found = (t = again, run = x) => l.box(t, "POST", "/api/dispatch/update", { run, state: "working", thread: `th-${run}` });
    const tool = (name: string, args: object) =>
      l.box(again, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { run: x, ...args } } });
    return { ...l, work, x, token: again, my, found, tool };
  }

  test("stops the agent that turns up when another one has its place", async () => {
    const l = await doubtful();
    const y = await l.work();
    expect(y.status).toBe(201);
    expect(l.my.getRun(l.x)).toMatchObject({ state: "cancelled", unsure: false });
    expect((await l.jobs(l.token)).map((j) => [j.type, j.run])).toEqual([
      ["launch", y.id],
      ["find", l.x],
    ]);
    // Its own tools turn it away too.
    expect(JSON.stringify((await l.tool("lines_ask", { question: "Which one?" })).data)).toContain("Stop working");
    await l.found();
    await l.found(l.token, y.id);
    expect([l.x, y.id].map((r) => l.my.getRun(r).state)).toEqual(["cancelled", "working"]);
    expect(l.my.outbox().filter((o) => o.type === "stop")).toMatchObject([{ run: l.x, thread: `th-${l.x}` }]);
  });

  test("stops it too after the machine was disconnected", async () => {
    const l = await doubtful();
    await l.disconnect(l.marco);
    expect(l.my.getRun(l.x)).toMatchObject({ state: "cancelled", unsure: false });
    const { token } = await l.link(await l.code(l.marco));
    expect(await l.jobs(token)).toMatchObject([{ type: "find", run: l.x }]);
    await l.found(token);
    expect(l.my.getRun(l.x).state).toBe("cancelled");
    expect(await l.jobs(token)).toMatchObject([{ type: "stop", thread: `th-${l.x}` }]);
  });

  test("hears from the agent itself that it did start", async () => {
    const l = await doubtful();
    await l.tool("lines_ask", { question: "Which one?" });
    expect(l.my.getRun(l.x)).toMatchObject({ state: "question", unsure: false, error: null });
    await l.found();
    expect(l.my.getRun(l.x)).toMatchObject({ state: "question", thread: `th-${l.x}` });
  });

  test("hears from the agent itself that it's over", async () => {
    const l = await doubtful();
    await l.tool("lines_report", { summary: "It can't be done", failed: true });
    expect(l.my.getRun(l.x)).toMatchObject({ state: "failed", unsure: false, error: "It can't be done" });
    // It's over, and finding its thread doesn't change that.
    await l.found();
    expect(l.my.getRun(l.x)).toMatchObject({ state: "failed", thread: `th-${l.x}` });
  });

  test("gets everything that is sent before it has asked for work", async () => {
    const l = await ready();
    const { token } = await l.link(await l.code(l.marco));
    expect((await l.marco.world()).dispatcher).toMatchObject({ at: null, old: false, behind: false, none: false });
    // An old one says so with its first poll, and then it counts.
    const old = l.box(token, "GET", "/api/dispatch/poll?v=1&host=naydra");
    await until(() => !!l.as("marco").linked?.at);
    expect((await l.marco.world()).dispatcher).toMatchObject({ old: true, behind: true });
    await l.go(l.marco);
    await old;
  });

  test("may still have the token from before when it's linked again", async () => {
    const l = await ready();
    const { token } = await l.link(await l.code(l.marco));
    await l.disconnect(l.marco);
    const code = await l.code(l.marco);
    const r = await browser(l.lines).call("POST", "/api/box/link", { code }, { authorization: `Bearer ${token}` });
    expect(r.status).toBe(201);
  });

  test("takes the place of one with the token in the settings, which gets it back", async () => {
    const l = await ready();
    expect((await l.account()).machine).toBeNull();
    // Its poll waits, because there is nothing to do yet.
    const idle = l.box(SETTINGS);
    await until(() => !!l.as("anna").linked);
    expect((await l.account()).machine).toEqual({ name: "naydra", at: expect.any(String), since: null });
    // The page can't take away what is in the settings.
    expect(await l.disconnect(l)).toBe(404);

    const code = await l.code(l);
    expect(await l.link(code, { name: "laptop" })).toMatchObject({ status: 409, machine: "naydra" });
    const { token } = await l.link(code, { name: "laptop", replace: true });
    expect((await idle).status).toBe(401);
    const run = await l.go(l);
    expect((await l.box(SETTINGS)).status).toBe(403);
    expect((await l.box(SETTINGS, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
    expect(await l.jobs(token)).toMatchObject([{ type: "launch", run }]);
    expect((await l.world()).box).toBe("laptop");

    expect(await l.disconnect(l)).toBe(200);
    const back = l.box(SETTINGS);
    await until(() => !!l.as("anna").linked);
    expect((await l.world()).box).toBe("naydra");
    await l.go(l);
    expect((await back).status).toBe(200);
  });

  test("of somebody else is none of its business", async () => {
    const l = await ready();
    const annas = (await l.link(await l.code(l), { name: "anna-pc" })).token;
    const marcos = (await l.link(await l.code(l.marco), { name: "marco-pc" })).token;
    const [a, m] = [await l.go(l), await l.go(l.marco)];
    expect((await l.jobs(annas)).map((j) => j.run)).toEqual([a]);
    expect((await l.jobs(marcos)).map((j) => j.run)).toEqual([m]);
    await l.disconnect(l.marco);
    expect([(await l.box(marcos)).status, (await l.box(annas)).status]).toEqual([401, 200]);
  });
});

describe("a machine that is disconnected", () => {
  test("gets nothing any more, and what its agents were on is free", async () => {
    const l = await ready();
    const { token } = await l.link(await l.code(l.marco));
    const [works, queued] = [await l.go(l.marco), await l.go(l.marco)];
    await l.box(token, "POST", "/api/dispatch/update", { run: works, state: "working", thread: "th" });
    expect(await l.disconnect(l.marco)).toBe(200);
    expect((await l.box(token)).status).toBe(401);
    expect(await l.marco.world()).toMatchObject({ box: "your machine", dispatcher: { at: null, none: true } });
    expect((await l.marco.account()).machine).toBeNull();
    expect([works, queued].map((r) => l.as("marco").getRun(r).state)).toEqual(["cancelled", "cancelled"]);
    expect((await l.marco.call("POST", "/api/runs", { kind: "custom", on: null, brief: "x" })).status).toBe(409);
    // If it comes back, its agents hear that they should stop.
    const again = await l.link(await l.code(l.marco));
    expect(await l.jobs(again.token)).toMatchObject([{ type: "stop", thread: "th" }]);
  });

  test("hears it while it waits for work, and a code from before is over", async () => {
    const l = await ready();
    const { token } = await l.link(await l.code(l.marco));
    const code = await l.code(l.marco);
    const waiting = await l.waits("marco", token);
    expect(await l.disconnect(l.marco)).toBe(200);
    expect((await waiting.answer).status).toBe(401);
    expect((await l.link(code)).status).toBe(403);
    // The same goes for signing out everywhere.
    const next = await l.code(l.marco);
    expect((await l.marco.call("POST", "/api/account/sign-out", { everywhere: true })).status).toBe(200);
    expect((await l.link(next)).status).toBe(403);
  });

  test("is the one that the page shows", async () => {
    const l = await ready();
    await l.link(await l.code(l.marco));
    const { since } = (await l.marco.account()).machine ?? {};
    setSystemTime(Date.now() + 1000);
    const { token } = await l.link(await l.code(l.marco), { name: "laptop", replace: true });
    expect((await l.marco.call("POST", "/api/box/disconnect", { since })).status).toBe(409);
    expect(l.as("marco").linked).toMatchObject({ name: "laptop" });
    expect(await l.disconnect(l.marco)).toBe(200);
    expect((await l.box(token)).status).toBe(401);
  });

  test("is called what its owner likes, until another one takes its place", async () => {
    const l = await ready();
    const rename = async (name: string) => (await l.marco.call("POST", "/api/box/name", { name })).status;
    const called = async () => [(await l.marco.account()).machine?.name, (await l.marco.world()).box];
    expect(await rename("Desk")).toBe(404);

    const { token } = await l.link(await l.code(l.marco));
    expect(await rename(" The big one ")).toBe(200);
    expect(await called()).toEqual(["The big one", "The big one"]);
    for (const bad of ["<b>", "-", "x".repeat(41)]) expect([bad, await rename(bad)]).toEqual([bad, 409]);
    // Whatever it calls itself doesn't matter now, and it hears its name.
    await l.go(l.marco);
    for (const own of ["host=naydra", "name=Mine"])
      expect((await l.box(token, "GET", `/api/dispatch/poll?v=${BOX_VERSION}&${own}`)).data).toMatchObject({ name: "The big one" });
    expect(await called()).toEqual(["The big one", "The big one"]);
    // Nobody else's machine has it.
    expect(l.as("anna").box).toBe("your machine");
    expect(await rename("")).toBe(200);
    expect(await called()).toEqual(["Mine", "Mine"]);

    // The same machine, linked again, keeps its name. Another one doesn't get it.
    await rename("The big one");
    await l.link(await l.code(l.marco), { name: "Mine", replace: true });
    expect(await called()).toEqual(["The big one", "The big one"]);
    await l.link(await l.code(l.marco), { name: "laptop", replace: true });
    expect(await called()).toEqual(["laptop", "laptop"]);

    // Also when Lines can't call it what it calls itself.
    const long = "x".repeat(41);
    await l.link(await l.code(l.marco), { name: long, replace: true });
    expect(await called()).toEqual([null, "your machine"]);
    await rename("Desk");
    await l.link(await l.code(l.marco), { name: long, replace: true });
    expect(await called()).toEqual(["Desk", "Desk"]);

    await rename("Old");
    expect(await l.disconnect(l.marco)).toBe(200);
    await l.link(await l.code(l.marco), { name: "laptop" });
    expect(await called()).toEqual(["laptop", "laptop"]);
  });

  test("is what leaving does, and coming back doesn't bring it back", async () => {
    const l = await ready();
    const { token } = await l.link(await l.code(l.marco));
    const waiting = await l.waits("marco", token);
    l.store.leave(l.as("marco").id, "left");
    expect((await waiting.answer).status).toBe(403);
    expect((await l.box(token)).status).toBe(401);
    l.store.arrive({ id: gh.ids.marco as number, login: "marco" }, false);
    expect((await l.box(token)).status).toBe(401);
    expect(l.as("marco").linked).toBeNull();
  });
});
