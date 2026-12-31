import { describe, expect, test } from "bun:test";
import { afterIn, derive, excerpt, liftTime, shortTitle, warning } from "../src/server/derive";
import { Model } from "../src/shared/logic";
import type { Pull } from "../src/shared/types";
import { issue, LAYOUT, LIMITED, ORG, pull, store } from "./helpers";

const get = (raws: Parameters<typeof derive>[0], k: string) =>
  derive(raws, { org: ORG, layout: LAYOUT }).items.find((i) => i.key === k) as Pull;

test("a pull request goes to the plan of the issue it closes, then to its scope, mentions and repo", () => {
  const raws = [
    issue("admin#146", { subs: 4 }),
    issue("admin#150", { parent: "admin#146" }),
    issue("admin#151", { parent: "admin#150" }),
    pull("backend#1", { closes: ["admin#151"], title: "feat(groups): x" }),
    pull("backend#2", { title: "fix(groups): x" }),
    pull("backend#3", { body: "See admin#150" }),
    pull("backend#4"),
    pull("web#5", { author: "dependabot" }),
  ];
  expect(["backend#1", "backend#2", "backend#3", "backend#4", "web#5"].map((k) => [get(raws, k).plan, get(raws, k).via])).toEqual([
    ["people", "closes"],
    ["groups", "scope"],
    ["people", "mentions"],
    ["platform", "repo"],
    ["deps", "deps"],
  ]);
});
test("a cancelled check doesn't count when another run of it went on", () => {
  const checks = (runs: [string, string?][], state = "FAILURE") => get([pull("web#1", { checks: state, runs })], "web#1").checks;
  const ok: [string, string] = ["Lint", "SUCCESS"];
  expect(checks([ok, ["Preview", "CANCELLED"], ["Preview", "SUCCESS"]])).toBe("SUCCESS");
  expect(checks([ok, ["Preview", "SUCCESS"], ["Preview", "CANCELLED"], ["Docs", "SKIPPED"]])).toBe("SUCCESS");
  expect(checks([ok, ["Preview", "CANCELLED"], ["Preview"]])).toBe("PENDING");
  // Nothing took its place, or something else failed.
  expect(checks([ok, ["Preview", "CANCELLED"]])).toBe("FAILURE");
  expect(checks([ok, ["Preview", "CANCELLED"], ["Preview", "FAILURE"]])).toBe("FAILURE");
  expect(
    checks([
      ["Lint", "TIMED_OUT"],
      ["Preview", "CANCELLED"],
      ["Preview", "SUCCESS"],
    ]),
  ).toBe("FAILURE");
  // What failed may be further down than Lines reads.
  const many = Array.from({ length: 60 }, (_, i): [string, string] => [`c${i}`, "SUCCESS"]);
  expect(checks([["c1", "CANCELLED"], ...many])).toBe("FAILURE");
  expect(checks([])).toBe("FAILURE");
  expect(checks([ok, ["Preview"]], "PENDING")).toBe("PENDING");
});
test("an issue with sub-issues becomes a plan without any setup", () => {
  const d = derive([issue("web#1", { title: "[Epic] New shop roadmap", subs: 3 }), issue("web#2", { parent: "web#1" })], { org: ORG });
  expect(d.plans.find((p) => p.id === "web-1")).toMatchObject({ name: "New shop", code: "NS", road: true, root: "web#1" });
  expect(d.items.map((i) => [i.key, i.plan])).toEqual([["web#2", "web-1"]]);
});
test("parents that point at each other don't hang", () => {
  expect(derive([issue("web#1", { parent: "web#2" }), issue("web#2", { parent: "web#1" })], { org: ORG }).items).toHaveLength(2);
});
test("an old open blocker still blocks", () => {
  const s = store(
    issue("admin#146", { subs: 1 }),
    issue("admin#1", { parent: "admin#146", blockedBy: ["web#9"] }),
    issue("web#9", { updated: "2020-01-01T00:00:00Z" }),
  );
  const m = new Model(s.first.world());
  expect(m.state(m.issue("admin#1") as never)).toBe("blocked");
});
test("CodeRabbit's states", () => {
  const r = (rabbit: Parameters<typeof pull>[1] extends infer T ? (NonNullable<T> extends { rabbit?: infer R } ? R : never) : never) =>
    get([pull("web#1", { rabbit }), pull("web#2", { rabbit: { title: "Finished" } })], "web#1").rabbit;
  expect(r({ title: "Finished" })).toMatchObject({ state: "clean", open: 0, stale: false });
  expect(r({ title: "Finished", open: 2, resolved: 1 })).toMatchObject({ state: "found", open: 2, total: 3 });
  expect(r({ title: "Review paused", resolved: 1 })).toMatchObject({ state: "paused", stale: true });
  expect(r({ title: "Review skipped: manual review required" })).toMatchObject({ state: "skipped", stale: false });
  expect(r({ title: "Review in progress", status: "IN_PROGRESS" })?.state).toBe("running");
  expect(r({ title: "Review rate limited", comment: LIMITED, at: "2026-01-01T10:00:00Z" })).toMatchObject({
    state: "limited",
    lifts: "2026-01-01T10:59:00.000Z",
  });
  expect(r({})?.state).toBe("none");
  expect(r({ title: "Finished", open: 1 })?.findings[0]).toMatchObject({ title: "Close the file.", severity: "major", line: 3 });
});
test("texts", () => {
  expect(liftTime("Next review available in **1 hour and 5 minutes**.", "2026-01-01T00:00:00Z")).toBe("2026-01-01T01:05:00.000Z");
  expect(liftTime("nothing here", "2026-01-01T00:00:00Z")).toBeNull();
  expect(shortTitle("feat(web)!: add a map")).toBe("Add a map");
  expect(excerpt(ORG, "# Title\n\n<!-- x -->\nCloses #3\n\nThis changes how the menu is drawn. And more.")).toBe(
    "This changes how the menu is drawn.",
  );
  expect(warning(ORG, "> [!CAUTION]\n> Might break things\n> badly\n\nok")).toBe("Might break things badly");
});

describe("what a to-do comes after, when only its text says so", () => {
  const after = (o: Partial<Record<"title" | "why" | "detail", string>>, gates: string[] = []) =>
    afterIn(ORG, { title: "Do it", why: "", detail: "", gates, ...o }, (k) => (k === "web#404" ? undefined : k));
  test("the ways agents write it", () => {
    expect(after({ detail: "After backend#1 is deployed:\n\n1. Do this" })).toEqual(["backend#1"]);
    expect(after({ detail: "Once https://github.com/Acme/web/pull/2 is merged and deployed, tag it." })).toEqual(["web#2"]);
    expect(after({ title: "Release 0.1.1 after polinet.cc#61 is live" })).toEqual(["polinet.cc#61"]);
    expect(after({ why: "Only when web#2 and admin#3 are merged" })).toEqual(["web#2", "admin#3"]);
    expect(after({ detail: "After merging backend#1, turn it on" })).toEqual(["backend#1"]);
    expect(after({ detail: "After `web#2` is deployed: go" })).toEqual(["web#2"]);
    expect(after({ detail: "After **[web#2](https://github.com/Acme/web/pull/2)** is merged, go" })).toEqual(["web#2"]);
    for (const detail of [
      "**After web#2 is merged:** go",
      "After [#2](https://github.com/Acme/web/pull/2) is merged, go",
      "After [this](https://github.com/Acme/web/pull/2/files#top) is merged, go",
      "After <https://github.com/Acme/web/pull/2> is merged, go",
      "#2 first.\nAfter web#2 is merged, go",
    ])
      expect([detail, after({ detail })]).toEqual([detail, ["web#2"]]);
    expect(after({ detail: "Once [the text](https://github.com/Acme/web/pull/2) is live, go" })).toEqual(["web#2"]);
    expect(after({ detail: "Once you’re back, wait until PR web#2 is finally in production." })).toEqual(["web#2"]);
  });
  test("what doesn't mean it", () => {
    expect(after({ detail: "Wait until web#2 is not deployed anywhere" })).toEqual([]);
    expect(after({ detail: "When web#2 isn’t merged by Monday, ask again" })).toEqual([]);
    expect(after({ detail: "Don't wait until web#2 is merged" })).toEqual([]);
    expect(after({ detail: "Do it now, not after merging web#2" })).toEqual([]);
    expect(after({ detail: "Merge web#2 right after: the policy says so until backend#1 changes" })).toEqual([]);
    expect(after({ detail: "The draft in admin#3 waits for this. It has been live for a while" })).toEqual([]);
    expect(after({ detail: "After updating the policy, merge web#2 and check that it is live" })).toEqual([]);
    // Only one of its steps.
    expect(after({ detail: "In this order:\n\n1. Publish the text\n2. After web#2 is merged, turn it on" })).toEqual([]);
    expect(after({ detail: "After web#404 is merged" })).toEqual([]);
    // What the agent said counts more.
    expect(after({ detail: "After web#2 is merged" }, ["web#2"])).toEqual([]);
  });
});

test("a request to a whole team isn't nobody, and names nobody either", () => {
  const p = pull("web#1", { author: "anna" });
  p.reviewRequests.nodes = [{ requestedReviewer: {} }];
  const m = store(p).first.model();
  expect(m.board().unasked).toMatchObject([{ key: "web#1", why: expect.stringContaining("only a team was asked") }]);
  const own = pull("web#2", { author: "me" });
  own.reviewRequests.nodes = [{ requestedReviewer: null }];
  expect(store(own).first.model().board().todo).toMatchObject([{ verb: "Ask for review", why: "only a team was asked" }]);
  expect(m.pull("web#1")?.requested).toEqual([]);
});
