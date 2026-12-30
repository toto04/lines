/** What counts as proof that a reviewer's wishes were met, and by whom. */
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/server/app";
import { followTick } from "../src/server/follow";
import { dispatcher, pull, signedIn, store } from "./helpers";

/** Taken once. If a new second began in the middle of a test, the same review would look like a newer one. */
const START = Math.floor(Date.now() / 1000) * 1000;
/** The hours of one morning, yesterday. */
const at = (h: number) => new Date(START - (30 - h) * 36e5).toISOString();
const review = (login: string, state: string, h: number) => ({
  author: { login },
  state,
  submittedAt: at(h),
  url: "https://github.com/review",
  commit: { oid: "aaaaaaaaaa" },
});

describe("a request for changes and a later comment", () => {
  const asked = review("anna", "CHANGES_REQUESTED", 1);
  const need = (o: Parameters<typeof pull>[1]) => {
    const s = store(pull("web#2", { author: "me", opinions: [asked], ...o }));
    s.setTeam(["me", "anna", "bruno"]);
    const m = s.first.model();
    return m.need(m.pull("web#2") as never);
  };
  const comment = (h: number) => ({ reviews: [review("anna", "COMMENTED", h)] });

  test("the comment alone doesn't undo the fix, whichever came first", () => {
    for (const [fix, says] of [
      [2, 3],
      [3, 2],
    ] as const)
      expect(need({ ...comment(says), committed: at(fix) })).toMatchObject({
        verb: "Look again",
        by: ["anna"],
        why: "new commits since the changes were requested",
      });
  });
  test("a thread that she opened after the fix comes first, until it's answered", () => {
    const o = { ...comment(3), committed: at(2) };
    expect(need({ ...o, threads: [{ from: "anna", at: at(3) }] })).toMatchObject({
      act: "fix",
      verb: "Answer",
      why: "1 open comment from anna",
      by: ["me"],
    });
    expect(need({ ...o, threads: [{ from: "anna", last: "me", at: at(4) }] })?.verb).toBe("Look again");
    expect(need({ ...o, threads: [{ from: "anna", last: "bruno", at: at(4) }] })?.verb).toBe("Answer");
    // Nothing of hers is open any more, so all that's missing is her approval.
    expect(need({ ...o, threads: [{ from: "anna", at: at(3), resolved: true }] })).toMatchObject({ verb: "Approve", by: ["anna"] });
    // She has been asked already, so it's her turn.
    expect(need({ ...o, threads: [{ from: "anna", at: at(3) }], requested: ["anna"] })?.verb).toBe("Look again");
  });
  test("a thread from before the fix may be what it fixes", () => {
    expect(need({ ...comment(2), committed: at(3), threads: [{ from: "anna", at: at(2) }] })?.verb).toBe("Look again");
  });
  test("without a fix, or with a new request after it, there are changes to make", () => {
    expect(need({ ...comment(3), committed: at(0) })?.verb).toBe("Make changes");
    const again = review("anna", "CHANGES_REQUESTED", 3);
    expect(need({ reviews: [again], opinions: [again], committed: at(2) })).toMatchObject({
      verb: "Make changes",
      why: "anna asked for changes",
    });
    // She has asked for changes again, and commented after that.
    expect(need({ ...comment(4), opinions: [again], committed: at(2) })?.verb).toBe("Make changes");
  });
});

describe("the commit that an agent reports", () => {
  const BASE = "a".repeat(40);
  const HEAD = "b".repeat(40);
  /** Anna wants changes, and an agent is on them. */
  async function working(kind = "look-after") {
    const pr = (o = {}) => {
      const cr = review("anna", "CHANGES_REQUESTED", 1);
      return pull("web#2", { author: "me", head: BASE, reviews: [cr], opinions: [cr], committed: at(0), conflicts: true, ...o });
    };
    const s = store(pr());
    s.setTeam(["me", "anna"]);
    dispatcher(s, "4");
    const app = createApp({
      store: s,
      auth: signedIn(s, (r) => (/mcp|dispatch/.test(r.url) ? "agent" : "user")),
      poke: () => {},
      look: async () => {},
      dist: "/no",
      webhookSecret: "",
    });
    const post = (path: string, body: unknown) =>
      app(
        new Request(`http://x${path}`, {
          method: "POST",
          headers: { "x-lines": "1", "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify(body),
        }),
      );
    const run = ((await (await post("/api/runs", { kind, on: "web#2", brief: "Fix it." })).json()) as { id: string }).id;
    await post("/api/dispatch/update", { run, state: "working", thread: "th1", reviewBase: BASE });
    const roundStart = s.first.getRun(run).reviewRound?.from ?? new Date().toISOString();
    const report = async (o = {}) => {
      const args = { run, summary: "Fixed what she asked for.", ...o };
      const res = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lines_report", arguments: args } });
      const { result } = (await res.json()) as { result: { isError?: boolean } };
      return !result.isError;
    };
    /** GitHub has the new commit. Who made it, if Lines can tell? */
    const maker = (o = {}) => {
      s.saveRaw([pr({ head: HEAD, committed: roundStart, updated: roundStart, conflicts: false, ...o })]);
      const m = s.first.model();
      const p = m.pull("web#2") as never as Parameters<typeof m.changedBy>[0];
      return m.changedBy(p, p.reviews[0] as never)?.id;
    };
    return { s, run, report, maker };
  }
  test("counts when it's the newest one, with a full SHA in either case", async () => {
    for (const pushed of [HEAD, HEAD.toUpperCase()]) {
      const { run, report, maker } = await working();
      expect(await report({ pushed })).toBe(true);
      expect(maker()).toBe(run);
      expect(maker({ head: "c".repeat(40) })).toBeUndefined();
      // Made before the agent started, so it can't be its own.
      expect(maker({ committed: at(5) })).toBeUndefined();
    }
  });
  test("is optional, and a wrong one is refused", async () => {
    const { s, run, report, maker } = await working();
    expect(await report({ pushed: "HEAD" })).toBe(false);
    expect(await report({ pushed: HEAD.slice(0, 7) })).toBe(false);
    expect(s.first.getRun(run).state).toBe("working");
    expect(await report()).toBe(true);
    expect(s.first.getRun(run)).toMatchObject({ state: "watching", summary: "Fixed what she asked for." });
    expect(maker()).toBeUndefined();
  });
  test("doesn't count when it was there before, when the agent failed, or outside its turn", async () => {
    const before = await working();
    await before.report({ pushed: BASE });
    expect(before.maker({ head: BASE })).toBeUndefined();
    const failed = await working();
    await failed.report({ pushed: HEAD, failed: true });
    expect(failed.s.first.getRun(failed.run).pushed).toBeUndefined();
    const chat = await working();
    await chat.report();
    // The user talks to it in T3 Code, and it reports once more.
    await chat.report({ pushed: HEAD });
    expect(chat.maker()).toBeUndefined();
  });
  test("a second report can't replace the evidence from the completed turn", async () => {
    const { run, report, maker } = await working();
    await report({ pushed: HEAD });
    const other = "c".repeat(40);
    await report({ pushed: other });
    expect(maker()).toBe(run);
    expect(maker({ head: other })).toBeUndefined();
  });
  test("doesn't count for an agent that was sent for something else", async () => {
    const { report, maker } = await working("custom");
    await report({ pushed: HEAD });
    expect(maker()).toBeUndefined();
  });
  test("a run from before Lines asked for it leaves the decision to the user", async () => {
    const { s, run, maker } = await working();
    const now = new Date(Date.now() + 5000).toISOString();
    s.first.updateRun(run, { state: "watching", ended: now });
    expect(maker()).toBeUndefined();
    s.sync = { at: now, error: null, busy: false };
    followTick(s.first, Date.now() + 60 * 60_000);
    expect(s.first.runs().filter((r) => r.kind === "ask-review")).toEqual([]);
    expect(s.first.model().duties("me").todo).toMatchObject([{ key: "web#2", verb: "Ask again" }]);
  });
  test("is asked for in every message that wakes an author", async () => {
    const { s } = await working();
    const text = s.first.runs()[0]?.brief ?? "";
    expect(text).toContain('as "pushed" in lines_report');
  });
});
