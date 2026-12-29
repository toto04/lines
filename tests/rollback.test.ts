import { expect, test } from "bun:test";
import { rawKey } from "../src/server/raw";
import type { Store } from "../src/server/store";
import { issue, pull, store } from "./helpers";

const old = new Date(Date.now() - 2 * 864e5).toISOString();
const later = new Date(Date.now() - 864e5).toISOString();
const rows = (s: Store) =>
  Object.fromEntries(
    (s.db.query("SELECT key,json FROM gh").all() as { key: string; json: string }[]).map((r) => [r.key, JSON.parse(r.json)]),
  );
const titles = (s: Store) => Object.fromEntries(s.first.world().items.map((i) => [i.key, i.title]));
/** SQLite refuses this row, so the whole write is rolled back. */
const refuse = (s: Store, key: string) => {
  for (const on of ["INSERT", "UPDATE"])
    s.db.run(`CREATE TRIGGER no_${on} BEFORE ${on} ON gh WHEN NEW.key='${key}' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
};
const allow = (s: Store) => {
  for (const on of ["INSERT", "UPDATE"]) s.db.run(`DROP TRIGGER no_${on}`);
};

test("a write that SQLite rolls back leaves memory as it was, and works when it's tried again", () => {
  const s = store(issue("web#1", { title: "Before", updated: old }), issue("web#2", { title: "Second", updated: old }));
  const was = rows(s);
  const seen = titles(s);
  const next = [
    issue("web#1", { title: "After", updated: later }),
    issue("web#3", { title: "New", updated: later }),
    pull("web#4", { title: "feat: newer", updated: later }),
    issue("web#2", { title: "Refused", updated: later }),
  ];
  refuse(s, "web#2");
  expect(() => s.saveRaw(next)).toThrow("refused");

  expect(rows(s)).toEqual(was);
  expect(s.size).toBe(2);
  expect(["web#1", "web#2", "web#3", "web#4"].map(s.stamp)).toEqual([old, old, undefined, undefined]);
  expect(s.openPullIds()).toEqual([]);
  expect(titles(s)).toEqual(seen);
  // Something else makes the page's data anew.
  s.setTeam(["anna"]);
  expect(titles(s)).toEqual(seen);

  allow(s);
  expect(s.saveRaw(next)).toEqual(["web#1", "web#3", "web#4", "web#2"]);
  expect(rows(s)).toEqual(Object.fromEntries(next.map((r) => [rawKey(r), r])));
  expect(["web#1", "web#2", "web#3", "web#4"].map(s.stamp)).toEqual([later, later, later, later]);
  expect(titles(s)).toEqual({ "web#1": "After", "web#2": "Refused", "web#3": "New", "web#4": "Newer" });
  expect(s.saveRaw(next)).toEqual([]);
});

test("of two copies in one write the last one counts, also when it says the same as before", () => {
  const s = store(issue("web#1", { title: "Before", updated: old }));
  s.saveRaw([issue("web#1", { title: "Between", updated: later }), issue("web#1", { title: "Before", updated: old })]);
  expect(titles(s)).toEqual({ "web#1": "Before" });
  expect(rows(s)["web#1"].title).toBe("Before");
  expect(s.stamp("web#1")).toBe(old);

  const conflict = pull("web#2", { conflicts: true });
  s.saveRaw([conflict, { ...pull("web#2", { title: "feat: again" }), mergeable: "UNKNOWN" }]);
  expect(rows(s)["web#2"]).toMatchObject({ title: "feat: again", mergeable: "CONFLICTING" });
});
