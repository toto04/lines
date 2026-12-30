import { beforeEach, describe, expect, test } from "bun:test";
import { createApp, type Job } from "../src/server/app";
import { followTick, MAX_ROUNDS } from "../src/server/follow";
import type { RawIssue, RawPull } from "../src/server/raw";
import type { Store } from "../src/server/store";
import type { Run } from "../src/shared/types";
import { dispatcher, issue, pull, signedIn, store } from "./helpers";

const T0 = Date.now();
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const review = (login: string, state: string, o: { at?: string; commit?: string; body?: string } = {}) => ({
  author: { login },
  state,
  submittedAt: o.at ?? at(0),
  url: "https://github.com/review",
  body: o.body,
  commit: { oid: o.commit ?? "aaaaaaaaaa" },
});

let s: Store;
let post: (path: string, body?: unknown) => Promise<{ status: number; body: Run }>;
let poll: (v?: number) => Promise<Job[]>;
function start(...raw: (RawIssue | RawPull)[]) {
  s = store(...raw);
  s.setTeam(["me", "anna", "bruno"]);
  dispatcher(s, "2");
  const app = createApp({
    store: s,
    auth: signedIn(s, (r) => (r.url.includes("dispatch") ? "agent" : "user")),
    poke: () => {},
    look: async () => {},
    dist: "/no",
    webhookSecret: "",
    pollMs: 5,
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app(
      new Request(`http://x${path}`, { method, headers: { "x-lines": "1" }, body: body ? JSON.stringify(body) : undefined }),
    );
    return { status: res.status, body: (await res.json()) as never };
  };
  post = (path, body = {}) => call("POST", path, body);
  poll = async (v = 2) => ((await call("GET", `/api/dispatch/poll?v=${v}`)).body as { jobs: Job[] }).jobs;
}
/** The dispatcher delivered the message, and the agent ended its round. */
async function round(run: string, p: { finished?: boolean } = {}) {
  for (const o of s.first.outbox()) s.first.sent(o.id);
  s.first.updateRun(run, { thread: "th1" });
  return s.first.report(run, { summary: "Done for now.", ...p });
}
const wakes = () => s.first.outbox().filter((o) => o.type === "wake");
beforeEach(() => start());

describe("an agent that wrote a pull request", () => {
  async function handed() {
    start(issue("web#1"));
    const run = (await post("/api/runs", { kind: "work", on: "web#1" })).body;
    const [job] = await poll();
    expect(job?.text).toContain("not a draft");
    expect(job?.text).toContain("Lines watches the pull request you open");
    s.first.updateRun(run.id, { state: "working" });
    await round(run.id);
    return run.id;
  }
  const mine = (run: string, o: Parameters<typeof pull>[1] = {}) => pull("web#2", { author: "me", branch: `lines/${run}`, ...o });

  test("is found by its branch, and only if the user opened it", async () => {
    const run = await handed();
    expect(s.first.getRun(run).state).toBe("watching");
    s.saveRaw([pull("web#3", { author: "mallory", branch: `lines/${run}`, fork: true })]);
    followTick(s.first);
    expect(s.first.getRun(run).pr).toBeNull();
    s.saveRaw([mine(run)]);
    followTick(s.first);
    expect(s.first.getRun(run)).toMatchObject({ pr: "web#2", state: "watching" });
    expect(
      s.first
        .model()
        .runsOn("web#2")
        .map((r) => r.id),
    ).toEqual([run]);
    expect(wakes()).toEqual([]);
  });
  test("wakes for the team and CodeRabbit, never for strangers", async () => {
    const run = await handed();
    s.saveRaw([mine(run, { threads: [{ from: "mallory" }], comments: [{ from: "mallory" }], updated: at(0) })]);
    followTick(s.first, T0 + 10 * 60_000);
    expect(wakes()).toEqual([]);
    s.saveRaw([
      mine(run, { threads: [{ from: "mallory" }, { from: "anna", at: at(1) }, { from: "coderabbitai", at: at(1) }], updated: at(1) }),
    ]);
    // Still being written.
    followTick(s.first, T0 + 2 * 60_000);
    expect(wakes()).toEqual([]);
    followTick(s.first, T0 + 4 * 60_000);
    const [w] = wakes();
    expect(w?.text).toContain("anna opened a thread: https://github.com/t1");
    expect(w?.text).toContain("CodeRabbit opened a thread: https://github.com/t2");
    expect(w?.text).not.toContain("mallory");
    // What people wrote stays on GitHub.
    expect(w?.text).not.toContain("Hm.");
    expect(s.first.getRun(run)).toMatchObject({ state: "working", follow: { rounds: 1 } });
  });
  test("isn't woken twice for the same thing, but is for the next answer", async () => {
    const run = await handed();
    s.saveRaw([mine(run, { threads: [{ from: "anna", at: at(1) }], updated: at(1) })]);
    followTick(s.first, T0 + 10 * 60_000);
    await round(run);
    followTick(s.first, T0 + 20 * 60_000);
    expect(wakes()).toEqual([]);
    s.saveRaw([mine(run, { threads: [{ from: "anna", at: at(30) }], updated: at(30) })]);
    followTick(s.first, T0 + 40 * 60_000);
    expect(wakes()).toHaveLength(1);
  });
  test("doesn't wake when CodeRabbit answers a stranger", async () => {
    const run = await handed();
    s.saveRaw([mine(run, { threads: [{ from: "mallory", last: "coderabbitai", at: at(1) }], updated: at(1) })]);
    followTick(s.first, T0 + 10 * 60_000);
    expect(wakes()).toEqual([]);
  });
  test("tells whom CodeRabbit answered in a thread that somebody else opened", async () => {
    const run = await handed();
    const heard = (from: string, ...then: string[]) => {
      s.saveRaw([mine(run, { threads: [{ from, then, at: at(1) }], updated: at(1) })]);
      return s.first
        .model()
        .pull("web#2")
        ?.talk.map((t) => t.last);
    };
    expect(heard("coderabbitai", "mallory", "coderabbitai")).toEqual(["coderabbitai"]);
    expect(heard("anna", "mallory", "coderabbitai")).toEqual(["anna"]);
    expect(heard("mallory", "coderabbitai", "coderabbitai")).toEqual([]);
    expect(heard("coderabbitai", "me", "mallory", "coderabbitai")).toEqual(["me"]);
    followTick(s.first, T0 + 10 * 60_000);
    expect(wakes()).toEqual([]);
    expect(heard("coderabbitai", "mallory", "anna", "coderabbitai")).toEqual(["coderabbitai"]);
    // Too long to see whom it answers.
    expect(heard("coderabbitai", "mallory", ...Array(10).fill("coderabbitai"))).toEqual([]);
    followTick(s.first, T0 + 10 * 60_000);
    expect(wakes()).toEqual([]);
  });
  test("hears about a review that was drafted before the last round and submitted after it", async () => {
    const run = await handed();
    s.saveRaw([mine(run, { threads: [{ from: "bruno", at: at(5) }], updated: at(5) })]);
    followTick(s.first, T0 + 10 * 60_000);
    await round(run);
    s.saveRaw([mine(run, { threads: [{ from: "anna", at: at(3), published: at(20) }], updated: at(20) })]);
    followTick(s.first, T0 + 30 * 60_000);
    expect(wakes()[0]?.text).toContain("anna opened a thread");
  });
  test("isn't told again to open a pull request", async () => {
    const run = await handed();
    s.saveRaw([mine(run, { checks: "FAILURE" })]);
    followTick(s.first);
    expect(wakes()[0]?.text).toMatch(/^There is news on web#2/);
  });
  test("waits until GitHub was read again after its report", async () => {
    const run = await handed();
    s.saveRaw([mine(run, { checks: "FAILURE" })]);
    followTick(s.first, T0 - 60 * 60_000);
    for (const o of s.first.outbox()) s.first.sent(o.id);
    const f = s.first.getRun(run).follow;
    s.first.updateRun(run, { state: "watching", follow: f && { ...f, failed: null } });
    s.sync = { at: at(-1), error: null, busy: false };
    followTick(s.first);
    expect(wakes()).toEqual([]);
    s.sync = { at: at(1), error: null, busy: false };
    followTick(s.first);
    expect(wakes()).toHaveLength(1);
  });
  test("hears about failing checks and conflicts once per commit", async () => {
    const run = await handed();
    s.saveRaw([mine(run, { checks: "FAILURE", conflicts: true })]);
    followTick(s.first);
    expect(wakes()[0]?.text).toMatch(/Checks fail on aaaaaaa[\s\S]*conflicts/);
    await round(run);
    followTick(s.first);
    expect(wakes()).toEqual([]);
    // It had its turn and the problem is still there, so it's the user's.
    expect(
      s.first
        .model()
        .duties("me")
        .todo.map((d) => d.key),
    ).toEqual(["web#2"]);
    s.saveRaw([mine(run, { checks: "FAILURE", head: "bbbbbbbbbb" })]);
    followTick(s.first);
    expect(wakes()[0]?.text).toContain("bbbbbbb");
  });
  test("a busy thread gets the news later, with nothing lost", async () => {
    const run = await handed();
    s.saveRaw([mine(run, { checks: "FAILURE" })]);
    followTick(s.first);
    const before = wakes()[0];
    await post("/api/dispatch/sent", { id: before?.id, busy: true });
    expect(s.first.getRun(run)).toMatchObject({ state: "watching", follow: { rounds: 0, failed: null } });
    followTick(s.first);
    expect(wakes()).toEqual([]);
    followTick(s.first, Date.now() + 6 * 60_000);
    expect(wakes()).toHaveLength(1);
  });
  test("its user hears why it can't go on, but not every few minutes", async () => {
    const run = await handed();
    s.saveRaw([mine(run, { checks: "FAILURE" })]);
    const error = "gh is signed in as bot on this machine";
    const notes = () => s.first.world().notes.filter((n) => n.text === error);
    for (const after of [0, 6, 12]) {
      followTick(s.first, Date.now() + after * 60_000);
      await post("/api/dispatch/sent", { id: wakes()[0]?.id, busy: true, error });
      expect([wakes(), s.first.getRun(run).state]).toEqual([[], "watching"]);
      expect(notes()).toMatchObject([{ kind: "warning", run }]);
    }
  });
  test("stops after too many rounds, when the user says so, and when it's merged", async () => {
    const run = await handed();
    s.saveRaw([mine(run, { checks: "FAILURE" })]);
    followTick(s.first);
    await round(run);
    const f = s.first.getRun(run).follow;
    s.first.updateRun(run, { follow: f && { ...f, rounds: MAX_ROUNDS, failed: null } });
    followTick(s.first);
    expect(s.first.getRun(run)).toMatchObject({ state: "reported", follow: null, error: expect.stringContaining("Stopped after") });
    await post(`/api/runs/${run}/watch`, { on: true });
    expect(s.first.getRun(run)).toMatchObject({ state: "working", error: null, follow: { rounds: 1 } });
    await round(run);
    await post(`/api/runs/${run}/watch`, { on: false });
    expect(s.first.getRun(run)).toMatchObject({ state: "reported", follow: null });
    await post(`/api/runs/${run}/watch`, { on: true });
    await round(run);
    s.saveRaw([mine(run, { state: "MERGED" })]);
    followTick(s.first);
    expect(s.first.getRun(run)).toMatchObject({ state: "reported", follow: null });
  });
  test("an older dispatcher isn't given what it can't do", async () => {
    const run = await handed();
    await poll(1);
    s.saveRaw([mine(run, { checks: "FAILURE" })]);
    followTick(s.first);
    expect(wakes()).toEqual([]);
    expect((await post("/api/runs", { kind: "ask-review", on: "web#2", brief: "anna" })).status).toBe(409);
  });
  test("a run without a pull request ends once GitHub was read again", async () => {
    const run = await handed();
    followTick(s.first);
    expect(s.first.getRun(run).state).toBe("watching");
    s.sync = { at: at(5), error: null, busy: false };
    followTick(s.first);
    expect(s.first.getRun(run).state).toBe("reported");
    // Opened later, for example after a chat in T3 Code.
    s.saveRaw([mine(run)]);
    followTick(s.first);
    expect(s.first.getRun(run)).toMatchObject({ state: "watching", pr: "web#2" });
  });
});

describe("looking after an existing pull request", () => {
  test("goes on in the thread that wrote it", async () => {
    start(issue("web#1"));
    const wrote = (await post("/api/runs", { kind: "work", on: "web#1", follow: false })).body;
    s.first.updateRun(wrote.id, { state: "working" });
    await round(wrote.id);
    expect(s.first.getRun(wrote.id).state).toBe("reported");
    s.saveRaw([pull("web#2", { author: "me", branch: `lines/${wrote.id}`, rabbit: { open: 2 } })]);
    followTick(s.first);
    const r = (await post("/api/runs", { kind: "look-after", on: "web#2", brief: "Be quick." })).body;
    expect(r).toMatchObject({ state: "working", thread: "th1", pr: "web#2" });
    expect(wakes()[0]?.text).toMatch(/^Be quick\.\n\nOpen now:\n- CodeRabbit opened a thread/);
    expect(s.first.model().duties("me")).toMatchObject({ todo: [], wait: [{ key: "web#2", on: "your agent" }] });
    expect((await post("/api/runs", { kind: "look-after", on: "web#2" })).status).toBe(409);
  });
  test("starts a new agent only when there is something to do", async () => {
    start(pull("web#2", { author: "me" }), pull("web#3", { author: "anna" }));
    const r = (await post("/api/runs", { kind: "look-after", on: "web#2" })).body;
    expect(r.state).toBe("watching");
    expect(await poll()).toEqual([]);
    s.saveRaw([pull("web#2", { author: "me", conflicts: true })]);
    const [job] = await poll();
    expect(job).toMatchObject({ type: "launch", run: r.id, repo: "web" });
    expect(job?.text).toContain("It has conflicts");
    expect((await post("/api/runs", { kind: "look-after", on: "web#3" })).status).toBe(409);
  });
});

describe("an agent that reviews", () => {
  const theirs = (o: Parameters<typeof pull>[1] = {}) => pull("web#5", { author: "anna", ...o });
  async function reviewing(o: Parameters<typeof pull>[1] = {}) {
    start(theirs(o));
    const run = (await post("/api/runs", { kind: "review", on: "web#5" })).body;
    const [job] = await poll();
    s.first.updateRun(run.id, { state: "working" });
    return { run: run.id, text: job?.text ?? "" };
  }
  test("asks for changes, looks at what is new, and is done when its owner approves", async () => {
    const { run, text } = await reviewing();
    expect(text).toContain("--request-changes");
    expect(text).toContain("Never approve it");
    expect(text).not.toContain("--approve");
    const cr = review("me", "CHANGES_REQUESTED", { at: at(1) });
    s.saveRaw([theirs({ reviews: [cr], opinions: [cr] })]);
    await round(run);
    followTick(s.first);
    expect(wakes()).toEqual([]);
    expect(s.first.model().duties("me").wait).toMatchObject([{ on: "anna" }]);

    s.saveRaw([theirs({ reviews: [cr], opinions: [cr], head: "bbbbbbbbbb" })]);
    followTick(s.first);
    expect(wakes()[0]?.text).toContain("/web/compare/aaaaaaaaaa...bbbbbbbbbb");
    expect(wakes()[0]?.text).not.toContain("--approve");
    expect(s.first.model().duties("me").todo).toEqual([]);

    const ok = review("me", "APPROVED", { at: at(30), commit: "bbbbbbbbbb" });
    s.saveRaw([theirs({ reviews: [ok], opinions: [ok], head: "bbbbbbbbbb" })]);
    await round(run);
    followTick(s.first);
    expect(s.first.getRun(run)).toMatchObject({ state: "reported", follow: null });
  });
  test("an approval from before doesn't end it, not even after a comment", async () => {
    const old = review("me", "APPROVED", { at: at(-60) });
    const { run } = await reviewing({ reviews: [old], opinions: [old], head: "bbbbbbbbbb" });
    s.saveRaw([theirs({ reviews: [review("me", "COMMENTED", { at: at(5) })], opinions: [old], head: "bbbbbbbbbb" })]);
    await round(run);
    followTick(s.first);
    expect(s.first.getRun(run).state).toBe("watching");
  });
  test("can go on after it approved", async () => {
    const { run } = await reviewing();
    const ok = review("me", "APPROVED", { at: new Date().toISOString() });
    s.first.updateRun(run, { thread: "th1", state: "reported", follow: null });
    s.saveRaw([theirs({ reviews: [ok], opinions: [ok], head: "bbbbbbbbbb" })]);
    await Bun.sleep(5);
    await post(`/api/runs/${run}/watch`, { on: true });
    expect(s.first.getRun(run).state).toBe("working");
    expect(wakes()[0]?.text).toContain("New commits since your last review");
  });
  test("hears answers in its own threads", async () => {
    const { run } = await reviewing();
    await round(run);
    s.saveRaw([theirs({ threads: [{ from: "bruno", last: "anna", at: at(5) }], updated: at(5) })]);
    followTick(s.first, T0 + 10 * 60_000);
    expect(wakes()).toEqual([]);
    s.saveRaw([theirs({ threads: [{ from: "me", last: "anna", at: at(5) }], updated: at(5) })]);
    followTick(s.first, T0 + 10 * 60_000);
    expect(wakes()[0]?.text).toContain("anna answered in your thread");
  });
  test("only reads what comes from outside the team, once", async () => {
    start(pull("web#5", { author: "mallory", fork: true }));
    const run = (await post("/api/runs", { kind: "review", on: "web#5" })).body;
    expect(run.follow).toBeNull();
    const text = (await poll())[0]?.text ?? "";
    expect(text).toContain("don't check it out, install it or run it");
    expect(text).not.toContain("Lines watches");
    await post("/api/runs", { kind: "work", on: "web#5" });
    expect((await poll())[1]?.text ?? "").toContain("don't check it out, install it or run it");
  });
  test("on the user's own pull request, it and the one that fixes wake each other until it says finished", async () => {
    start(pull("web#5", { author: "me" }));
    const fixer = (await post("/api/runs", { kind: "look-after", on: "web#5" })).body.id;
    const reviewer = (await post("/api/runs", { kind: "review", on: "web#5" })).body.id;
    const [job] = await poll();
    expect(job?.text).toContain("GitHub doesn't let me request changes on my own pull request");
    s.first.updateRun(reviewer, { state: "working" });
    await round(reviewer);
    expect((await poll())[0]).toMatchObject({
      type: "launch",
      run: fixer,
      text: expect.stringContaining("Another agent of mine reviewed it"),
    });
    s.first.updateRun(fixer, { state: "working" });
    await round(fixer);
    followTick(s.first);
    expect(wakes()).toMatchObject([{ run: reviewer }]);
    await round(reviewer, { finished: true });
    followTick(s.first);
    expect(wakes()).toEqual([]);
    expect([s.first.getRun(reviewer).state, s.first.getRun(fixer).state]).toEqual(["reported", "watching"]);
  });
  test("a comment after asking for changes doesn't take them back", () => {
    start(theirs({ reviews: [review("bruno", "COMMENTED", { at: at(5) })], opinions: [review("bruno", "CHANGES_REQUESTED")] }));
    expect(s.first.model().pull("web#5")?.reviews).toMatchObject([{ by: "bruno", state: "CHANGES_REQUESTED", at: at(5) }]);
  });
});

describe("asking for a review", () => {
  test("goes out once, to people on the team only", async () => {
    start(pull("web#5", { author: "me" }), pull("web#4", { state: "MERGED", reviews: [review("bruno", "APPROVED")] }));
    expect(s.first.model().candidates(s.first.model().pull("web#5") as never)).toEqual(["bruno", "anna"]);
    for (const brief of ["mallory", "me", "", "anna -f x=y"])
      expect((await post("/api/runs", { kind: "ask-review", on: "web#5", brief })).status).toBe(409);
    const r = (await post("/api/runs", { kind: "ask-review", on: "web#5", brief: "anna" })).body;
    expect((await post("/api/runs", { kind: "ask-review", on: "web#5", brief: "anna" })).status).toBe(409);
    expect((await post("/api/runs", { kind: "ask-review", on: "web#5", brief: "bruno" })).status).toBe(201);
    // One at a time for a dispatcher that can't say which of them it began.
    expect(await poll()).toMatchObject([{ type: "ask-review" }]);
    expect(await poll()).toMatchObject([{ type: "ask-review" }]);
    expect(await poll()).toEqual([]);
    expect(s.first.model().asking("web#5").sort()).toEqual(["anna", "bruno"]);
    await post("/api/dispatch/update", { run: r.id, state: "reported", summary: "Asked anna for a review." });
    expect(s.first.getRun(r.id)).toMatchObject({ state: "reported", seen: true });
    // Nobody answered for the other one.
    followTick(s.first, Date.now() + 6 * 60_000);
    expect(
      s.first
        .model()
        .waiting()
        .map((x) => x.brief),
    ).toEqual(["bruno"]);
  });
});
