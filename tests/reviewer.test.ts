import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { followTick, stillAsks } from "../src/server/follow";
import type { Person } from "../src/server/person";
import type { Store } from "../src/server/store";
import type { Run } from "../src/shared/types";
import { dispatcher, pull, store } from "./helpers";

type P = NonNullable<Parameters<typeof pull>[1]>;
const now = () => new Date().toISOString();
let clock: number;
let s: Store;
let my: Person;
let pulls: Map<string, P>;
let version: string;
/** Minutes go by, GitHub is read, and the machine asks for work. */
function look(min = 0) {
  clock += min * 60_000;
  setSystemTime(clock);
  s.saveRaw([...pulls].map(([k, o]) => pull(k, o)));
  s.sync = { at: now(), error: null, busy: false };
  my.heard(version, clock);
  followTick(my);
}
function put(k: string, o: P = {}) {
  const was = pulls.get(k) ?? { author: "me", created: now(), head: "a1", reviews: [] };
  // Asking is an event of its own, and GitHub keeps those that were answered or taken back.
  const asks = [...(was.asks ?? []), ...(o.requested ?? []).map((login) => ({ login, at: now() }))];
  pulls.set(k, { ...was, updated: now(), asks, ...o });
}
const jobs = () =>
  my
    .runs()
    .filter((r) => r.kind === "ask-review")
    .reverse();
const asked = () => jobs().map((r) => `${r.on} ${r.brief}`);
const review = (login: string, commit = "a1") => ({
  ...{ author: { login }, state: "COMMENTED", submittedAt: now(), url: "https://github.com/review", commit: { oid: commit } },
});
/** What the page says about a pull request of the user. */
const says = (k: string) => {
  const m = my.model();
  const p = m.pull(k);
  if (!p) throw new Error(`No ${k}`);
  const { todo, wait } = m.duties("me");
  return [...todo, ...wait].filter((d) => d.key === k).map((d) => `${d.act} ${d.on ?? ""} ${d.why}`);
};
function begin(login: string | null = "anna") {
  look();
  my.chooseReviewer(login);
  look(1);
}
const fail = (r: Run, error: string, more: Partial<Run> = {}) => my.updateRun(r.id, { state: "failed", error, ...more });

beforeEach(() => {
  clock = Date.now();
  setSystemTime(clock);
  pulls = new Map();
  version = "9";
  s = store();
  s.setTeam(["me", "anna", "bruno"]);
  my = s.first;
  dispatcher(s, version);
});
afterEach(() => void setSystemTime());

describe("the choice", () => {
  test("is nobody by default, and then nobody is asked", () => {
    look();
    put("web#1");
    look(30);
    expect([my.reviewer, asked()]).toEqual([null, []]);
  });
  test("is somebody else on the team", () => {
    expect(() => my.chooseReviewer("me")).toThrow("their own");
    expect(() => my.chooseReviewer("mallory")).toThrow("team");
    expect(my.reviewer).toBeNull();
  });
  test("goes along when that person changes their login", () => {
    const anna = s.addUser("anna");
    begin();
    s.renamed(anna.id, "annette");
    expect(my.reviewer?.login).toBe("annette");
  });
});

describe("asks", () => {
  test("once it's ready and quiet, and once", () => {
    begin();
    put("web#1");
    look(1);
    expect(asked()).toEqual([]);
    expect(says("web#1")).toEqual(["wait anna will be asked for a review"]);
    look(1);
    expect(jobs()).toMatchObject([{ on: "web#1", brief: "anna", state: "queued", reviewRequest: { head: "a1", first: true } }]);
    look(30);
    expect(asked()).toEqual(["web#1 anna"]);
    my.updateRun((jobs()[0] as Run).id, { state: "reported" });
    put("web#1", { requested: ["anna"] });
    look(5);
    // Taken back by hand: that was a decision.
    put("web#1", { requested: [] });
    look(30);
    put("web#1", { head: "a2" });
    look(30);
    expect(asked()).toEqual(["web#1 anna"]);
    expect(says("web#1")).toEqual(["ask  no reviewer is set"]);
  });
  test("not with a draft, conflicts, failed checks or checks that still run", () => {
    begin();
    const not: [string, P, P][] = [
      ["a#1", { draft: true }, { draft: false }],
      ["b#1", { conflicts: true }, { conflicts: false }],
      ["c#1", { checks: "FAILURE" }, { checks: "SUCCESS" }],
      ["d#1", { checks: "PENDING" }, { checks: "SUCCESS" }],
    ];
    for (const [k, o] of not) put(k, o);
    look(10);
    expect(asked()).toEqual([]);
    for (const [k, , o] of not) put(k, o);
    look(3);
    expect(asked().sort()).toEqual(["a#1 anna", "b#1 anna", "c#1 anna", "d#1 anna"]);
  });
  test("only for pull requests of the user's own", () => {
    begin();
    put("a#1", { author: "bruno" });
    put("b#1", { author: "dependabot" });
    look(30);
    expect(asked()).toEqual([]);
  });
  test("not if anybody was asked or has reviewed", () => {
    begin();
    put("a#1", { requested: ["bruno"] });
    put("b#1", { reviews: [review("bruno")] });
    put("c#1", { requested: ["bruno"] });
    look(1);
    put("c#1", { requested: [] });
    look(30);
    expect(asked()).toEqual([]);
  });
  test("not for what was open before, also with somebody else later", () => {
    put("a#1");
    look(1);
    begin();
    put("b#1", { draft: true });
    look(30);
    my.chooseReviewer("bruno");
    put("a#1", { head: "a2" });
    put("b#1", { draft: false });
    look(3);
    expect(asked()).toEqual(["b#1 bruno"]);
  });
  test("choosing nobody ends it, and choosing again starts from there", () => {
    begin();
    put("a#1");
    my.chooseReviewer(null);
    look(30);
    my.chooseReviewer("anna");
    look(30);
    expect(asked()).toEqual([]);
  });
  test("not with a machine that is too old", () => {
    version = "7";
    begin();
    put("a#1");
    look(30);
    expect([asked(), says("a#1")]).toEqual([[], ["ask  no reviewer is set"]]);
    version = "9";
    look();
    look(1);
    expect(asked()).toEqual(["a#1 anna"]);
  });
  test("not while an agent of the user is on it, or on the issue it closes", () => {
    begin();
    const agent = my.addRun({ kind: "look-after", on: "a#1", title: "", brief: "" });
    my.updateRun(agent.id, { state: "working", thread: "th" });
    put("a#1");
    look(30);
    expect(asked()).toEqual([]);
    clock += 1000;
    setSystemTime(clock);
    my.updateRun(agent.id, { state: "reported" });
    // The copy of GitHub is older than the agent's last word.
    followTick(my);
    expect(asked()).toEqual([]);
    look(1);
    expect(asked()).toEqual(["a#1 anna"]);
  });
});

describe("an agent whose pull request nobody can tell yet", () => {
  const agent = (kind: "work" | "custom" | "look-after", on: string | null) => {
    const r = my.addRun({ kind, on, title: "", brief: "" });
    return my.updateRun(r.id, { state: "working", thread: `th-${r.id}` });
  };
  test("holds back what was opened in that repo since it started, until it's done", () => {
    for (const kind of ["work", "custom"] as const) {
      begin();
      const r = agent(kind, "a#7");
      look(1);
      put(`a#${kind.length}`);
      put(`b#${kind.length}`);
      look(30);
      expect(asked()).not.toContain(`a#${kind.length} anna`);
      expect(asked()).toContain(`b#${kind.length} anna`);
      my.updateRun(r.id, { state: "reported" });
      look(1);
      expect(asked()).toContain(`a#${kind.length} anna`);
    }
  });
  test("holds nothing back while it asks the user something", () => {
    for (const how of [{ state: "question" }, { waiting: true }] as const) {
      begin();
      const r = agent("work", "a#7");
      const k = `a#${jobs().length + 1}`;
      look(1);
      put(k);
      look(5);
      expect(asked()).not.toContain(`${k} anna`);
      my.updateRun(r.id, how);
      look(1);
      expect(asked()).toContain(`${k} anna`);
      my.updateRun(r.id, { state: "reported", waiting: false });
    }
  });
  test("doesn't hold back what it can't have opened", () => {
    begin();
    const done = agent("work", "a#7");
    my.updateRun(done.id, { state: "reported", pr: "a#2" });
    put("a#1");
    look(1);
    // It started later, and the others are on something that is known.
    agent("work", "a#8");
    agent("custom", null);
    agent("look-after", "a#3");
    look(1);
    put("a#2");
    look(30);
    expect(asked().sort()).toEqual(["a#1 anna", "a#2 anna"]);
  });
});

describe("a request that waits", () => {
  test("goes nowhere once it isn't true any more", () => {
    const changes: Record<string, () => void> = {
      "a new commit": () => put("a#1", { head: "a2" }),
      "somebody was asked": () => put("a#1", { requested: ["bruno"] }),
      "somebody has reviewed": () => put("a#1", { reviews: [review("bruno")] }),
      "it's a draft again": () => put("a#1", { draft: true }),
      "the user chose somebody else": () => my.chooseReviewer("bruno"),
      "they left": () => s.setTeam(["me", "bruno"]),
      "the user chose nobody": () => my.chooseReviewer(null),
    };
    begin();
    put("a#1");
    look(3);
    const job = jobs()[0] as Run;
    expect(stillAsks(my.model(), job)).toBe(true);
    const before = structuredClone(pulls);
    for (const [what, change] of Object.entries(changes)) {
      change();
      s.saveRaw([...pulls].map(([k, o]) => pull(k, o)));
      expect([what, stillAsks(my.model(), job)]).toEqual([what, false]);
      // Choosing somebody again after nobody is a new start, so there is no way back from that one.
      if (!my.reviewer) break;
      pulls = structuredClone(before);
      s.setTeam(["me", "anna", "bruno"]);
      my.chooseReviewer("anna");
      s.saveRaw([...pulls].map(([k, o]) => pull(k, o)));
      expect([what, stillAsks(my.model(), job)]).toEqual([what, true]);
    }
  });
  test("that never went out doesn't count: the machine was disconnected, or the pull request closed and opened again", () => {
    begin();
    put("a#1");
    look(3);
    my.stopAll();
    expect(jobs()).toMatchObject([{ state: "cancelled", seen: true }]);
    look(3);
    expect(jobs()).toMatchObject([{ state: "cancelled" }, { state: "queued", brief: "anna" }]);
    put("a#1", { state: "CLOSED" });
    look(3);
    expect(jobs().filter((r) => r.state === "queued")).toEqual([]);
    put("a#1", { state: "OPEN" });
    look(10);
    expect(jobs().filter((r) => r.state === "queued")).toHaveLength(1);
  });
  test("that the user cancelled stays cancelled", () => {
    begin();
    put("a#1");
    look(3);
    my.cancelRun((jobs()[0] as Run).id);
    look(30);
    expect(asked()).toEqual(["a#1 anna"]);
  });
  test("that the machine gave back is made again from a newer copy of GitHub, later each time", () => {
    begin();
    put("a#1");
    look(2);
    const at: number[] = [];
    for (let min = 0; min < 40; min++) {
      const open = jobs().find((r) => r.state === "queued");
      if (open) {
        at.push(min);
        my.updateRun(open.id, { state: "cancelled", seen: true, reviewRequest: "discarded" });
        followTick(my);
        expect(jobs().filter((r) => r.state === "queued")).toEqual([]);
      }
      look(1);
    }
    expect(at).toEqual([0, 2, 6, 14, 30]);
  });
});

describe("why nobody was asked", () => {
  test("the machine is off", () => {
    begin();
    put("a#1");
    look(1);
    clock += 60 * 60_000;
    setSystemTime(clock);
    expect(says("a#1")).toEqual([`wait anna will be asked for a review once ${my.model().w.box} is back`]);
  });
  test("they can't review there, it didn't work, or nobody can tell", () => {
    begin();
    const cases: [string, string, Partial<Run>, string][] = [
      ["a#1", "Reviews may only be requested from collaborators.", {}, "anna can’t review in this repo"],
      ["b#1", "HTTP 403", {}, "anna couldn’t be asked"],
      ["c#1", "HTTP 502", { unsure: true }, "Lines couldn’t tell if anna was asked"],
    ];
    for (const [k] of cases) put(k);
    look(2);
    for (const [k, error, more] of cases) fail(jobs().find((r) => r.on === k) as Run, error, more);
    look(30);
    expect(asked()).toHaveLength(3);
    for (const [k, , , why] of cases) expect([k, ...says(k).filter((t) => t.startsWith("ask"))]).toEqual([k, `ask  ${why}`]);
  });
  test("they left the team", () => {
    begin();
    s.setTeam(["me", "bruno"]);
    put("a#1");
    look(30);
    expect([asked(), says("a#1")]).toEqual([[], ["ask  anna, your default reviewer, isn’t on the team any more"]]);
  });
});
