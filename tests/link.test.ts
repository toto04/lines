/** Linking a machine: the code, the token that it gets for it, and what happens to the machine before. */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Job } from "../src/server/app";
import { LinkCodes } from "../src/server/link-codes";
import type { Person } from "../src/server/person";
import type { Store } from "../src/server/store";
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
  return { ...l, store, marco, as, code, link, box, jobs, go };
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
    expect(await l.marco.world()).toMatchObject({ box: "naydra", dispatcher: { at: null, none: false } });
    expect((await l.marco.account()).machine).toMatchObject({ name: "naydra", at: null, since: expect.any(String) });
    expect((await l.marco.account()).tokens).toEqual([]);
    const run = await l.go(l.marco);
    expect(await l.jobs(got.token)).toMatchObject([{ type: "launch", run }]);
    expect((await l.marco.account()).machine?.at).toEqual(expect.any(String));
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
    const waiting = l.box(first);
    // The poll only waits once there is nothing to do.
    await Promise.resolve();
    const second = (await l.link(code, { name: "laptop", replace: true })).token;
    expect((await waiting).status).toBe(401);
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

  test("takes the place of one with the token in the settings, which gets it back", async () => {
    const l = await ready();
    expect((await l.account()).machine).toBeNull();
    // Its poll waits, because there is nothing to do yet.
    const idle = l.box(SETTINGS);
    await until(() => !!l.as("anna").linked);
    expect((await l.account()).machine).toEqual({ name: "naydra", at: expect.any(String), since: null });
    // The page can't take away what is in the settings.
    expect((await l.call("POST", "/api/box/disconnect")).status).toBe(404);

    const code = await l.code(l);
    expect(await l.link(code, { name: "laptop" })).toMatchObject({ status: 409, machine: "naydra" });
    const { token } = await l.link(code, { name: "laptop", replace: true });
    expect((await idle).status).toBe(401);
    const run = await l.go(l);
    expect((await l.box(SETTINGS)).status).toBe(403);
    expect((await l.box(SETTINGS, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
    expect(await l.jobs(token)).toMatchObject([{ type: "launch", run }]);
    expect((await l.world()).box).toBe("laptop");

    expect((await l.call("POST", "/api/box/disconnect")).status).toBe(200);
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
    await l.marco.call("POST", "/api/box/disconnect");
    expect([(await l.box(marcos)).status, (await l.box(annas)).status]).toEqual([401, 200]);
  });
});

describe("a machine that is disconnected", () => {
  test("gets nothing any more, and what its agents were on is free", async () => {
    const l = await ready();
    const { token } = await l.link(await l.code(l.marco));
    const [works, queued] = [await l.go(l.marco), await l.go(l.marco)];
    await l.box(token, "POST", "/api/dispatch/update", { run: works, state: "working", thread: "th" });
    expect((await l.marco.call("POST", "/api/box/disconnect")).status).toBe(200);
    expect((await l.box(token)).status).toBe(401);
    expect(await l.marco.world()).toMatchObject({ box: "your machine", dispatcher: { at: null, none: true } });
    expect((await l.marco.account()).machine).toBeNull();
    expect([works, queued].map((r) => l.as("marco").getRun(r).state)).toEqual(["cancelled", "cancelled"]);
    expect((await l.marco.call("POST", "/api/runs", { kind: "custom", on: null, brief: "x" })).status).toBe(409);
    // If it comes back, its agents hear that they should stop.
    const again = await l.link(await l.code(l.marco));
    expect(await l.jobs(again.token)).toMatchObject([{ type: "stop", thread: "th" }]);
  });

  test("is what leaving does, and coming back doesn't bring it back", async () => {
    const l = await ready();
    const { token } = await l.link(await l.code(l.marco));
    const waiting = l.box(token);
    await Promise.resolve();
    l.store.leave(l.as("marco").id, "left");
    expect((await waiting).status).toBeGreaterThanOrEqual(401);
    expect((await l.box(token)).status).toBe(401);
    l.store.arrive({ id: gh.ids.marco as number, login: "marco" }, false);
    expect((await l.box(token)).status).toBe(401);
    expect(l.as("marco").linked).toBeNull();
  });
});
