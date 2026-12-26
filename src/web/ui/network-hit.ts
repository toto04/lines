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
