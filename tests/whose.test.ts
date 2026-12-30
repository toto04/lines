/**
 * Two people on one Lines. Every private field of one of them carries a mark, and then the other asks for everything there is.
 * A route, a tool or a table that this file doesn't know makes it fail: whoever adds one has to say here whose it is.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type Job, ROUTES } from "../src/server/app";
import type { Role } from "../src/server/auth";
import { createTables, OWNED } from "../src/server/docs";
import { follow, followTick } from "../src/server/follow";
import { sourceOf } from "../src/server/github";
import { GitHubApp } from "../src/server/github-app";
import type { Person } from "../src/server/person";
import { statusOf } from "../src/server/status";
import { Store } from "../src/server/store";
import { upgrade } from "../src/server/upgrade";
import type { Note, Question, Run, World } from "../src/shared/types";
import { dispatcher, issue, pull, SETTINGS, store } from "./helpers";

/** Is in everything that only the first person may read. */
const MARK = "zq";
type Send = { method?: string; body?: unknown; role?: Role };

/** Lines, as this person's browser, box and agents see it. */
function as(s: Store, my: Person) {
  let role: Role = "user";
  const nothing = async () => Promise.reject(new Error("There is no GitHub here"));
  const source = sourceOf({
    ...{ org: s.org.name, skipRepos: [] },
    access: { token: nothing, renew: () => false, given: nothing },
  });
  const app = createApp({
    store: s,
    auth: async () => ({ role, user: my.id }),
    poke: () => {},
    look: async () => {},
    dist: "/no",
    webhookSecret: "",
    pollMs: 1,
    // Without an App and a token it asks GitHub nothing.
    signOut: (_, user, everywhere) => {
      if (everywhere) s.sessions.endAll(user);
      return "gone=1";
    },
    status: () => statusOf({ store: s, source, github: new GitHubApp(s), token: false, secret: false }),
  });
  const ask = async (path: string, o: Send = {}) => {
    role = o.role ?? "user";
    const gone = new AbortController();
    const res = await app(
      new Request(`http://x${path}`, {
        method: o.method ?? (o.body ? "POST" : "GET"),
        headers: { "x-lines": "1", "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: o.body ? JSON.stringify(o.body) : undefined,
        signal: gone.signal,
      }),
    );
    const headers = JSON.stringify([...res.headers]);
    // The stream never ends, and all it ever says is in its first words.
    if (res.headers.get("content-type") === "text/event-stream") {
      const r = res.body?.getReader();
      const text = [await r?.read(), await r?.read()].map((x) => new TextDecoder().decode(x?.value)).join("");
      gone.abort();
      return { status: res.status, headers, text };
    }
    const bytes = await res.arrayBuffer();
    const zip = res.headers.get("content-encoding") === "gzip";
    return { status: res.status, headers, text: new TextDecoder().decode(zip ? Bun.gunzipSync(bytes) : bytes) };
  };
  const rpc = (method: string, params: unknown = {}) => ask("/mcp", { role: "agent", body: { jsonrpc: "2.0", id: 1, method, params } });
  const tool = async (name: string, args: unknown) => {
    const { result } = JSON.parse((await rpc("tools/call", { name, arguments: args })).text);
    return { text: result.content[0].text as string, error: !!result.isError };
  };
  return { ask, rpc, tool };
}

/** `Required`, so that a new field doesn't compile until it's here too. */
const run = (id: string, o: Partial<Run> = {}): Required<Run> => ({
  id,
  kind: "work",
  on: "web#1",
  title: `${MARK} title`,
  brief: `${MARK} brief`,
  state: "reported",
  notBefore: null,
  was: { brief: `${MARK} was`, follow: follow("author", { nudge: `${MARK} nudge` }) },
  thread: `${MARK}-thread`,
  link: `https://t3.example/${MARK}`,
  waiting: true,
  pr: "web#2",
  auto: "asked",
  follow: follow("author", { nudge: `${MARK} nudge`, failed: `${MARK} failed` }),
  summary: `${MARK} summary`,
  links: [{ label: `${MARK} label`, url: `https://example.org/${MARK}` }],
  error: `${MARK} error`,
  seen: false,
  settled: `${MARK} settled`,
  woken: `${MARK} woken`,
  ended: `${MARK} ended`,
  tried: null,
  tries: 0,
  posted: `${MARK} posted`,
  priorComments: [`${MARK} comment`],
  unsure: false,
  reviewRound: { head: `${MARK} head`, from: `${MARK} from` },
  pushed: { sha: `${MARK} sha`, from: `${MARK} from`, until: `${MARK} until` },
  reviewRequest: { head: `${MARK} head`, at: `${MARK} at` },
  kept: `${MARK} kept`,
  created: new Date().toISOString(),
  updated: new Date().toISOString(),
  ...o,
});
const question = (id: string, o: Partial<Question> = {}): Required<Question> => ({
  id,
  run: `${MARK}-asks`,
  on: "web#1",
  text: `${MARK} question`,
  options: [`${MARK} option`],
  answer: null,
  created: new Date().toISOString(),
  ...o,
});
const note = (id: string): Required<Note> => ({
  id,
  run: `${MARK}-done`,
  on: "web#1",
  kind: "finding",
  text: `${MARK} note`,
  created: new Date().toISOString(),
});

/** Marco has something of everything, and Anna has just got her account. */
function two() {
  const s = store(issue("web#1"), issue("web#3"), pull("web#2", { author: "me" }), pull("web#4", { author: "anna" }), pull("web#5"));
  s.setTeam(["me", "anna", "bruno"]);
  const marco = s.first;
  const anna = s.addUser("anna");
  dispatcher(s, "5", anna);
  const write = (table: string, d: { id: string; created: string }) =>
    s.db.query(`INSERT INTO ${table}(id,owner,created,json) VALUES(?,?,?,?)`).run(d.id, marco.id, d.created, JSON.stringify(d));
  for (const [id, o] of Object.entries({
    done: {},
    asks: { state: "question", on: "web#3", pr: null },
    works: { state: "working", kind: "custom", on: null, pr: null },
    queued: { state: "queued", kind: "custom", on: null, pr: null, thread: null, was: undefined },
    lost: { state: "working", kind: "custom", on: null, pr: null, thread: null, tried: new Date().toISOString() },
    unsure: { state: "failed", kind: "ask-review", on: "web#5", unsure: true, tried: new Date().toISOString(), brief: `${MARK}-bruno` },
  } as Record<string, Partial<Run>>))
    write("runs", run(`${MARK}-${id}`, o));
  write("questions", question(`${MARK}-open`));
  write("questions", question(`${MARK}-answered`, { run: `${MARK}-done`, answer: `${MARK} answer` }));
  write("notes", note(`${MARK}-note`));
  write("outbox", {
    id: `${MARK}-say`,
    created: new Date().toISOString(),
    ...{ run: `${MARK}-works`, thread: `${MARK}-thread`, type: "say", text: `${MARK} message` },
  });
  marco.note("web#1", `${MARK} my own words`);
  s.sessions.make(marco.id);
  s.db.run("INSERT INTO tokens(id,hash,owner,kind,name,created) VALUES(?,?,?,'widget',?,?)", [
    ...[`${MARK}-token`, `${MARK} hash`, marco.id, `${MARK} phone`, new Date().toISOString()],
  ]);
  s.db.run("INSERT INTO box_tokens(owner,hash,created) VALUES(?,?,?)", [marco.id, `${MARK} box hash`, new Date().toISOString()]);
  marco.heard("8", Date.now(), { name: `${MARK} host` });
  marco.rename(`${MARK} box`);
  marco.hasRepos(["web", `${MARK}-repo`]);
  marco.chooseReviews("asked");
  marco.chooseReviewer("bruno");
  s.db.run("UPDATE settings SET json=json_set(json, '$.marks', json(?)) WHERE owner=? AND name='reviews'", [
    ...[JSON.stringify({ "web#2": { asked: `${MARK} asked`, at: `${MARK} at`, over: true } }), marco.id],
  ]);
  marco.seen(Date.parse("2001-02-03T04:05:06Z"));
  marco.seen();
  // Everybody sees these. Which of Marco's runs they come from is his.
  const task = marco.addTask({
    ...{ title: "Ask the board", why: "", detail: "", assignee: null, asks: "Board", plan: "other", from: "web#1", gates: [] },
    ...{ message: null, origin: "agent", run: `${MARK}-done` },
  });
  marco.putOrders([["web#2", "web#4"]], "both change it", false, `${MARK}-done`);
  const order = marco.orders()[0]?.id as string;
  return { s, marco, anna, task: task.id, order, his: as(s, marco), hers: as(s, anna) };
}
/** All rows that belong to somebody. */
const rows = (s: Store, my: Person) =>
  [...OWNED, "mine", "boxes", "box_repos", "box_names", "box_tokens", "sessions", "settings", "tokens"]
    .map((t) => s.db.query(`SELECT * FROM ${t} WHERE owner=?`).all(my.id))
    .concat([s.db.query("SELECT * FROM users WHERE id=?").all(my.id)]);
/** The time that Marco was away counts as private too. */
const leaks = (text: string) => text.includes(MARK) || text.includes("2001-02-03");

describe("what one person has", () => {
  test("is there for them, so that the marks mean something", async () => {
    const { his } = two();
    const w = JSON.parse((await his.ask("/api/world")).text) as World;
    expect(w.runs.map((r) => r.id).sort()).toEqual(["asks", "done", "lost", "queued", "unsure", "works"].map((x) => `${MARK}-${x}`));
    expect([w.questions.length, w.notes.length, w.mine["web#1"], w.box]).toEqual([2, 1, `${MARK} my own words`, `${MARK} box`]);
    expect(w.dispatcher.repos).toEqual(["web", `${MARK}-repo`]);
    expect(w.awaySince).toBe("2001-02-03T04:05:06.000Z");
    expect([w.tasks[0]?.run, w.orders?.[0]?.runs]).toEqual([`${MARK}-done`, [`${MARK}-done`]]);
    expect(JSON.parse((await his.ask("/api/account")).text).tokens).toMatchObject([{ id: `${MARK}-token`, name: `${MARK} phone` }]);
    const { jobs } = JSON.parse((await his.ask("/api/dispatch/poll?v=5", { role: "agent" })).text) as { jobs: Job[] };
    expect(jobs.map((j) => j.type).sort()).toEqual(["ask-review", "find", "launch", "say"]);
    expect((await his.tool("lines_context", { key: "web#1" })).text).toContain(`${MARK} note`);
  });

  test("never reaches anybody else through a route, and can't be touched through one", async () => {
    const x = two();
    const before = rows(x.s, x.marco);
    let since: string | null = null;
    /** What Anna sends to each route. With an id of Marco's in it, and then with one that never was: the answers have to agree. */
    const ways: Record<keyof typeof ROUTES, (id: (what: string) => string) => [path: string, o?: Send][]> = {
      "GET /api/widget": () => (["user", "agent", "widget"] as const).map((role) => ["/api/widget", { role }]),
      // Each of its tools has a test of its own below.
      "POST /mcp": () =>
        (["agent", "mcp"] as const).map((role) => ["/mcp", { role, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } }]),
      "GET /api/dispatch/poll": () => ["1", "3", "5"].map((v) => [`/api/dispatch/poll?v=${v}`, { role: "agent" }]),
      "POST /api/dispatch/attempt": (id) =>
        ["say", "queued", "unsure"].map((i) => ["/api/dispatch/attempt", { role: "agent", body: { id: id(i) } }]),
      "POST /api/dispatch/sent": (id) =>
        [{}, { busy: true }, { error: "No" }, { unclear: "later" }, { unclear: "never" }].flatMap((how) =>
          ["say", "queued", "lost"].map((i): [string, Send] => ["/api/dispatch/sent", { role: "agent", body: { id: id(i), ...how } }]),
        ),
      "POST /api/dispatch/update": (id) =>
        [{ state: "working", thread: "th" }, { state: "reported", summary: "Done." }, { state: "failed", error: "No" }, {}].map((p) => [
          "/api/dispatch/update",
          { role: "agent", body: { run: id("works"), ...p } },
        ]),
      "POST /api/dispatch/repos": () => [["/api/dispatch/repos", { role: "agent", body: { repos: ["web", "docs"] } }]],
      "GET /api/world": () => [["/api/world"]],
      "GET /api/events": () => [["/api/events"]],
      // Both are for admins. The next test looks at what one of those gets.
      "GET /api/status": () => [],
      "POST /api/members/:id": () => [],
      "GET /api/account": () => [["/api/account"]],
      "POST /api/account/sign-out": () => [false, true].map((everywhere) => ["/api/account/sign-out", { body: { everywhere } }]),
      "POST /api/settings": () =>
        [...["asked", "team", "off"].map((reviews) => ({ reviews })), ...["bruno", null].map((reviewer) => ({ reviewer }))].map((body) => [
          "/api/settings",
          { body },
        ]),
      "POST /api/tokens": () => ["widget", "agent"].map((kind) => ["/api/tokens", { body: { kind, name: "My phone" } }]),
      "POST /api/tokens/:id/revoke": (id) => [[`/api/tokens/${id("token")}/revoke`, { method: "POST" }]],
      "POST /api/seen": () => [["/api/seen", { method: "POST" }]],
      "POST /api/sync": () => [["/api/sync", { method: "POST" }]],
      // The same issue and pull requests that Marco's agents are on.
      "POST /api/runs": () =>
        [
          { kind: "work", on: "web#1", brief: "Go" },
          { kind: "review", on: "web#2", brief: "Look" },
          { kind: "look-after", on: "web#4" },
          { kind: "rabbit-trigger", on: "web#5" },
          { kind: "custom", on: null, brief: "Hello" },
        ].map((body) => ["/api/runs", { body }]),
      "POST /api/runs/:id/cancel": (id) => [[`/api/runs/${id("works")}/cancel`, { method: "POST" }]],
      "POST /api/runs/:id/seen": (id) => [[`/api/runs/${id("done")}/seen`, { method: "POST" }]],
      "POST /api/runs/:id/more": (id) => [[`/api/runs/${id("done")}/more`, { method: "POST", body: { url: "https://github.com/t0" } }]],
      "POST /api/runs/:id/keep": (id) => [[`/api/runs/${id("done")}/keep`, { method: "POST" }]],
      "POST /api/runs/:id/watch": (id) => [true, false].map((on) => [`/api/runs/${id("done")}/watch`, { body: { on } }]),
      "POST /api/tasks": () => [["/api/tasks", { body: { title: "Mine too", from: "web#1" } }]],
      "POST /api/tasks/:id/take": () => [[`/api/tasks/${x.task}/take`, { method: "POST" }]],
      "POST /api/tasks/:id": () => [[`/api/tasks/${x.task}`, { body: { state: "asked" } }]],
      "POST /api/tasks/:id/free": () => [[`/api/tasks/${x.task}/free`, { body: { from: "anna", claim: x.anna.getTask(x.task).claim } }]],
      "POST /api/orders/:id": () => [true, false].map((ignored) => [`/api/orders/${x.order}`, { body: { ignored } }]),
      "POST /api/questions/:id/answer": (id) =>
        ["open", "answered"].map((i) => [`/api/questions/${id(i)}/answer`, { body: { text: "Yes" } }]),
      "PUT /api/mine": () => [["/api/mine", { method: "PUT", body: { key: "web#1", text: "My words" } }]],
      "POST /api/box/code": () => [["/api/box/code", { method: "POST" }]],
      "POST /api/box/name": () => [["/api/box/name", { body: { name: "Mine" } }]],
      // The last one, because without a machine she can't send agents.
      "POST /api/box/disconnect": () => {
        // Only once: this is called twice, and linking again in a new millisecond makes what the first call returned out of date.
        if (!since) x.s.tokens.link(x.anna.id);
        since ||= x.s.tokens.linked(x.anna.id);
        return [["/api/box/disconnect", { body: { since } }]];
      },
    };
    expect(Object.keys(ways).sort()).toEqual(Object.keys(ROUTES).sort());
    for (const [route, how] of Object.entries(ways)) {
      const real = how((i) => `${MARK}-${i}`);
      const none = how((i) => `none-${i}`);
      for (const [n, [path, o]] of real.entries()) {
        const got = await x.hers.ask(path, o);
        const [otherPath, other] = none[n] as [string, Send?];
        const names = route.includes("dispatch/") || /\/(runs|questions|tokens)\/:id/.test(route);
        if (names && !route.startsWith("GET")) {
          const same = await x.hers.ask(otherPath, other);
          expect([route, got.status, got.text.replaceAll(`${MARK}-`, "none-")]).toEqual([route, same.status, same.text]);
        }
        // A new token is random, so it can have the mark in it by chance.
        else expect([route, leaks(got.text.replace(/"token":"[\w-]{43}"/, "") + got.headers)]).toEqual([route, false]);
        // A route that isn't there has nothing to leak, and proves nothing.
        if (!names) expect([route, got.status < 400]).toEqual([route, true]);
      }
    }
    expect(rows(x.s, x.marco)).toEqual(before);
    // What she did is hers alone.
    expect(x.anna.world().mine).toEqual({ "web#1": "My words" });
    expect(x.marco.world().runs.some((r) => r.title === "Hello")).toBe(false);
  });

  test("stays theirs for an admin too, who only gets to know who has an account", async () => {
    const x = two();
    const bruno = x.s.addUser("bruno");
    const before = rows(x.s, x.marco);
    for (const [path, o] of [
      ["/api/status"],
      [`/api/members/${bruno.id}`, { body: { out: true } }],
      [`/api/members/${x.marco.id}`, { body: { admin: false } }],
      [`/api/members/${x.anna.id}`, { body: { admin: true } }],
    ] as [string, Send?][])
      expect([path, (await x.hers.ask(path, o)).status]).toEqual([path, 403]);
    expect(rows(x.s, x.marco)).toEqual(before);
    expect(JSON.parse((await x.hers.ask("/api/account")).text)).toEqual({
      ...{ signOut: true, tokens: [], members: null },
      machine: { name: null, at: expect.any(String), since: null },
      reviews: "off",
      reviewer: null,
    });

    x.s.change(x.marco, x.anna.id, { admin: true });
    for (const path of ["/api/status", "/api/account", "/api/world"]) {
      const got = await x.hers.ask(path);
      expect([path, got.status, leaks(got.text)]).toEqual([path, 200, false]);
    }
    const { members } = JSON.parse((await x.hers.ask("/api/account")).text) as { members: object[] };
    expect(members).toHaveLength(3);
    for (const m of members) expect(Object.keys(m).sort()).toEqual(["admin", "created", "id", "login", "out"]);
    expect(rows(x.s, x.marco)).toEqual(before);
  });

  test("never reaches anybody else's agent, and can't be touched by one", async () => {
    const x = two();
    const before = rows(x.s, x.marco);
    const run = `${MARK}-works`;
    const summary = "Done with all of it.";
    const text = "A fact worth keeping";
    const ways: Record<string, { with?: object[]; without?: object[] }> = {
      lines_context: { without: [{}, ...["web#1", "web#2", "web#3", "web#4", "web#5"].map((key) => ({ key }))] },
      lines_todo: {
        with: [{ run, title: "Do it", why: "" }],
        without: [{ title: "Do that", why: "", on: "web#1" }],
      },
      lines_update_todo: { without: [{ id: x.task, why: "Because" }] },
      lines_merge_order: {
        with: [{ run, order: ["web#4", "web#5"], why: "of this" }],
        without: [
          { order: ["web#2", "web#4"], why: "of that" },
          { order: ["web#4", "web#2"], why: "of that" },
        ],
      },
      lines_plan: { without: [{ plan: "web#1" }] },
      lines_note: { with: [{ run, kind: "finding", text }], without: [{ on: "web#1", kind: "finding", text }] },
      lines_ask: { with: [{ run, question: "Which one?" }] },
      lines_answer: { with: [{ id: `${MARK}-open` }, { id: `${MARK}-answered` }] },
      lines_report: { with: [{ run, summary }], without: [{ on: "web#1", summary, pr: "web#2" }] },
    };
    const tools = JSON.parse((await x.hers.rpc("tools/list")).text).result.tools as { name: string }[];
    expect(Object.keys(ways).sort()).toEqual(tools.map((t) => t.name).sort());
    for (const [name, how] of Object.entries(ways)) {
      for (const args of how.with ?? []) {
        const got = await x.hers.tool(name, args);
        const same = await x.hers.tool(name, JSON.parse(JSON.stringify(args).replaceAll(`${MARK}-`, "none-")));
        expect([name, got.error, got.text.replaceAll(`${MARK}-`, "none-")]).toEqual([name, true, same.text]);
        expect(same.text).toContain("There is no");
      }
      for (const args of how.without ?? []) expect([name, leaks((await x.hers.tool(name, args)).text)]).toEqual([name, false]);
    }
    expect(rows(x.s, x.marco)).toEqual(before);
    expect(leaks(JSON.stringify(x.anna.world()))).toBe(false);
  });

  test("says in every table whose it is, unless everybody shares it", () => {
    const { s } = two();
    const tables = (s.db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name);
    const owned = tables.filter((t) => s.db.query("SELECT 1 FROM pragma_table_info(?) WHERE name='owner'").get(t));
    // A table that loses its owner, or gets one, is a decision.
    expect(owned.sort()).toEqual([
      "box_names",
      "box_repos",
      "box_tokens",
      "boxes",
      "mine",
      "notes",
      "outbox",
      "questions",
      "runs",
      "sessions",
      "settings",
      "tokens",
    ]);
    // `users` has everybody, and a person only reads their own row. `kv` has the settings and the App's keys.
    expect(tables.filter((t) => !owned.includes(t)).sort()).toEqual(["gh", "kv", "orders", "plans", "tasks", "users"]);
  });
});

describe("side by side", () => {
  const world = async (x: { ask: ReturnType<typeof as>["ask"] }) => JSON.parse((await x.ask("/api/world")).text) as World;

  test("each sees the same work from where they are", async () => {
    const { his, hers } = two();
    const [a, b] = [await world(his), await world(hers)];
    expect([a.me, b.me, b.box]).toEqual(["me", "anna", "your machine"]);
    expect(b.items).toEqual(a.items);
    expect(b.tasks.map((t) => t.title)).toEqual(["Ask the board"]);
    expect([b.runs, b.questions, b.notes, b.mine]).toEqual([[], [], [], {}]);
    expect(b.orders).toMatchObject([{ first: "web#2", next: "web#4", runs: [] }]);
  });

  test("a page never keeps the world of whoever was signed in before", async () => {
    const { s, marco, anna } = two();
    expect(marco.tag).not.toBe(anna.tag);
    let who = marco;
    const app = createApp({
      store: s,
      auth: async () => ({ role: "user" as const, user: who.id }),
      ...{ poke: () => {}, look: async () => {}, dist: "/no", webhookSecret: "" },
    });
    const read = (tag = "") => app(new Request("http://x/api/world", { headers: { "if-none-match": tag } }));
    const tag = (await read()).headers.get("etag") ?? "";
    expect((await read(tag)).status).toBe(304);
    who = anna;
    expect((await read(tag)).status).toBe(200);
  });

  test("what only one of them sees is news for them alone, what everybody sees is news for both", () => {
    const { marco, anna, task } = two();
    const told = { marco: 0, anna: 0 };
    marco.onNews(() => told.marco++);
    anna.onNews(() => told.anna++);
    const { tag } = anna;
    marco.note("web#1", "Again");
    marco.updateRun(`${MARK}-done`, { seen: true });
    expect([told, anna.tag]).toEqual([{ marco: 2, anna: 0 }, tag]);
    anna.takeTask(task);
    expect(told).toEqual({ marco: 3, anna: 1 });
    expect(anna.tag).not.toBe(tag);
  });

  test("others get to know which item an agent is on, whose it is and since when, and no more", async () => {
    const { marco, anna, hers } = two();
    const told = { marco: 0, anna: 0 };
    marco.onNews(() => told.marco++);
    anna.onNews(() => told.anna++);
    // The one that waits for an answer. What isn't about an item, a request for a review and a run that is over aren't here.
    const asks = marco.getRun(`${MARK}-asks`);
    expect((await world(hers)).busy).toEqual([{ on: "web#3", who: "me", since: asks.created }]);
    expect((await world({ ask: hers.ask })).runs).toEqual([]);
    const more = marco.addRun({ kind: "review", on: "web#5", pr: "web#5", title: `${MARK} t`, brief: `${MARK} b` });
    expect(told).toEqual({ marco: 1, anna: 1 });
    // How it goes with it is for Marco alone, and so is a second one on the same item.
    marco.updateRun(more.id, { state: "working", thread: `${MARK}-th` });
    marco.updateRun(more.id, { state: "question" });
    marco.addRun({ kind: "custom", on: "web#5", title: `${MARK} t`, brief: `${MARK} b` });
    expect(told).toEqual({ marco: 4, anna: 1 });
    const w = await world(hers);
    expect(w.busy).toHaveLength(2);
    for (const b of w.busy ?? []) expect(Object.keys(b).sort()).toEqual(["on", "since", "who"]);
    expect(w.busy).toContainEqual({ on: "web#5", who: "me", since: more.created });
    expect(leaks(JSON.stringify(w))).toBe(false);
    // An agent that has opened a pull request is on that, too, and the oldest one says since when.
    const old = new Date(Date.now() - 36e5).toISOString();
    marco.addRun({ kind: "work", on: "web#1", pr: "web#2", title: "x", brief: "x", created: old });
    marco.addRun({ kind: "review", on: "web#2", pr: "web#2", title: "x", brief: "x" });
    // Nobody hears of one that is on something Lines doesn't show, not even that there is news.
    const so = [told.anna, anna.tag];
    const secret = marco.addRun({ kind: "work", on: "secret#1", title: "x", brief: "x" });
    expect([told.anna, anna.tag]).toEqual(so as never);
    marco.updateRun(secret.id, { state: "cancelled" });
    // Nor of another one on an item that already has one, whichever came last.
    for (const on of ["web#1", "web#3", "web#5"]) marco.addRun({ kind: "custom", on, title: "x", brief: "x" });
    expect([told.anna, anna.tag]).toEqual(so as never);
    const by = Object.fromEntries((await world(hers)).busy?.map((b) => [b.on, b.since]) ?? []);
    expect(by).toMatchObject({ "web#1": old, "web#2": old });
    expect(Object.keys(by).sort()).toEqual(["web#1", "web#2", "web#3", "web#5"]);
    // Marco's own page has his runs, and doesn't call them somebody else's.
    expect(marco.world().busy).toEqual([]);
    const before = told.anna;
    for (const r of marco.activeRuns()) if (r.on === "web#3") marco.updateRun(r.id, { state: "cancelled" });
    // The oldest one goes, then the last one.
    expect(told.anna).toBeGreaterThan(before);
    expect(anna.world().busy?.map((b) => b.on)).not.toContain("web#3");
  });

  test("one's agents don't take the other's run back when they take back an order", () => {
    const { marco, anna, order } = two();
    anna.putOrders([["web#2", "web#4"]], "it breaks", true, null);
    anna.ignoreOrder(order, true);
    expect(marco.orders()[0]).toMatchObject({ ignored: "anna", must: true, runs: [`${MARK}-done`] });
    anna.dropOrders([order]);
    expect([marco.orders(), anna.orders()]).toEqual([[], []]);
    // It's still ignored if somebody says it again, but no longer a must: that was taken back.
    marco.putOrders([["web#2", "web#4"]], "both change it", false, null);
    expect(anna.orders()).toMatchObject([{ ignored: "anna", must: false }]);
  });

  test("one can't tell from an order that somebody else's agent is behind it", async () => {
    // The same for Anna each time. Only what she can't see is different.
    const seen = [];
    for (const theirs of [null, `${MARK}-done`]) {
      const { s, marco, anna, hers } = two();
      s.db.run("DELETE FROM orders");
      const { id } = anna.addRun({ kind: "custom", on: null, title: "x", brief: "x", state: "working", thread: "th" });
      marco.putOrders([["web#2", "web#4"]], "it has the table", true, theirs);
      const said = [];
      for (const args of [{ run: id }, {}, { rule: "none" }, { run: id, rule: "must" }, { run: id }])
        said.push((await hers.tool("lines_merge_order", { order: ["web#2", "web#4"], why: "it is smaller", ...args })).text);
      const [o] = anna.orders();
      expect(said[0]).toContain("web#2 before web#4, because it has the table");
      expect(o).toMatchObject({ must: true, why: "it is smaller", runs: [id] });
      seen.push([said, o?.must, o?.why].flat());
    }
    expect(seen[1]).toEqual(seen[0] as never);
  });

  test("an account alone doesn't make GitHub trust somebody", () => {
    const says = (from: string) => pull("web#1", { author: "me", comments: [{ from }], updated: new Date().toISOString() });
    const s = store();
    s.setTeam(["bruno"]);
    s.addUser("mallory");
    const wakes = (from: string) => {
      s.saveRaw([says(from), pull("web#2", { author: from, fork: true })]);
      const p = s.first.model().pull("web#1");
      return [p?.talk.map((t) => t.last), s.first.model().pull("web#2")?.outside];
    };
    expect(wakes("bruno")).toEqual([["bruno"], false]);
    expect(wakes("mallory")).toEqual([[], true]);
    const sync = { at: new Date().toISOString() };
    s.saveRaw([], [], { ...sync, full: { shape: "1", listed: 2, repos: {}, team: ["bruno"], given: "" } });
    expect(s.team).toEqual(["bruno", "me"]);
    // Only GitHub's list does.
    s.saveRaw([], [], { ...sync, full: { shape: "1", listed: 2, repos: {}, team: ["bruno", "mallory"], given: "" } });
    expect(wakes("mallory")).toEqual([["mallory"], false]);
  });

  test("each box gets its owner's jobs, and only the limits of its owner count", async () => {
    const s = store(...Array.from({ length: 4 }, (_, i) => pull(`web#${i + 1}`, { author: "bruno" })));
    const [marco, anna] = [s.first, s.addUser("anna")];
    for (const my of [marco, anna]) dispatcher(s, "5", my);
    // Three agents may be awake at once: Marco's are, and Anna's still wakes.
    const watching = (my: Person, on: string) =>
      my.addRun({
        kind: "review",
        on,
        pr: on,
        title: on,
        brief: "Look",
        state: "watching",
        thread: `th-${my.login}-${on}`,
        follow: follow("reviewer"),
      });
    for (const n of [1, 2, 3, 4]) watching(marco, `web#${n}`);
    watching(anna, "web#4");
    const poll = async (my: Person) => JSON.parse((await as(s, my).ask("/api/dispatch/poll?v=5", { role: "agent" })).text).jobs as Job[];
    expect((await poll(marco)).map((j) => [j.type, j.thread?.slice(0, 6)])).toEqual(Array(3).fill(["wake", "th-me-"]));
    const [job, ...more] = await poll(anna);
    expect([job?.type, job?.thread, more]).toEqual(["wake", "th-anna-web#4", []]);
    // Marco's box is off. Anna's agent goes on, and her pull requests are looked up under her name.
    expect((await as(s, anna).ask("/api/dispatch/attempt", { role: "agent", body: { id: job?.id } })).text).toBe('{"go":true}');
    await as(s, anna).ask("/api/dispatch/sent", { role: "agent", body: { id: job?.id } });
    expect([anna.outbox(), marco.outbox().length]).toEqual([[], 3]);
    const work = anna.addRun({ kind: "work", on: null, title: "x", brief: "x", state: "reported", thread: "th" });
    s.saveRaw([pull("web#8", { author: "me", branch: `lines/${work.id}` }), pull("web#9", { author: "anna", branch: `lines/${work.id}` })]);
    followTick(marco);
    followTick(anna);
    expect(anna.getRun(work.id).pr).toBe("web#9");
  });
});

describe("a database from when there was only one person", () => {
  const dir = mkdtempSync(join(tmpdir(), "lines-whose-"));
  const log = spyOn(console, "log").mockImplementation(() => {});
  afterAll(() => {
    log.mockRestore();
    rmSync(dir, { recursive: true });
  });
  const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n).toISOString();
  /** As version 1 left it. */
  function old(name: string, kv: Record<string, string> = { me: "me" }) {
    const path = join(dir, name);
    const db = new Database(path, { create: true });
    db.run("CREATE TABLE gh(key TEXT PRIMARY KEY, json TEXT NOT NULL)");
    db.run("CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    db.run("CREATE TABLE mine(key TEXT PRIMARY KEY, text TEXT NOT NULL)");
    for (const t of ["tasks", "runs", "questions", "notes", "outbox", "plans", "orders"])
      db.run(`CREATE TABLE ${t}(id TEXT PRIMARY KEY, created TEXT NOT NULL, json TEXT NOT NULL)`);
    db.run("CREATE INDEX runs_active ON runs(created) WHERE json_extract(json,'$.state') = 'working'");
    db.run("CREATE INDEX notes_created ON notes(created)");
    db.run("PRAGMA user_version=1");
    for (const [k, v] of Object.entries({ org: "Acme", ...kv })) db.query("INSERT INTO kv VALUES(?,?)").run(k, v);
    const write = (table: string, ...docs: { id: string; created: string }[]) => {
      for (const d of docs) db.query(`INSERT INTO ${table} VALUES(?,?,?)`).run(d.id, d.created, JSON.stringify(d));
    };
    return { path, db, write };
  }

  test("is all theirs, and nothing is missing", () => {
    const { path, db, write } = old("all.sqlite", {
      ...{ me: "me", box: "Big Box", dispatcherV: "5", dispatcherAt: at(1), lastSeen: at(2), awaySince: at(3), fullAt: at(4) },
    });
    // Two from the same millisecond: the one that came later is the newer one.
    const runs = ["b", "a", "c"].map((id) => run(id, { created: at(0) }));
    write("runs", ...runs);
    write("questions", question("q"));
    write("notes", note("n"));
    write("outbox", { ...{ id: "o", created: at(0) }, ...{ run: "a", thread: "th", type: "say", text: "Hi" } });
    db.query("INSERT INTO mine VALUES('web#1','My words')").run();
    db.close();
    // The second start finds everything as the first one left it.
    for (let i = 0; i < 2; i++) {
      const s = new Store(path);
      const my = s.first;
      expect([my.login, my.admin, s.everybody().length]).toEqual(["me", true, 1]);
      expect(my.runs()).toEqual([...runs].reverse());
      const w = my.world();
      expect([w.box, w.dispatcher.at, w.dispatcher.reviewEvidence, w.awaySince]).toEqual(["Big Box", at(1), true, at(3)]);
      expect([w.questions, w.notes, w.mine]).toEqual([
        [question("q", { created: w.questions[0]?.created })],
        [note("n")].map((n) => ({ ...n, created: w.notes[0]?.created as string })),
        { "web#1": "My words" },
      ]);
      expect(my.outbox()).toMatchObject([{ id: "o", text: "Hi" }]);
      expect(s.db.query("SELECT lastSeen FROM users").get()).toEqual({ lastSeen: at(2) });
      // The settings stay, and nothing of the person is left among them.
      expect(["org", "me", "fullAt", "box", "dispatcherV", "dispatcherAt", "lastSeen", "awaySince"].map(s.get)).toEqual([
        "Acme",
        "me",
        at(4),
        ...Array(5).fill(null),
      ]);
      expect(s.db.query("SELECT sql FROM sqlite_master WHERE name='runs_active'").get()).toMatchObject({
        sql: expect.stringContaining("runs(owner, created)"),
      });
      s.db.close();
    }
    const copy = new Database(`${path}.v1`);
    expect(copy.query("SELECT count(*) AS n FROM runs").get()).toEqual({ n: 3 });
    copy.close();
  });
  test("needs to know who that was, or it stays as it is", () => {
    const { path, db, write } = old("whose.sqlite", {});
    write("runs", run("a"));
    db.close();
    expect(() => new Store(path)).toThrow("LINES_ME is not set");
    const s = new Store(path, { me: "marco" });
    expect([s.first.login, s.first.getRun("a").id]).toEqual(["marco", "a"]);
    s.db.close();
  });
  test("that another process upgrades at the same moment is upgraded once, and copied once", () => {
    const { path, db, write } = old("twice.sqlite");
    write("runs", run("a"));
    db.close();
    const slow = new Database(path, { strict: true });
    const query = slow.query.bind(slow);
    // `bun run code` comes in after this one has looked at the file and copied it.
    const between = spyOn(slow, "query").mockImplementation(((sql: string) => {
      const q = query(sql);
      if (!sql.startsWith("VACUUM")) return q;
      return {
        run: (to: string) => {
          q.run(to);
          new Store(path).db.close();
        },
      };
    }) as typeof slow.query);
    const settle = () => query("SELECT login FROM users").all();
    expect(upgrade(slow, path, { org: "", me: "" }, { tables: () => createTables(slow), settle })).toEqual([{ login: "me" }]);
    between.mockRestore();
    slow.close();
    const saved = readdirSync(dir).filter((f) => f.startsWith("twice.sqlite.v"));
    expect(saved).toEqual(["twice.sqlite.v1"]);
    const copy = new Database(join(dir, "twice.sqlite.v1"));
    expect(copy.query("PRAGMA user_version").get()).toEqual({ user_version: 1 });
    copy.close();
    const s = new Store(path);
    expect(s.first.runs().map((r) => r.id)).toEqual(["a"]);
    s.db.close();
  });
  test("that is only half set up goes on with that", () => {
    const { path, db } = old("setup.sqlite", {});
    db.close();
    const s = new Store(path, { me: "marco" });
    expect([s.first.login, s.first.admin]).toEqual(["marco", true]);
    s.db.close();
  });
  test("keeps its to-dos as the first person's, with whoever has to answer", () => {
    const { path, db, write } = old("todos.sqlite", { me: "Marco" });
    const todo = (id: string, o: object) => ({
      ...{ id, created: at(0), updated: at(1), title: id, why: "", detail: "", plan: "other", from: null, gates: ["web#1"] },
      ...{ message: null, state: "todo", origin: "agent", run: null, kind: "hand", who: "You", ...o },
    });
    write(
      "tasks",
      todo("hand", {}),
      todo("done", { state: "done", origin: "you" }),
      todo("asked", { state: "asked", kind: "decide", who: "Direttivo", after: ["web#2"], run: "r" }),
      todo("self", { state: "asked", who: "marco" }),
      // Lines never wrote one like this, but it mustn't keep the server from starting.
      todo("odd", { who: 7 }),
    );
    db.close();
    for (let i = 0; i < 2; i++) {
      const s = new Store(path);
      const said = { by: "Marco", assignee: "Marco", gates: ["web#1"], updated: at(1) };
      expect(Object.fromEntries(s.first.world().tasks.map((t) => [t.id, t]))).toMatchObject({
        hand: { ...said, asks: null, state: "todo", origin: "agent" },
        done: { ...said, asks: null, state: "done", origin: "person" },
        asked: { ...said, asks: "Direttivo", state: "asked", after: ["web#2"] },
        self: { ...said, asks: null, state: "todo" },
        odd: { ...said, asks: "7" },
      });
      const { n } = s.db.query("SELECT count(*) AS n FROM tasks WHERE json LIKE '%\"who\"%' OR json LIKE '%\"kind\"%'").get() as {
        n: number;
      };
      expect(n).toBe(0);
      s.db.close();
    }
  });
  test("goes on from version 2 with the to-dos of whoever the settings name", () => {
    const path = join(dir, "two.sqlite");
    let s = new Store(path, SETTINGS);
    s.addUser("anna");
    const doc = { id: "t", created: at(0), title: "t", gates: [], who: "Board", kind: "decide", state: "todo", origin: "agent" };
    s.db.query("INSERT INTO tasks VALUES(?,?,?)").run(doc.id, doc.created, JSON.stringify(doc));
    s.db.run("PRAGMA user_version=2");
    s.db.close();
    s = new Store(path, { me: "Anna" });
    // The name they have now, in all of it.
    expect(s.first.getTask("t")).toMatchObject({ assignee: "Anna", by: "Anna", asks: "Board" });
    expect(readdirSync(dir)).toContain("two.sqlite.v2");
    s.db.close();
  });
  test("goes on from version 3 with orders that say who ignores them", () => {
    const path = join(dir, "three.sqlite");
    let s = new Store(path, SETTINGS);
    s.addUser("anna");
    const order = (id: string, o: object) => {
      const doc = {
        ...{ id, created: at(0), updated: at(1), first: "web#1", next: `web#${id}`, why: "why", must: true, runs: ["r"] },
        ...o,
      };
      s.db.query("INSERT INTO orders VALUES(?,?,?)").run(id, doc.created, JSON.stringify(doc));
      return doc;
    };
    const [yes, no, never] = [order("2", { ignored: true }), order("3", { ignored: false }), order("4", {})];
    s.db.run("PRAGMA user_version=3");
    s.db.close();
    // A second start finds it done.
    for (let i = 0; i < 2; i++) {
      s = new Store(path, SETTINGS);
      const saved = (s.db.query("SELECT json FROM orders ORDER BY id").all() as { json: string }[]).map((r) => JSON.parse(r.json));
      const { ignored: _, ...followed } = no as typeof no & { ignored: boolean };
      expect(saved).toEqual([{ ...yes, ignored: "me" }, followed, never]);
      expect(s.db.query("PRAGMA user_version").get()).toEqual({ user_version: 5 });
      s.db.close();
    }
    expect(readdirSync(dir)).toContain("three.sqlite.v3");
  });
  test("an order was ignored by whoever Lines was about until then, whatever the settings say now", () => {
    const path = join(dir, "ignored.sqlite");
    let s = new Store(path, SETTINGS);
    s.addUser("anna");
    const o = { id: "o", created: at(0), updated: at(0), first: "web#1", next: "web#2", why: "x", must: false, runs: [], ignored: true };
    s.db.query("INSERT INTO orders VALUES('o',?,?)").run(at(0), JSON.stringify(o));
    s.db.run("PRAGMA user_version=3");
    s.db.close();
    s = new Store(path, { me: "anna" });
    expect([s.first.login, s.first.orders()[0]?.ignored]).toEqual(["anna", "me"]);
    s.db.close();
  });
  test("another login in the settings is the same person, unless somebody else has that one", () => {
    const path = join(dir, "login.sqlite");
    let s = new Store(path, SETTINGS);
    const { id } = s.first;
    s.first.note("web#1", "Mine");
    const anna = s.addUser("anna").id;
    const todo = (title: string) => ({
      ...{ title, why: "", detail: "", assignee: "me", asks: null, plan: "other", from: null, gates: [], message: null },
      ...{ origin: "agent" as const, run: null },
    });
    const own = s.first.addTask(todo("Own")).id;
    const hers = s.as(anna).addTask(todo("Hers")).id;
    s.first.updateTask(hers, { why: "Because" });
    const [order] = s.first.putOrders([["web#2", "web#4"]], "both change it", false, null);
    s.first.ignoreOrder((order ?? s.first.orders()[0])?.id as string, true);
    s.db.close();
    s = new Store(path, { me: "renamed" });
    expect([s.first.id, s.first.login, s.first.world().mine]).toEqual([id, "renamed", { "web#1": "Mine" }]);
    // Their to-dos come along.
    expect(s.first.getTask(own)).toMatchObject({ assignee: "renamed", by: "renamed" });
    expect(s.first.getTask(hers)).toMatchObject({ assignee: "renamed", by: "anna", also: ["renamed"] });
    expect(s.first.orders()).toMatchObject([{ ignored: "renamed" }]);
    s.db.close();
    s = new Store(path, { me: "Anna" });
    expect([s.first.id, s.as(id).login, s.first.world().mine]).toEqual([anna, "renamed", {}]);
    expect(() => s.as("nobody")).toThrow("There is no such account");
    s.db.close();
  });
});
