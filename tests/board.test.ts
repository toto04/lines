/** The board: where each piece of open work is, who can move it on, and since when. */
import { describe, expect, test } from "bun:test";
import { Model, rowsOf, type Work } from "../src/shared/logic";
import type { Item, Key, MergeOrder, Pull, World } from "../src/shared/types";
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
  /** The same with a world that has something else in it. */
  const other = (change: (w: World) => Partial<World>) => {
    const w = s.first.model().w;
    const m = new Model({ ...w, ...change(w) });
    const { going } = m.work();
    return { m, going, of: (k: Key): Partial<Work> => going.find((x) => x.key === k) ?? {} };
  };
  return { s, at, other };
}
const change = (w: World, k: Key, o: Partial<Pull>) => w.items.map((i) => (i.key === k ? ({ ...i, ...o } as Item) : i));
const order = (first: Key, next: Key, must = false): MergeOrder => ({
  id: `${first}>${next}`,
  first,
  next,
  must,
  why: "",
  runs: [],
  created: ago(1),
  updated: ago(1),
});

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
    expect(is({ requested: ["me"] })).toMatchObject({ phase: "review", who: ["me"], duties: [{ act: "review", verb: "Review" }] });
    const wants = review("me", "CHANGES_REQUESTED", 0.5);
    expect(is({ reviews: [wants], opinions: [wants] })).toMatchObject({ phase: "change", group: "To fix", who: ["anna"] });
    // Nothing is left to fix, so only the approval is between this and the merge.
    expect(is({ reviews: [review("me", "COMMENTED", 0.5)] })).toMatchObject({
      phase: "merge",
      group: "Only the approval is missing",
      who: ["me"],
      duties: [{ act: "merge", verb: "Approve" }],
    });
    const yes = { decision: "APPROVED", reviews: [review("bruno", "APPROVED", 0.5)] };
    expect(is({ ...yes, conflicts: true })).toMatchObject({ phase: "change", group: "Approved, something left", who: ["anna"] });
    expect(is(yes)).toMatchObject({ phase: "merge", group: "Ready", who: ["anna", "bruno"], on: "anna and bruno" });
    expect(at("web#1").duties).toEqual([]);
    expect(is({ ...yes, state: "MERGED" })).toEqual({});
  });
  test("the user's own draft says you, and nothing about it is called a duty", () => {
    const { at } = board(pull("web#1", { ...base, author: "me", draft: true }));
    expect(at("web#1")).toMatchObject({ who: ["me"], on: "You", what: expect.stringMatching(/^have it as a draft/) });
    expect(at("web#1").duties).toEqual([]);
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
    expect(at(`task:${mine.id}`)).toMatchObject({ phase: "hand", group: "Yours", who: ["me"], duties: [{ act: "hand" }] });
    expect(at(`task:${hers.id}`)).toMatchObject({ group: "With the others", who: ["anna"], on: "anna", what: "has to ask Legal" });
    expect(at(`task:${free.id}`)).toMatchObject({ group: "Nobody has it", who: [], holds: ["web#1"] });
    expect(at(`task:${later.id}`)).toMatchObject({ group: "After a merge", who: ["me"] });
    expect(at(`task:${later.id}`).duties).toEqual([]);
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
    expect(at("web#1").agents).toEqual([]);
    const { id } = s.first.addRun({ ...run, state: "reported", thread: "t1" });
    expect(at("web#1").agents).toMatchObject([{ text: "Agent is done", tone: "watches", run: { id } }]);
    s.first.updateRun(id, { state: "failed" });
    expect(at("web#1").agents).toMatchObject([{ text: "Agent couldn’t do it" }]);
    s.first.updateRun(id, { settled: ago(0) });
    expect(at("web#1").agents).toEqual([]);
  });
  test("that works on it has the ball, and one that asks gives it back", () => {
    const { s, at } = board(pull("web#1", { ...base, author: "anna", requested: ["me"] }));
    const { id } = s.first.addRun({ ...run, state: "working", thread: "t1" });
    expect(at("web#1")).toMatchObject({ who: ["me"], on: "Your agent", what: "is reviewing it" });
    expect(at("web#1").duties).toEqual([]);
    s.first.updateRun(id, { waiting: true });
    expect(at("web#1")).toMatchObject({
      who: ["me"],
      on: "",
      duties: [{ key: `run:${id}`, act: "agent", verb: "Answer" }],
    });
  });
  test("on an issue is there once, also after it has opened a pull request", () => {
    const { s, at } = board(
      issue("web#5", { assignees: ["me"], updated: ago(1) }),
      pull("web#1", { ...base, author: "me", closes: ["web#5"], requested: ["anna"] }),
    );
    s.first.addRun({ ...run, kind: "work", on: "web#5", state: "watching", thread: "t1" });
    expect(at("web#5")).toEqual({});
    expect(at("web#1")).toMatchObject({ phase: "review", who: ["anna"], agents: [{ text: "Agent watches it" }] });
  });
  test("without an issue is there too", () => {
    const { s, at } = board();
    const { id } = s.first.addRun({ ...run, kind: "custom", on: null, pr: null, state: "working", thread: "t1" });
    expect(at(`run:${id}`)).toMatchObject({ phase: "make", group: "Agents", who: ["me"], on: "Your agent", what: "is working on it" });
  });
});

describe("each thing to do is on its card:", () => {
  const run = { kind: "custom" as const, on: "web#1", pr: "web#1", title: "Look", brief: "Look" };
  test("two questions and a review on the same pull request", () => {
    const { s, at } = board(pull("web#1", { ...base, author: "anna", requested: ["me"] }));
    const ids = ["t1", "t2"].map((thread) => s.first.addRun({ ...run, state: "working", waiting: true, thread }).id);
    const { duties = [], agents = [] } = at("web#1");
    expect(duties.map((d) => d.verb)).toEqual(["Answer", "Answer", "Review"]);
    // Each question goes to its own agent.
    expect(duties.slice(0, 2).map((d) => d.key)).toEqual(expect.arrayContaining(ids.map((id) => `run:${id}`)));
    expect(agents.map((a) => a.run.id).sort()).toEqual([...ids].sort());
  });
  test("a decision about failing checks lies with the decisions", () => {
    const { other } = board(pull("web#1", { ...base, author: "me", checks: "FAILURE" }));
    const talk = [
      {
        kind: "thread",
        url: "u",
        from: "anna",
        last: "me",
        at: ago(0.5),
        stuck: [
          { by: "me", text: "", answers: [] },
          { by: "anna", text: "", answers: [] },
        ],
      },
    ];
    const { of } = other((w) => ({ items: change(w, "web#1", { talk: talk as never, threads: 1 }) }));
    expect(of("web#1")).toMatchObject({ phase: "change", group: "To decide", duties: [{ verb: "Decide" }] });
  });
});

describe("issues", () => {
  test("that nobody has are there if something else waits for them", () => {
    const { at } = board(
      issue("web#1", { assignees: ["anna"], blockedBy: ["web#2"] }),
      issue("web#2", { blockedBy: ["web#3"] }),
      issue("web#3"),
      issue("web#4"),
    );
    expect(at("web#1")).toMatchObject({ group: "Issues taken", what: "can’t go on before web #2" });
    expect(at("web#2")).toMatchObject({ group: "Others wait for it", who: [], next: "Holds up web #1" });
    expect(at("web#3")).toMatchObject({ group: "Others wait for it", who: [], next: "Holds up web #2" });
    expect(at("web#4")).toEqual({});
  });
  test("say that a to-do holds them up", () => {
    const { s, at } = board(issue("web#1", { assignees: ["anna"] }));
    s.first.addTask({ ...todo, title: "Ask for the key", assignee: null, gates: ["web#1"] });
    expect(at("web#1").what).toBe("can’t go on before “Ask for the key”");
  });
  test("are with the user as soon as their agent has them", () => {
    const { s, at } = board(issue("web#1"));
    s.first.addRun({ kind: "work", on: "web#1", title: "Do it", brief: "Do it", state: "queued" });
    expect(at("web#1")).toMatchObject({ who: ["me"], on: "Your agent", what: expect.stringMatching(/^starts when /) });
  });
});

describe("the order of merges", () => {
  const yes = { ...base, decision: "APPROVED" };
  const ok = (login: string) => ({ reviews: [review(login, "APPROVED", 0.5)] });
  test("a better order holds nothing up", () => {
    const { other } = board(
      pull("web#1", { ...base, author: "anna", draft: true }),
      pull("web#2", { ...yes, ...ok("me"), author: "anna" }),
    );
    const better = other(() => ({ orders: [order("web#1", "web#2")] }));
    expect(better.of("web#1")).toMatchObject({ holds: [], next: "Goes before web #2" });
    expect(better.of("web#2").group).toBe("Ready");
    const must = other(() => ({ orders: [order("web#1", "web#2", true)] }));
    expect(must.of("web#1")).toMatchObject({ holds: ["web#2"], next: "Holds up web #2" });
    expect(must.of("web#2")).toMatchObject({ group: "Held up", who: ["anna"] });
  });
  test("a to-do that nobody has doesn’t hide who can move the rest on", () => {
    const { s, other } = board(
      pull("web#1", { ...base, author: "bruno", requested: ["anna"] }),
      pull("web#2", { ...yes, ...ok("me"), author: "me" }),
    );
    s.first.addTask({ ...todo, title: "Free", assignee: null, gates: ["web#2"] });
    expect(other(() => ({ orders: [order("web#1", "web#2", true)] })).of("web#2")).toMatchObject({ group: "Held up", who: ["anna"] });
  });
  test("two of them in a circle say what to do about it", () => {
    const { other } = board(
      pull("web#1", { ...yes, ...ok("anna"), author: "bruno" }),
      pull("web#2", { ...yes, ...ok("bruno"), author: "anna" }),
    );
    const { of } = other(() => ({ orders: [order("web#1", "web#2", true), order("web#2", "web#1", true)] }));
    expect(of("web#1")).toMatchObject({ group: "To decide", on: "bruno", what: expect.stringMatching(/^has to decide the order/) });
  });
  test("somebody from outside can’t merge", () => {
    const { other } = board(pull("web#1", { ...yes, ...ok("anna"), author: "visitor" }));
    const { of } = other((w) => ({ items: change(w, "web#1", { outside: true, fork: true }) }));
    expect(of("web#1")).toMatchObject({ group: "Ready", who: ["anna"] });
  });
});

describe("dates and words", () => {
  test("a second look starts the days again, and so does a prerequisite that was closed", () => {
    const { s, other } = board(
      pull("web#1", { ...base, author: "anna", decision: "APPROVED", committed: ago(9), reviews: [review("bruno", "APPROVED", 9)] }),
      pull("web#2", { ...base, author: "anna", state: "CLOSED" }),
    );
    const { id } = s.first.addTask({ ...todo, title: "Then", assignee: "me", gates: [], after: ["web#2"] });
    const { of } = other((w) => ({
      items: change(w, "web#1", { reviews: [{ ...(w.items.find((i) => i.key === "web#1") as Pull).reviews[0], at: ago(0) } as never] }).map(
        (i) => (i.key === "web#2" ? { ...i, closed: ago(0) } : i),
      ),
      tasks: w.tasks.map((t) => ({ ...t, created: ago(20), updated: ago(20) })),
    }));
    expect(of("web#1")).toMatchObject({ since: ago(0), late: false });
    expect(of(`task:${id}`)).toMatchObject({ since: ago(0), late: false });
  });
  test("whoever was asked has the ball, and a plural is one", () => {
    const { s, at } = board(pull("web#1", { ...base, author: "me", requested: ["anna", "bruno"] }));
    const add = (asks: string) => s.first.addTask({ ...todo, title: asks, assignee: "me", asks, gates: [] }).id;
    const [bruno, legal] = [add("bruno"), add("Legal")];
    for (const id of [bruno, legal]) s.first.updateTask(id, { state: "asked" });
    expect(at(`task:${bruno}`)).toMatchObject({ who: ["bruno"], on: "bruno", what: "has to answer you" });
    // Nobody else on the team can move this one on.
    expect(at(`task:${legal}`)).toMatchObject({ who: ["me"], on: "Legal", what: "has to answer you" });
    expect(at("web#1")).toMatchObject({ on: "anna and bruno", what: "have to review it" });
  });
  test("a thread that is still open is there, also when its pull request is merged", () => {
    const { s, at } = board(pull("web#1", { ...base, author: "me", state: "MERGED" }));
    const { id } = s.first.addRun({ kind: "work", on: null, pr: "web#1", title: "Work", brief: "Work", state: "reported", thread: "t1" });
    expect(at(`run:${id}`)).toMatchObject({ group: "Agents", who: ["me"], what: "Agent is done, and its thread is still open" });
    s.first.updateRun(id, { settled: ago(0) });
    expect(at(`run:${id}`)).toEqual({});
  });
});

describe("by person", () => {
  test("what several people can move on is there once, and everybody is", () => {
    const names = ["anna", "bruno", "carla", "dario", "elena", "fabio", "golf", "hotel"];
    const { s } = board(
      ...names.map((author, i) => pull(`web#${i + 1}`, { ...base, author, draft: true })),
      pull("web#20", { ...base, author: "carla", requested: ["anna", "bruno"] }),
      pull("web#21", { ...base, author: "carla", requested: ["anna", "me"] }),
      pull("web#22", { ...base, author: "carla" }),
    );
    s.setTeam(["me", ...names]);
    const { going } = s.first.model().work();
    const rows = rowsOf(going, "me");
    const keys = rows.flatMap((r) => r.own.map((w) => w.key));
    expect([...keys].sort()).toEqual(going.map((w) => w.key).sort());
    expect(rows.map((r) => r.who).slice(0, 3)).toEqual(["me", "nobody", "several"]);
    expect(
      rows
        .map((r) => r.who)
        .slice(3)
        .sort(),
    ).toEqual(names);
    expect(rows.find((r) => r.who === "several")?.own.map((w) => w.key)).toEqual(["web#20"]);
    // Under one person's name is all that they have a part in.
    const hers = going.filter((w) => w.who.includes("anna"));
    expect(
      rowsOf(hers, "me", "anna")[0]
        ?.own.map((w) => w.key)
        .sort(),
    ).toEqual(["web#1", "web#20", "web#21"]);
  });
});
