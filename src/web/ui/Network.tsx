/**
 * The living map on the first screen. Lines are plans, bright as far as they are done. Stops are open issues, trains are
 * open pull requests in the colour of what they need. Everything on it can be clicked.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { DEPENDABOT, type Model } from "../../shared/logic";
import type { Key, Plan } from "../../shared/types";
import { calm, select, set, toPlan, useModel } from "../state";
import { cssVar } from "./Ambient";
import { Glyph, planStyle } from "./bits";
import { carry, type Marker, markerAt } from "./network-hit";

type Pt = [number, number];
interface Track {
  id: string;
  color: string;
  pts: Pt[];
  /** Length at each point. */
  at: number[];
  len: number;
  done: number;
  stops: { key: Key; s: number; state: string; mine: boolean }[];
  trains: { key: Key; act: string; s: number; v: number }[];
}
/** When the lines first arrived. They do that once, not every time you come back to this view. */
let born: number | undefined;
const REST = "*";
const ACT: Record<string, string> = {
  merge: "--merge",
  review: "--review",
  fix: "--fix",
  ask: "--ask",
  draft: "--stream",
  stop: "--stream",
};

/** Lanes swap with their neighbours at a few columns, always at 45 degrees. */
function build(m: Model, W: number, H: number): Track[] {
  const plans: Plan[] = m.w.plans.filter((p) => p.road && m.line(p.id).length);
  // Work outside any plan shares one grey line at the bottom.
  const roads = new Set(plans.map((p) => p.id));
  plans.push({ id: REST, name: "Work outside a plan", code: "···", road: false });
  const n = plans.length;
  if (!n || W < 50) return [];
  const mine = new Set(m.duties(m.w.me).todo.map((d) => d.key));
  const gap = Math.min(38, (H - 56) / Math.max(1, n - 1));
  const y = (slot: number) => 30 + slot * gap;
  const cols = [0.2, 0.36, 0.52, 0.68, 0.84];
  const orders: number[][] = [plans.map((_, i) => i)];
  cols.forEach((_, c) => {
    const o = [...(orders[c] as number[])];
    for (let i = (c * 2 + 1) % 3; i + 1 < n; i += 3) [o[i], o[i + 1]] = [o[i + 1] as number, o[i] as number];
    if (c % 2 && n > 5) [o[0], o[2]] = [o[2] as number, o[0] as number];
    orders.push(o);
  });
  return plans.map((p, i) => {
    const slots = orders.map((o) => o.indexOf(i));
    const pts: Pt[] = [[-30, y(slots[0] as number)]];
    cols.forEach((c, k) => {
      const a = y(slots[k] as number);
      const b = y(slots[k + 1] as number);
      if (a === b) return;
      const x = c * W + ((i * 13) % 30) - 15;
      const d = Math.abs(b - a) / 2;
      pts.push([x - d, a], [x + d, b]);
    });
    pts.push([W + 30, y(slots.at(-1) as number)]);
    const at = [0];
    for (let k = 1; k < pts.length; k++)
      at.push((at[k - 1] as number) + Math.hypot((pts[k] as Pt)[0] - (pts[k - 1] as Pt)[0], (pts[k] as Pt)[1] - (pts[k - 1] as Pt)[1]));
    const len = at.at(-1) as number;
    const line = p.id === REST ? [] : m.line(p.id);
    const share = line.length ? line.filter((s) => s.state === "done").length / line.length : 1;
    const lo = len * 0.1;
    const span = len * 0.84;
    const done = lo + span * Math.max(0.04, share * 0.72);
    const rest = line.filter((s) => s.state !== "done").slice(0, 14);
    return {
      id: p.id,
      color: `--${p.color ?? "stream"}`,
      pts,
      at,
      len,
      done: share === 1 ? len : done,
      stops: rest.map((s, k) => ({
        key: s.issue.key,
        s: done + ((lo + span - done) * (k + 0.6)) / rest.length,
        state: s.state,
        mine: mine.has(s.issue.key),
      })),
      trains: m.pulls
        .filter((q) => (p.id === REST ? !roads.has(q.plan) : q.plan === p.id) && q.state === "open" && q.author !== DEPENDABOT)
        // Parked work would only be noise here.
        .filter((q) => m.need(q)?.act !== "stop")
        .map((q, k) => ({
          key: q.key,
          act: m.need(q)?.act ?? "stop",
          s: len * ((0.42 + k * 0.137 + i * 0.09) % 1),
          v: 24 + ((i * 7 + k * 11) % 15),
        })),
    };
  });
}
function along(t: Track, s: number): Pt {
  let k = 1;
  while (k < t.at.length - 1 && (t.at[k] as number) < s) k++;
  const a = t.pts[k - 1] as Pt;
  const b = t.pts[k] as Pt;
  const s0 = t.at[k - 1] as number;
  const f = (s - s0) / Math.max(1, (t.at[k] as number) - s0);
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}
function trace(c: CanvasRenderingContext2D, t: Track, from: number, to: number) {
  c.beginPath();
  c.moveTo(...along(t, from));
  for (let k = 1; k < t.pts.length - 1; k++) {
    const s = t.at[k] as number;
    if (s <= from || s >= to) continue;
    const next = s + 1 < to ? along(t, Math.min(to, s + 14)) : (t.pts[k] as Pt);
    c.arcTo(...(t.pts[k] as Pt), ...next, 12);
  }
  c.lineTo(...along(t, to));
}

/** What is at a place in the window, in the frame that is on screen. */
function under(el: Element | null, frame: { size: Pt; markers: Marker[] } | null, at: Pt | null): Marker | null {
  const r = el?.getBoundingClientRect();
  if (!frame || !at || !r?.width || !r.height) return null;
  // The browser can scale the last frame before the resize repaint is ready.
  return markerAt(frame.markers, ((at[0] - r.left) * frame.size[0]) / r.width, ((at[1] - r.top) * frame.size[1]) / r.height);
}

export function Network() {
  const m = useModel();
  const box = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<Pt>([0, 0]);
  const [tip, setTip] = useState<Marker | null>(null);
  const tracks = useMemo(() => build(m, size[0], size[1]), [m, size]);
  const previous = useRef<Track[]>([]);
  const painted = useRef<{ size: Pt; markers: Marker[] } | null>(null);
  const invalidate = useRef<(() => void) | null>(null);
  const hot = useRef<Key | null>(null);
  /** Where the pointer rests on the map. */
  const pointer = useRef<Pt | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const { clientWidth: w, clientHeight: h } = el;
      setSize((s) => (s[0] === w && s[1] === h ? s : [w, h]));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = ref.current;
    const c = el?.getContext("2d");
    if (!el || !c || !size[0] || !size[1]) return;
    const names = new Map<string, string>();
    const col = (v: string) => names.get(v) ?? (names.set(v, cssVar(v)), names.get(v) as string);
    const theme = matchMedia("(prefers-color-scheme: light)");
    let raf: number | null = null;
    let last = performance.now();
    const queue = () => {
      if (raf === null && !document.hidden) raf = requestAnimationFrame(draw);
    };
    const reTheme = () => {
      names.clear();
      queue();
    };
    const draw = (now: number) => {
      raf = null;
      if (document.hidden) return;

      const fresh = tracks !== previous.current;
      if (fresh) {
        carry(previous.current, tracks);
        previous.current = tracks;
      }

      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const still = calm.matches;
      const light = theme.matches;
      // The lines arrive one after the other when the page opens.
      if (still) born = -Infinity;
      born ??= now;
      const age = (now - born) / 1000;
      const dpr = Math.min(2, devicePixelRatio);
      const w = Math.round(size[0] * dpr);
      const h = Math.round(size[1] * dpr);
      if (el.width !== w) el.width = w;
      if (el.height !== h) el.height = h;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, size[0], size[1]);
      c.lineJoin = c.lineCap = "round";
      tracks.forEach((t, i) => {
        const grow = Math.min(1, Math.max(0, (age - i * 0.09) / 1.1));
        const e = 1 - (1 - grow) ** 3;
        if (!e) return;
        const color = col(t.color);
        c.strokeStyle = color;
        c.globalAlpha = light ? 0.28 : 0.24;
        c.lineWidth = 3;
        c.setLineDash([2, 9]);
        trace(c, t, Math.min(t.done, t.len * e), t.len * e);
        c.stroke();
        c.setLineDash([]);
        const to = Math.min(t.done, t.len * e);
        c.globalAlpha = light ? 0.16 : 0.2;
        c.lineWidth = 17;
        trace(c, t, 0, to);
        c.stroke();
        c.globalAlpha = 1;
        c.lineWidth = 6;
        c.shadowColor = color;
        c.shadowBlur = light ? 0 : 14;
        c.stroke();
        c.shadowBlur = 0;
        c.globalAlpha = light ? 0.5 : 0.38;
        c.strokeStyle = "#fff";
        c.lineWidth = 1.4;
        c.stroke();
        // Power running through the finished part.
        if (e === 1 && !still) {
          const h = ((now / 1000) * 150 + i * 330) % (t.done + 500);
          if (h < t.done + 60) {
            c.globalAlpha = 0.95;
            c.lineWidth = 3;
            trace(c, t, Math.max(0, Math.min(t.done, h - 60)), Math.min(t.done, h));
            c.stroke();
          }
        }
        c.globalAlpha = 1;
      });
      const markers: Marker[] = [];
      tracks.forEach((t, i) => {
        const color = col(t.color);
        const e = Math.min(1, Math.max(0, (age - 0.75 - i * 0.09) / 0.7));
        if (!e) return;
        for (const s of t.stops) {
          const [x, y] = along(t, s.s);
          markers.push({ key: s.key, x, y });
          const on = hot.current === s.key;
          const r = (s.state === "blocked" ? 4 : 6) * e * (on ? 1.5 : 1);
          if (s.mine || on) {
            const p = still ? 0.25 : (now / 1500 + i * 0.3) % 1;
            c.globalAlpha = 1 - p;
            c.strokeStyle = col(s.mine ? "--decide" : t.color);
            c.lineWidth = 2;
            c.beginPath();
            c.arc(x, y, r + p * 15, 0, 7);
            c.stroke();
            c.globalAlpha = 1;
          }
          c.beginPath();
          c.arc(x, y, r, 0, 7);
          c.fillStyle = s.state === "pr" ? (light ? "#0c1424" : "#fff") : col("--deep");
          c.fill();
          c.lineWidth = s.state === "blocked" ? 2 : 3;
          c.strokeStyle = s.state === "blocked" ? col("--stream") : color;
          c.stroke();
        }
        for (const tr of t.trains) {
          const parked = tr.act === "stop" || tr.act === "draft";
          if (!still && !parked && hot.current !== tr.key) tr.s = (tr.s + tr.v * dt) % t.len;
          const paint = col(ACT[tr.act] ?? "--ink");
          const [x, y] = along(t, tr.s);
          markers.push({ key: tr.key, x, y });
          const [bx, by] = along(t, Math.max(0, tr.s - 14));
          if (!parked) {
            const [tx, ty] = along(t, Math.max(0, tr.s - 78));
            const g = c.createLinearGradient(tx, ty, x, y);
            g.addColorStop(0, "transparent");
            g.addColorStop(1, paint);
            c.strokeStyle = g;
            c.globalAlpha = 0.85 * e;
            c.lineWidth = 7;
            trace(c, t, Math.max(0, tr.s - 78), tr.s);
            c.stroke();
          }
          c.globalAlpha = e;
          c.strokeStyle = paint;
          c.shadowColor = paint;
          c.shadowBlur = light ? 6 : 20;
          c.lineWidth = hot.current === tr.key ? 17 : 12;
          c.beginPath();
          c.moveTo(bx, by);
          c.lineTo(x, y);
          c.stroke();
          c.shadowBlur = 0;
          c.strokeStyle = "rgba(255,255,255,.9)";
          c.lineWidth = 3;
          c.stroke();
          c.globalAlpha = 1;
        }
      });
      painted.current = { size, markers };
      if (fresh) {
        // The pointer may rest on something that has moved or gone. What is still there keeps its label, and a train waits.
        const h = under(el, painted.current, pointer.current);
        if (h || hot.current !== null) setTip(h);
        if (hot.current !== (h?.key ?? null)) {
          hot.current = h?.key ?? null;
          queue();
        }
      }
      if (!still) queue();
    };
    invalidate.current = queue;
    theme.addEventListener("change", reTheme);
    calm.addEventListener("change", queue);
    document.addEventListener("visibilitychange", queue);
    queue();
    return () => {
      if (raf !== null) cancelAnimationFrame(raf);
      invalidate.current = null;
      theme.removeEventListener("change", reTheme);
      calm.removeEventListener("change", queue);
      document.removeEventListener("visibilitychange", queue);
    };
  }, [size, tracks]);

  const hover = (at: Pt | null) => {
    pointer.current = at;
    const h = under(ref.current, painted.current, at);
    const key = h?.key ?? null;
    if (key === hot.current) return;
    hot.current = key;
    setTip(h);
    invalidate.current?.();
  };
  return (
    <div
      className="network"
      ref={box}
      onPointerMove={(e) => hover([e.clientX, e.clientY])}
      onPointerLeave={() => hover(null)}
      onClick={(e) => {
        const h = under(ref.current, painted.current, [e.clientX, e.clientY]);
        if (h) select(h.key);
      }}
      style={{ cursor: tip ? "pointer" : undefined }}
    >
      <canvas ref={ref} aria-label="Live map of all plans" role="img" />
      {tracks.map((t) => {
        const p = m.plans.get(t.id) ?? { name: "Work outside a plan", code: "···", id: REST, road: false };
        const [, y] = t.pts.at(-1) as Pt;
        return (
          <button
            key={t.id}
            type="button"
            className="ring terminus"
            style={{ ...planStyle(p), top: y - 13 }}
            title={p?.name}
            aria-label={p?.name}
            onClick={(e) => {
              e.stopPropagation();
              if (t.id === REST) set({ view: "time", by: "plan" });
              else toPlan(t.id);
            }}
          >
            {p?.code}
          </button>
        );
      })}
      {tip && (
        <div
          className="tip"
          style={{ left: Math.min(Math.max(tip.x, 130), size[0] - 150), top: tip.y > size[1] / 2 ? tip.y - 74 : tip.y + 20 }}
        >
          <svg viewBox="0 0 28 28" aria-hidden="true">
            <Glyph k={tip.key} m={m} />
          </svg>
          <span>
            <b>{m.title(tip.key)}</b>
            <small>
              {((q) =>
                q
                  ? m.need(q)?.verb
                  : ({ ready: "Can start", blocked: "Blocked", pr: "Has an open PR", done: "Done" } as const)[
                      m.issue(tip.key) ? m.state(m.issue(tip.key) as never) : "done"
                    ])(m.pull(tip.key))}
            </small>
          </span>
        </div>
      )}
    </div>
  );
}
