/** The board: where each piece of open work is, who can move it on, and since when. */
import { describe, expect, test } from "bun:test";
import type { Work } from "../src/shared/logic";
import type { Key } from "../src/shared/types";
import { issue, pull, store } from "./helpers";

const START = Math.floor(Date.now() / 1000) * 1000;
const ago = (days: number) => new Date(START - days * 864e5).toISOString();
const review = (login: string, state: string, days: number, commit = "a1") => ({
  author: { login },
  state,
  submittedAt: ago(days),
  url: "https://github.com/review",
  body: "Read.",
  commit: { oid: commit },
});
const todo = { why: "Why", detail: "", asks: null, plan: "platform", from: null, message: null, origin: "agent" as const, run: null };
const base = { head: "a1", committed: ago(1), updated: ago(1), created: ago(2) };

function board(...raw: Parameters<typeof store>) {
  const s = store(...raw);
  s.setTeam(["me", "anna", "bruno"]);
  const at = (k: Key): Partial<Work> & { parked?: true } => {
    const { going, parked } = s.first.model().work();
    const [a, b] = [going.find((w) => w.key === k), parked.find((w) => w.key === k)];
    return a ?? (b ? { ...b, parked: true } : {});
  };
  return { s, at };
}

describe("a pull request is where its next step is:", () => {
  test("one by somebody else, from the draft to the merge", () => {
    const { s, at } = board();
    const is = (o: Parameters<typeof pull>[1]) => {
      s.saveRaw([pull("web#1", { ...base, author: "anna", ...o })]);
      return at("web#1");
    };
    expect(is({ draft: true })).toMatchObject({ phase: "make", group: "Drafts", who: ["anna"], on: "anna", late: false });
    expect(is({})).toMatchObject({ phase: "review", group: "Nobody was asked", who: [], on: "" });
    expect(is({ requested: ["bruno"] })).toMatchObject({ phase: "review", group: "Asked", who: ["bruno"], what: "has to review it" });
    expect(is({ requested: ["me"] })).toMatchObject({ phase: "review", who: ["me"], duty: { act: "review", verb: "Review" } });
    const wants = review("me", "CHANGES_REQUESTED", 0.5);
    expect(is({ reviews: [wants], opinions: [wants] })).toMatchObject({ phase: "change", group: "To fix", who: ["anna"] });
    // Nothing is left to fix, so only the approval is between this and the merge.
    expect(is({ reviews: [review("me", "COMMENTED", 0.5)] })).toMatchObject({
      phase: "merge",
      group: "Only the approval is missing",
      who: ["me"],
      duty: { act: "merge", verb: "Approve" },
    });
    const yes = { decision: "APPROVED", reviews: [review("bruno", "APPROVED", 0.5)] };
    expect(is({ ...yes, conflicts: true })).toMatchObject({ phase: "change", group: "Approved, something left", who: ["anna"] });
    expect(is(yes)).toMatchObject({ phase: "merge", group: "Ready", who: ["anna", "bruno"], on: "anna and bruno" });
    expect(at("web#1").duty).toBeUndefined();
    expect(is({ ...yes, state: "MERGED" })).toEqual({});
  });
  test("the user's own draft says you, and nothing about it is called a duty", () => {
    const { at } = board(pull("web#1", { ...base, author: "me", draft: true }));
    expect(at("web#1")).toMatchObject({ who: ["me"], on: "You", what: expect.stringMatching(/^have it as a draft/) });
    expect(at("web#1").duty).toBeUndefined();
  });
  test("what nobody has touched for a month is parked", () => {
    const old = { ...base, created: ago(50), committed: ago(40), updated: ago(40) };
    const { at } = board(
      pull("web#1", { ...old, author: "anna" }),
      pull("web#2", { ...old, author: "anna", draft: true }),
      pull("web#3", { ...old, author: "anna", draft: true, committed: ago(20) }),
      issue("web#4", { assignees: ["anna"], updated: ago(40) }),
    );
    expect(["web#1", "web#2", "web#3", "web#4"].map((k) => !!at(k).parked)).toEqual([true, true, false, true]);
    expect(at("web#3")).toMatchObject({ phase: "make", late: true });
  });
  test("the days start again with each commit and review", () => {
    const { s, at } = board(
      pull("web#1", {
        ...base,
        author: "anna",
        requested: ["bruno"],
        created: ago(9),
        committed: ago(5),
        asks: [{ login: "bruno", at: ago(5) }],
      }),
    );
    expect(at("web#1")).toMatchObject({ since: ago(5), late: true });
    s.saveRaw([
      pull("web#1", {
        ...base,
        author: "anna",
        requested: ["bruno"],
        created: ago(9),
        committed: ago(5),
        asks: [{ login: "bruno", at: ago(2) }],
      }),
    ]);
    expect(at("web#1")).toMatchObject({ since: ago(2), late: false });
    // A date in the future is a wrong clock.
    s.saveRaw([pull("web#1", { ...base, author: "anna", requested: ["bruno"], committed: ago(-3) })]);
    expect(+new Date(at("web#1").since as string)).toBeLessThanOrEqual(Date.now() + 1000);
  });
});

describe("to-dos are all there,", () => {
  const yes = { ...base, author: "anna", decision: "APPROVED", reviews: [review("me", "APPROVED", 0.5)] };
  test("also those of others and of nobody, with what they hold up", () => {
    const { s, at } = board(pull("web#1", yes));
    const mine = s.first.addTask({ ...todo, title: "Mine", assignee: "me", gates: [] });
    const hers = s.first.addTask({ ...todo, title: "Hers", assignee: "anna", asks: "Legal", gates: [] });
    const free = s.first.addTask({ ...todo, title: "Free", assignee: null, gates: ["web#1"] });
    const later = s.first.addTask({ ...todo, title: "Later", assignee: "me", gates: [], after: ["web#1"] });
    expect(at(`task:${mine.id}`)).toMatchObject({ phase: "hand", group: "Yours", who: ["me"], duty: { act: "hand" } });
    expect(at(`task:${hers.id}`)).toMatchObject({ group: "With the others", who: ["anna"], on: "anna", what: "has to ask Legal" });
    expect(at(`task:${free.id}`)).toMatchObject({ group: "Nobody has it", who: [], holds: ["web#1"] });
    expect(at(`task:${later.id}`)).toMatchObject({ group: "After a merge", who: ["me"] });
    expect(at(`task:${later.id}`).duty).toBeUndefined();
    // The pull request waits for a thing that nobody has, so nobody has that either.
    expect(at("web#1")).toMatchObject({
      phase: "merge",
      group: "Held up",
      who: [],
      what: expect.stringContaining("free (nobody has it yet)"),
    });
  });
});

describe("the user's agent", () => {
  const run = { kind: "review" as const, on: "web#1", pr: "web#1", title: "Read it", brief: "Read it" };
  test("that is done is named until Lines settles its thread", () => {
    const { s, at } = board(pull("web#1", { ...base, author: "anna", requested: ["bruno"] }));
    expect(at("web#1").agent).toBeUndefined();
    const { id } = s.first.addRun({ ...run, state: "reported", thread: "t1" });
    expect(at("web#1").agent).toMatchObject({ text: "Agent is done", tone: "watches", run: { id } });
    s.first.updateRun(id, { settled: ago(0) });
    expect(at("web#1").agent).toBeUndefined();
  });
  test("that works on it has the ball, and one that asks gives it back", () => {
    const { s, at } = board(pull("web#1", { ...base, author: "anna", requested: ["me"] }));
    const { id } = s.first.addRun({ ...run, state: "working", thread: "t1" });
    expect(at("web#1")).toMatchObject({ who: ["me"], on: "Your agent", what: "is reviewing it" });
    expect(at("web#1").duty).toBeUndefined();
    s.first.updateRun(id, { waiting: true });
    expect(at("web#1")).toMatchObject({ who: ["me"], on: "", duty: { key: `run:${id}`, act: "agent", verb: "Answer" } });
  });
  test("on an issue is there once, also after it has opened a pull request", () => {
    const { s, at } = board(
      issue("web#5", { assignees: ["me"], updated: ago(1) }),
      pull("web#1", { ...base, author: "me", closes: ["web#5"], requested: ["anna"] }),
    );
    s.first.addRun({ ...run, kind: "work", on: "web#5", state: "watching", thread: "t1" });
    expect(at("web#5")).toEqual({});
    expect(at("web#1")).toMatchObject({ phase: "review", who: ["anna"], agent: { text: "Agent watches it" } });
  });
  test("without an issue is there too", () => {
    const { s, at } = board();
    const { id } = s.first.addRun({ ...run, kind: "custom", on: null, pr: null, state: "working", thread: "t1" });
    expect(at(`run:${id}`)).toMatchObject({ phase: "make", group: "Agents", who: ["me"], what: "Agent is working" });
  });
});
