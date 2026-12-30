import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { followTick } from "../src/server/follow";
import type { Person } from "../src/server/person";
import type { Store } from "../src/server/store";
import type { AutoReviews, Run } from "../src/shared/types";
import { dispatcher, pull, store } from "./helpers";

type P = NonNullable<Parameters<typeof pull>[1]>;
const now = () => new Date().toISOString();
let clock: number;
let s: Store;
let my: Person;
let pulls: Map<string, P>;
/** Minutes go by, GitHub is read, and the machine asks for work. */
function look(min = 0, on = true) {
  clock += min * 60_000;
  setSystemTime(clock);
  s.saveRaw([...pulls].map(([k, o]) => pull(k, o)));
  s.sync = { at: now(), error: null, busy: false };
  if (on) for (const p of s.everybody()) p.heard("5", clock);
  for (const p of s.everybody()) followTick(p);
}
function put(k: string, o: P = {}) {
  const was = pulls.get(k) ?? { author: "anna", created: now(), head: "a1", reviews: [] };
  pulls.set(k, { ...was, updated: now(), ...o });
}
const auto = (p = my) =>
  p
    .runs()
    .filter((r) => r.auto)
    .reverse();
const on = (p = my) => auto(p).map((r) => r.on);
const run = (k: string) => auto().find((r) => r.on === k) as Run;
/** Its agent has started. In a repo where none ever has, a second one waits for that. */
const starts = (k: string) => my.updateRun(run(k).id, { state: "working", thread: `th-${run(k).id}` });
const review = (login: string, commit: string) => ({
  ...{ author: { login }, state: "COMMENTED", submittedAt: now(), url: "https://github.com/review", commit: { oid: commit } },
});
function begin(mode: AutoReviews) {
  look();
  my.chooseReviews(mode);
  look(1);
}

beforeEach(() => {
  clock = Date.now();
  setSystemTime(clock);
  pulls = new Map();
  s = store();
  s.setTeam(["me", "anna", "bruno"]);
  my = s.first;
  dispatcher(s, "5");
});
afterEach(() => void setSystemTime());

describe("what starts by itself", () => {
  test("nothing, unless somebody chooses it", () => {
    begin("off");
    put("web#1", { requested: ["me"] });
    look(30);
    expect([my.runs(), my.reviews]).toEqual([[], null]);
  });

  test("when asked: only what they are asked for, with the reason, and it stays with it", () => {
    begin("asked");
    put("web#1", { requested: ["bruno"] });
    put("app#1", { requested: ["me"] });
    look(3);
    expect(auto()).toMatchObject([{ on: "app#1", pr: "app#1", kind: "review", auto: "asked", follow: { as: "reviewer", sha: "a1" } }]);
  });

  test("every pull request by the rest of the team: none by oneself, a bot or anybody else, and none from a fork", () => {
    begin("team");
    put("a#1", { author: "me" });
    put("b#1", { author: "dependabot" });
    put("c#1", { author: "mallory", fork: true });
    put("d#1", { author: "anna", fork: true });
    put("e#1", { author: "bruno" });
    look(3);
    expect(auto().map((r) => [r.on, r.auto])).toEqual([["e#1", "ready"]]);
  });

  test("being asked doesn't let one from outside in", () => {
    begin("asked");
    put("a#1", { author: "mallory", requested: ["me"] });
    put("b#1", { author: "anna", fork: true, requested: ["me"] });
    look(30);
    expect(auto()).toEqual([]);
  });
});

describe("when it's ready", () => {
  test("no draft, no conflicts and no failed checks", () => {
    begin("team");
    const not: [string, P, P][] = [
      ["a#1", { draft: true }, { draft: false }],
      ["b#1", { conflicts: true }, { conflicts: false }],
      ["c#1", { checks: "FAILURE" }, { checks: "SUCCESS" }],
    ];
    for (const [k, o] of not) put(k, o);
    look(30);
    expect(auto()).toEqual([]);
    for (const [k, , o] of not) put(k, o);
    look(3);
    expect(on().sort()).toEqual(["a#1", "b#1", "c#1"]);
  });

  test("two minutes after the last change, and up to twenty for checks and CodeRabbit", () => {
    begin("team");
    put("a#1");
    put("b#1", { checks: "PENDING" });
    look(1);
    expect(on()).toEqual([]);
    look(1);
    expect(on()).toEqual(["a#1"]);
    look(17);
    expect(on()).toEqual(["a#1"]);
    look(1);
    expect(on()).toEqual(["a#1", "b#1"]);
  });

  test("while GitHub doesn't answer nothing counts as quiet", () => {
    begin("team");
    put("a#1");
    look(1);
    setSystemTime(clock + 60 * 60_000);
    my.heard("5", Date.now());
    followTick(my);
    expect(on()).toEqual([]);
  });
});

describe("what was there before", () => {
  test("doesn't start, also after new commits, until somebody asks", () => {
    put("a#1");
    put("b#1", { requested: ["me"] });
    begin("team");
    look(30);
    put("a#1", { head: "a2" });
    look(3);
    expect(on()).toEqual([]);
    put("a#1", { requested: ["me"] });
    put("b#1", { requested: [] });
    look(3);
    expect(auto().map((r) => [r.on, r.auto])).toEqual([["a#1", "asked"]]);
    put("b#1", { requested: ["me"] });
    look(3);
    expect(on()).toEqual(["a#1", "b#1"]);
  });

  test("starts if it only becomes ready afterwards", () => {
    put("a#1", { draft: true });
    begin("team");
    put("a#1", { draft: false });
    look(3);
    expect(on()).toEqual(["a#1"]);
  });

  test("off and on again is a new beginning, and the other choice isn't one for a request that waits", () => {
    begin("asked");
    put("a#1", { requested: ["me"] });
    look(1);
    my.chooseReviews("team");
    look(2);
    expect(on()).toEqual(["a#1"]);
    put("b#1");
    look(1);
    my.chooseReviews("off");
    my.chooseReviews("team");
    look(30);
    expect(on()).toEqual(["a#1"]);
  });
});

describe("one start for each pull request", () => {
  test("a cancelled one stays away until somebody asks", () => {
    begin("team");
    put("a#1");
    look(3);
    starts("a#1");
    my.updateRun(run("a#1").id, { state: "cancelled" });
    put("a#1", { head: "a2" });
    look(30);
    expect(auto()).toHaveLength(1);
    put("a#1", { requested: ["me"] });
    look(3);
    expect(auto().map((r) => r.auto)).toEqual(["ready", "asked"]);
  });

  test("one that was asked for and cancelled waits for a new request, not for the next read", () => {
    begin("asked");
    put("a#1", { requested: ["me"] });
    look(3);
    my.updateRun(run("a#1").id, { state: "cancelled" });
    look(30);
    expect(auto()).toHaveLength(1);
    // They review it by hand and are asked again, all between two reads.
    put("a#1", { head: "a2", reviews: [review("me", "a1")], requested: ["me"] });
    look(3);
    expect(auto()).toHaveLength(2);
  });

  test("none if they have an agent on it already, or have reviewed the newest commit", () => {
    begin("team");
    put("a#1");
    put("b#1", { reviews: [review("me", "a1")] });
    look(1);
    my.addRun({ kind: "review", on: "a#1", pr: "a#1", title: "By hand", brief: "Look" });
    look(30);
    expect(auto()).toEqual([]);
    put("b#1", { head: "a2" });
    look(3);
    expect(on()).toEqual(["b#1"]);
  });

  test("a rename doesn't start another one, also while GitHub's copy has the old login", () => {
    begin("asked");
    put("a#1", { requested: ["me"] });
    look(3);
    my.updateRun(run("a#1").id, { state: "cancelled" });
    s.renamed(my.id, "renamed");
    s.setTeam(["renamed", "anna", "bruno"]);
    expect(my.login).toBe("renamed");
    look(3);
    put("a#1", { requested: ["renamed"] });
    look(3);
    expect(auto()).toHaveLength(1);
  });
});

describe("how many", () => {
  test("three at once, the oldest first, and those by hand count", () => {
    begin("team");
    for (const r of ["a", "b", "c", "d"]) {
      clock += 1000;
      setSystemTime(clock);
      put(`${r}#1`);
    }
    my.addRun({ kind: "review", on: "z#1", pr: "z#1", title: "By hand", brief: "Look" });
    look(3);
    look(3);
    expect(on()).toEqual(["a#1", "b#1"]);
    starts("a#1");
    look(3);
    expect(on()).toHaveLength(2);
    // One that waits for news leaves room.
    my.updateRun(run("a#1").id, { state: "watching" });
    look(3);
    expect(on()).toEqual(["a#1", "b#1", "c#1"]);
  });

  test("none while the machine is off, and none for what is closed by then", () => {
    begin("team");
    put("a#1");
    put("b#1");
    look(30, false);
    expect(on()).toEqual([]);
    put("a#1", { state: "MERGED" });
    look(3);
    expect(on()).toEqual(["b#1"]);
  });

  test("in a repo where no agent has started yet, one goes first", () => {
    begin("team");
    put("a#1");
    put("a#2");
    look(3);
    look(3);
    expect(on()).toHaveLength(1);
    const [first] = auto() as [Run];
    my.updateRun(first.id, { state: "failed", error: "Clone it first" });
    look(30);
    expect(on()).toHaveLength(1);
    // The user starts one by hand, and that one finds the repo.
    const { id } = my.addRun({ kind: "review", on: first.on, pr: first.on, title: "By hand", brief: "Look" });
    look(3);
    expect(on()).toHaveLength(1);
    my.updateRun(id, { state: "working", thread: "th" });
    look(3);
    expect(on().sort()).toEqual(["a#1", "a#2"]);
  });
});

test("each has their own choice, and it's gone with them", () => {
  const anna = s.addUser("anna");
  dispatcher(s, "5", anna);
  begin("team");
  put("a#1", { author: "bruno" });
  look(3);
  expect([on(), on(anna), anna.reviews]).toEqual([["a#1"], [], null]);
  anna.chooseReviews("team");
  s.leave(anna.id, "left");
  expect([my.reviews?.mode, anna.reviews]).toEqual(["team", null]);
});
