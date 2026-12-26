import { expect, test } from "bun:test";
import { markerAt } from "../src/web/ui/network-hit";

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
