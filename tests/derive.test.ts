import { expect, test } from "bun:test";
import { derive, excerpt, liftTime, shortTitle, warning } from "../src/server/derive";
import { Model } from "../src/shared/logic";
import type { Pull } from "../src/shared/types";
import { issue, LIMITED, pull, store } from "./helpers";

const get = (raws: Parameters<typeof derive>[0], k: string) => derive(raws).items.find((i) => i.key === k) as Pull;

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
test("an issue with sub-issues becomes a plan without any setup", () => {
  const d = derive([issue("web#1", { title: "[Epic] New shop roadmap", subs: 3 }), issue("web#2", { parent: "web#1" })]);
  expect(d.plans.find((p) => p.id === "web-1")).toMatchObject({ name: "New shop", code: "NS", road: true, root: "web#1" });
  expect(d.items.map((i) => [i.key, i.plan])).toEqual([["web#2", "web-1"]]);
});
test("parents that point at each other don't hang", () => {
  expect(derive([issue("web#1", { parent: "web#2" }), issue("web#2", { parent: "web#1" })]).items).toHaveLength(2);
});
test("an old open blocker still blocks", () => {
  const s = store(
    issue("admin#146", { subs: 1 }),
    issue("admin#1", { parent: "admin#146", blockedBy: ["web#9"] }),
    issue("web#9", { updated: "2020-01-01T00:00:00Z" }),
  );
  const m = new Model(s.world());
  expect(m.state(m.issue("admin#1") as never)).toBe("blocked");
});
test("CodeRabbit's states", () => {
  const r = (rabbit: Parameters<typeof pull>[1] extends infer T ? (NonNullable<T> extends { rabbit?: infer R } ? R : never) : never) =>
    get([pull("web#1", { rabbit })], "web#1").rabbit;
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
  expect(excerpt("# Title\n\n<!-- x -->\nCloses #3\n\nThis changes how the menu is drawn. And more.")).toBe(
    "This changes how the menu is drawn.",
  );
  expect(warning("> [!CAUTION]\n> Might break things\n> badly\n\nok")).toBe("Might break things badly");
});
