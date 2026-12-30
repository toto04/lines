import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { followTick } from "../src/server/follow";
import type { Person } from "../src/server/person";
import { Store } from "../src/server/store";
import type { AutoReviews, Run } from "../src/shared/types";
import { dispatcher, pull, SETTINGS, store } from "./helpers";

type P = NonNullable<Parameters<typeof pull>[1]>;
const now = () => new Date().toISOString();
let clock: number;
let s: Store;
let my: Person;
let version: string;
let pulls: Map<string, P>;
/** Minutes go by, GitHub is read, and the machine asks for work. */
function look(min = 0, on = true) {
  clock += min * 60_000;
  setSystemTime(clock);
  s.saveRaw([...pulls].map(([k, o]) => pull(k, o)));
  s.sync = { at: now(), error: null, busy: false };
  if (on) for (const p of s.everybody()) p.heard(version, clock);
  for (const p of s.everybody()) followTick(p);
}
function put(k: string, o: P = {}) {
  const was = pulls.get(k) ?? { author: "anna", created: now(), head: "a1", reviews: [] };
  // Asking is an event of its own, and GitHub keeps those that were answered or taken back.
  const asks = [...(was.asks ?? []), ...(o.requested ?? []).map((login) => ({ login, at: now() }))];
  pulls.set(k, { ...was, updated: now(), asks, ...o });
}
const auto = (p = my) =>
  p
    .runs()
    .filter((r) => r.auto)
    .reverse();
const on = (p = my) => auto(p).map((r) => r.on);
const run = (k: string) => auto().find((r) => r.on === k) as Run;
/** Its agent has started. In a repo where none ever has, a second one waits for that. */
const starts = (k: string) => {
  const { id } = auto().findLast((r) => r.on === k) as Run;
  my.updateRun(id, { state: "working", thread: `th-${id}` });
};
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
  version = "5";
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
    // The events are about the person, so the old one has the new login now.
    const asks = pulls.get("a#1")?.asks?.map((a) => ({ ...a, login: "renamed" }));
    put("a#1", { requested: ["renamed"], asks });
    look(3);
    expect(auto()).toHaveLength(1);
  });

  test("nor does one that GitHub's copy shows before Lines knows about it", () => {
    begin("team");
    put("a#1", { requested: ["me"] });
    look(3);
    my.updateRun(run("a#1").id, { state: "cancelled" });
    s.setTeam(["renamed", "anna", "bruno"]);
    const asks = pulls.get("a#1")?.asks?.map((a) => ({ ...a, login: "renamed" }));
    put("a#1", { requested: ["renamed"], asks });
    look(30);
    s.renamed(my.id, "renamed");
    look(30);
    expect(on()).toEqual(["a#1"]);
  });

  test("their own pull request isn't somebody else's while Lines has their old login", () => {
    const anna = s.addUser("anna");
    dispatcher(s, "5", anna);
    look();
    anna.chooseReviews("team");
    look(1);
    s.setTeam(["me", "renamed", "bruno"]);
    put("a#1", { author: "renamed" });
    look(30);
    s.renamed(anna.id, "renamed");
    look(30);
    expect(on(anna)).toEqual([]);
    put("a#2", { author: "bruno" });
    look(3);
    expect(on(anna)).toEqual(["a#2"]);
  });

  test("whoever is asked again has still reviewed it", () => {
    s.saveRaw([pull("a#1", { author: "anna", requested: ["me"], reviews: [review("me", "a0"), review("me", "a1")] })]);
    const [p] = my.model().pulls;
    expect(p?.reviews.map((r) => [r.by, r.commit])).toEqual([["me", "a1"]]);
  });

  test("one that never began wasn't the start, and it waits until the machine finds the repo", () => {
    begin("asked");
    put("a#1", { requested: ["me"] });
    look(3);
    my.updateRun(run("a#1").id, { state: "failed", error: "Clone it first" });
    look(30);
    expect(auto()).toHaveLength(1);
    const { id } = my.addRun({ kind: "review", on: "a#9", pr: "a#9", title: "By hand", brief: "Look" });
    my.updateRun(id, { state: "working", thread: "th" });
    look(3);
    expect(on()).toEqual(["a#1", "a#1"]);
  });

  test("Lines can restart in between", () => {
    const dir = mkdtempSync(join(tmpdir(), "lines-reviews-"));
    try {
      s = new Store(join(dir, "lines.db"), SETTINGS);
      s.setTeam(["me", "anna", "bruno"]);
      my = s.first;
      dispatcher(s, "5");
      begin("asked");
      put("a#1", { requested: ["me"] });
      look(3);
      my.updateRun(run("a#1").id, { state: "cancelled" });
      s.db.close();
      s = new Store(join(dir, "lines.db"), SETTINGS);
      s.setTeam(["me", "anna", "bruno"]);
      my = s.first;
      look(30);
      expect(auto()).toHaveLength(1);
      expect(my.reviews?.mode).toBe("asked");
      s.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("one that the machine hasn't taken yet", () => {
  test.each<[string, () => void, () => void]>([
    ["becomes a draft", () => put("a#1", { draft: true }), () => put("a#1", { draft: false })],
    ["gets conflicts", () => put("a#1", { conflicts: true }), () => put("a#1", { conflicts: false })],
    ["isn't asked for any more", () => put("a#1", { requested: [] }), () => put("a#1", { requested: ["me"] })],
    [
      "was reviewed by hand",
      () => put("a#1", { requested: [], reviews: [review("me", "a1")] }),
      () => put("a#1", { head: "a2", requested: ["me"] }),
    ],
  ])("is taken back when it %s, and that wasn't its start", (_, away, back) => {
    begin("asked");
    put("a#1", { requested: ["me"] });
    look(3);
    expect(run("a#1").state).toBe("queued");
    away();
    look(3);
    expect(auto().map((r) => [r.state, r.seen])).toEqual([["cancelled", true]]);
    back();
    look(3);
    expect(auto().map((r) => r.state)).toEqual(["cancelled", "queued"]);
  });

  test("stays while somebody pushes, and one that the machine has stays too", () => {
    begin("asked");
    put("a#1", { requested: ["me"] });
    look(3);
    put("a#1", { head: "a2" });
    look(1);
    expect(run("a#1").state).toBe("queued");
    my.attempt(run("a#1").id);
    put("a#1", { draft: true });
    look(3);
    expect(auto().map((r) => r.state)).toEqual(["queued"]);
  });

  test("goes with the setting", () => {
    begin("asked");
    put("a#1", { requested: ["me"] });
    look(3);
    my.chooseReviews("off");
    look();
    expect(auto().map((r) => r.state)).toEqual(["cancelled"]);
    expect(my.reviews).toBeNull();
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

describe("in a repo that the machine", () => {
  const fail = (r = auto().at(-1) as Run) => my.updateRun(r.id, { state: "failed", error: "Could not resolve host" });
  /** The minutes after which another one starts, if each one fails right away. */
  function tries(minutes: number, step = 1): number[] {
    const at: number[] = [];
    for (let min = step; min <= minutes; min += step) {
      look(step);
      if (auto().at(-1)?.state !== "queued") continue;
      at.push(min);
      fail();
    }
    return at;
  }

  test("doesn't have, none starts, and it isn't over: it does once the repo is there", () => {
    version = "8";
    my.hasRepos(["app"]);
    begin("team");
    put("web#1");
    put("app#1");
    look(30);
    expect(on()).toEqual(["app#1"]);
    expect([my.model().reviewsNotHere("team"), my.model().reviewsNotHere("asked"), my.model().reviewsNotHere("off")]).toEqual([
      ["web"],
      [],
      [],
    ]);
    my.hasRepos(["app", "Web"]);
    look();
    expect(on()).toEqual(["app#1", "web#1"]);
    expect(my.model().reviewsNotHere("team")).toEqual([]);
  });

  test("doesn't have any more, one that waits is taken back", () => {
    version = "8";
    my.hasRepos(["web"]);
    begin("team");
    put("web#1");
    look(3);
    my.hasRepos([]);
    look(1);
    expect(auto().map((r) => r.state)).toEqual(["cancelled"]);
    my.hasRepos(["web"]);
    look();
    expect(auto().map((r) => r.state)).toEqual(["cancelled", "queued"]);
  });

  test("has, a start that failed is tried again, later each time, and the others get their turn", () => {
    version = "8";
    my.hasRepos(["web"]);
    begin("team");
    put("web#1");
    look(2);
    clock += 1000;
    setSystemTime(clock);
    put("web#2");
    fail();
    expect(tries(200)).toEqual([5, 10, 20, 40, 80, 160]);
    expect(on().slice(0, 4)).toEqual(["web#1", "web#2", "web#1", "web#2"]);
    // Only the last try of each is news.
    expect(auto().filter((r) => !r.seen)).toHaveLength(2);
    // It never takes longer than six hours, and one that starts ends it.
    tries(3000, 30);
    const last = tries(1440, 30);
    expect(last.slice(1).map((min, i) => min - (last[i] as number))).toEqual([360, 360, 360]);
    look(6 * 60);
    starts(on().at(-1) as string);
    look(3);
    expect(on().slice(-2).sort()).toEqual(["web#1", "web#2"]);
    expect(
      auto()
        .slice(-2)
        .map((r) => r.state)
        .sort(),
    ).toEqual(["queued", "working"]);
  });

  test("hasn't told about, but where an agent has worked before, too", () => {
    begin("team");
    put("web#1");
    look(3);
    starts("web#1");
    my.updateRun(run("web#1").id, { state: "reported" });
    put("web#2");
    look(3);
    fail();
    look(4);
    expect(auto()).toHaveLength(2);
    look(1);
    expect(on()).toEqual(["web#1", "web#2", "web#2"]);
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
