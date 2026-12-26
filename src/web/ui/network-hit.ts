import type { Key } from "../../shared/types";

export interface Marker {
  key: Key;
  x: number;
  y: number;
}

/** Find the closest marker in the frame that is on screen. */
export function markerAt(markers: Marker[], x: number, y: number): Marker | null {
  let best: Marker | null = null;
  let distance = 20;
  for (const marker of markers) {
    const gap = Math.hypot(marker.x - x, marker.y - y);
    if (gap < distance) {
      best = marker;
      distance = gap;
    }
  }
  return best;
}

interface Line {
  id: string;
  len: number;
  trains: { key: Key; s: number }[];
}
/** Keeps each train where it was on its line when new data arrives, also when a resize changes the line's length. */
export function carry(from: Line[], to: Line[]) {
  for (const t of to) {
    const old = from.find((x) => x.id === t.id);
    if (!old?.len) continue;
    for (const tr of t.trains) {
      const before = old.trains.find((x) => x.key === tr.key);
      if (before) tr.s = (before.s / old.len) * t.len;
    }
  }
}
