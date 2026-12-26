import { expect, test } from "bun:test";
import { carry, markerAt } from "../src/web/ui/network-hit";

test("map clicks use only the markers in the painted frame", () => {
  const old = { key: "test#1", x: 50, y: 30 };
  const moved = { ...old, x: 110 };
  const added = { key: "test#2", x: 126, y: 30 };

  expect(markerAt([old], 50, 30)).toBe(old);
  expect(markerAt([old], 110, 30)).toBeNull();
  expect(markerAt([moved, added], 50, 30)).toBeNull();
  expect(markerAt([moved, added], 114, 30)).toBe(moved);
  expect(markerAt([moved, added], 122, 30)).toBe(added);
  expect(markerAt([moved, added], 146, 30)).toBeNull();
});

test("new data and a resize leave every train where it was on its line", () => {
  const line = (id: string, len: number, ...trains: [string, number][]) => ({ id, len, trains: trains.map(([key, s]) => ({ key, s })) });
  const at = (l: ReturnType<typeof line>[]) => Object.fromEntries(l.flatMap((t) => t.trains.map((x) => [`${t.id} ${x.key}`, x.s])));
  const old = [line("a", 1000, ["r#1", 250], ["r#2", 900]), line("b", 1000, ["r#3", 100])];

  // The same length: nothing moves. A new train and one that changed its line start where the new data puts them.
  const same = [line("a", 1000, ["r#1", 5], ["r#4", 6]), line("b", 1000, ["r#3", 7], ["r#2", 8])];
  carry(old, same);
  expect(at(same)).toEqual({ "a r#1": 250, "a r#4": 6, "b r#3": 100, "b r#2": 8 });

  const narrow = [line("a", 400, ["r#1", 5]), line("c", 400, ["r#3", 9])];
  carry(old, narrow);
  expect(at(narrow)).toEqual({ "a r#1": 100, "c r#3": 9 });
});
