/** Effects drawn over the page: light tracks between related things, and sparks when something is finished. */
import { useEffect, useRef, useState } from "react";
import type { Key } from "../../shared/types";
import { calm, get } from "../state";
import { cssVar } from "./Ambient";

/**
 * Point at something and glowing tracks run through the gutter to everything on screen it is connected to.
 * The rest steps back.
 */
export function Tracks({ root }: { root: React.RefObject<HTMLElement | null> }) {
  const [paths, setPaths] = useState<{ d: string; c: string }[]>([]);
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout>;
    let on: Element | null = null;
    const clear = () => {
      clearTimeout(timer);
      on = null;
      el.classList.remove("tracing");
      setPaths([]);
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const src = (e.target as Element).closest<HTMLElement>(".row[data-key], .card[data-key]");
      const m = get().model;
      if (!src || !m || get().view === "plans") return clear();
      if (src === on) return;
      clear();
      on = src;
      timer = setTimeout(() => {
        const key = src.dataset.key as Key;
        const near = m.near(key);
        const box = el.getBoundingClientRect();
        const mid = (x: Element) => {
          const r = x.getBoundingClientRect();
          return [r.left - box.left, r.top - box.top + el.scrollTop + r.height / 2] as const;
        };
        const [x0, y0] = mid(src);
        const out: { d: string; c: string }[] = [];
        let lane = 0;
        for (const r of el.querySelectorAll<HTMLElement>(".row[data-key], .card[data-key]")) {
          const k = r.dataset.key as Key;
          // Sharing a plan is a weaker tie: those stay lit, but only direct ones get a track.
          const direct = near.has(k);
          const kin = direct || (m.planOf(k) === m.planOf(key) && m.plans.get(m.planOf(k) ?? "")?.road);
          r.classList.toggle("near", !!kin);
          if (r === src || !kin) continue;
          const [x1, y1] = mid(r);
          if (Math.abs(x1 - x0) > 40) continue;
          const g = x0 - 9 - (lane++ % 3) * 5;
          const q = y1 > y0 ? 1 : -1;
          const c = Math.min(9, Math.abs(y1 - y0) / 2);
          out.push({
            d: `M${x0} ${y0}H${g + c}Q${g} ${y0} ${g} ${y0 + q * c}V${y1 - q * c}Q${g} ${y1} ${g + c} ${y1}H${x1}`,
            c: `var(--${m.plans.get(m.planOf(k) ?? "")?.color ?? "stream"})`,
          });
        }
        setPaths(out);
        if (el.querySelector(".near")) el.classList.add("tracing");
      }, 140);
    };
    el.addEventListener("pointerover", over);
    el.addEventListener("pointerleave", clear);
    el.addEventListener("click", clear);
    return () => {
      clear();
      el.removeEventListener("pointerover", over);
      el.removeEventListener("pointerleave", clear);
      el.removeEventListener("click", clear);
    };
  }, [root]);
  return (
    <svg className="tracks" aria-hidden="true">
      {paths.map((p) => (
        <g key={p.d} style={{ color: p.c }}>
          <path d={p.d} pathLength={1} />
          <path className="spark" d={p.d} pathLength={1} />
        </g>
      ))}
    </svg>
  );
}

/**
 * A finger that stops a gliding list doesn't mean to open what is under it, but iOS sends the click all the same. The sheet
 * then opened in the middle of a scroll.
 */
export function useSteadyTaps() {
  useEffect(() => {
    let list: Node | null = null;
    let moved = 0;
    let stopped = Number.NEGATIVE_INFINITY;
    const scroll = (e: Event) => {
      list = e.target as Node;
      moved = performance.now();
    };
    const down = (e: PointerEvent) => {
      const t = performance.now();
      stopped = e.pointerType === "touch" && t - moved < 100 && list?.contains(e.target as Node) ? t : Number.NEGATIVE_INFINITY;
    };
    const click = (e: MouseEvent) => {
      if (performance.now() - stopped > 700) return;
      e.preventDefault();
      e.stopPropagation();
    };
    document.addEventListener("scroll", scroll, { capture: true, passive: true });
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("click", click, true);
    return () => {
      document.removeEventListener("scroll", scroll, true);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("click", click, true);
    };
  }, []);
}

let shoot: (x: number, y: number, color: string) => void = () => {};
/** Little trains leaving in every direction. Call it at the click and run the result later: the button may be gone by then. */
export function sparksFrom(el: Element, color: string) {
  const r = el.getBoundingClientRect();
  return () => {
    if (!calm.matches) shoot(r.left + r.width / 2, r.top + r.height / 2, cssVar(color));
  };
}
export function Sparks() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current;
    const c = el?.getContext("2d");
    if (!el || !c) return;
    let bits: { x: number; y: number; vx: number; vy: number; life: number; w: number; c: string }[] = [];
    let raf = 0;
    const draw = () => {
      c.clearRect(0, 0, el.width, el.height);
      bits = bits.filter((b) => b.life > 0);
      for (const b of bits) {
        b.x += b.vx;
        b.y += b.vy;
        b.vx *= 0.955;
        b.vy = b.vy * 0.955 + 0.16;
        b.life -= 0.017;
        c.globalAlpha = Math.max(0, b.life);
        c.strokeStyle = b.c;
        c.lineWidth = b.w;
        c.lineCap = "round";
        c.beginPath();
        c.moveTo(b.x - b.vx * 2.4, b.y - b.vy * 2.4);
        c.lineTo(b.x, b.y);
        c.stroke();
      }
      raf = bits.length ? requestAnimationFrame(draw) : 0;
    };
    shoot = (x, y, color) => {
      el.width = innerWidth;
      el.height = innerHeight;
      const more = ["--people", "--groups", "--links", "--webeep", "--merge", "--decide"].map(cssVar);
      for (let i = 0; i < 70; i++) {
        const a = (Math.PI * 2 * i) / 70 + Math.random() * 0.2;
        const v = 3 + Math.random() * 12;
        bits.push({
          x,
          y,
          vx: Math.cos(a) * v,
          vy: Math.sin(a) * v - 2,
          life: 0.8 + Math.random() * 0.4,
          w: 2 + Math.random() * 5,
          c: i % 3 ? color : (more[i % more.length] as string),
        });
      }
      if (!raf) raf = requestAnimationFrame(draw);
    };
    return () => {
      cancelAnimationFrame(raf);
      shoot = () => {};
    };
  }, []);
  return <canvas ref={ref} className="sparks" aria-hidden="true" />;
}
