import { expect, spyOn, test } from "bun:test";
import { issue, store } from "./helpers";

test("a plan works out shared depths once and keeps its travel order", () => {
  const layers = Array.from({ length: 12 }, (_, i) => [`web#${2 * i + 1}`, `web#${2 * i + 2}`]);
  const m = store(
    issue("admin#146"),
    ...layers.flatMap((keys, i) => keys.map((k) => issue(k, { parent: "admin#146", blockedBy: layers[i - 1] }))).reverse(),
  ).first.model();
  const blockers = spyOn(m, "blockers");
  const line = m.line("people");
  expect(line.map((s) => [s.issue.key, s.state, s.depth])).toEqual(
    layers.flatMap((keys, i) => [...keys].reverse().map((k) => [k, i === 0 ? "ready" : "blocked", i])),
  );
  // Each stop looks at its blockers to find its state. Depth needs only one more look per issue.
  expect(blockers.mock.calls.length).toBeLessThanOrEqual(2 * line.length);
});

test("a cycle has stable depths whichever plan is read first", () => {
  const s = store(
    issue("admin#146"),
    issue("admin#235"),
    issue("web#1", { parent: "admin#146", blockedBy: ["web#2"] }),
    issue("web#2", { parent: "admin#235", blockedBy: ["web#1"] }),
    issue("web#3", { parent: "admin#146", blockedBy: ["web#1"] }),
  );
  const read = (a: string, b: string) => {
    const m = s.first.model();
    return Object.fromEntries([...m.line(a), ...m.line(b)].map((s) => [s.issue.key, s.depth]));
  };
  const depths = read("people", "assoc");
  expect(depths).toEqual({ "web#1": 2, "web#2": 1, "web#3": 3 });
  expect(read("assoc", "people")).toEqual(depths);
});
