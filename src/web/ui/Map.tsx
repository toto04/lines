/** A plan as a metro map: repos are bands, time runs to the right, a line means "has to come first". */
import { motion } from "motion/react";
import { useEffect, useMemo, useRef } from "react";
import { doing, type Model, uniq } from "../../shared/logic";
import type { Key } from "../../shared/types";
import { calm, select, useModel, useUI } from "../state";
import { Glyph, planStyle } from "./bits";

const CW = 236;
const RH = 80;
const X0 = 108;
function wrap(s: string, n: number): string[] {
  const o = [""];
  for (const w of s.split(" ")) {
    const l = o.length - 1;
    const cur = o[l] as string;
    if (`${cur} ${w}`.trim().length <= n) o[l] = `${cur} ${w}`.trim();
    else if (o.length < 2) o.push(w);
    else {
      o[l] = `${cur.slice(0, n - 1)}…`;
      break;
    }
  }
  return o;
}
function layout(m: Model, plan: string, all: boolean) {
  const line = m.line(plan);
  const show = all || !line.some((s) => s.state !== "done");
  const own = new Set(line.map((s) => s.issue.key));
  const nodes = line.filter((s) => show || s.state !== "done").map((s) => s.issue.key);
  const keys = new Set<Key>(nodes);
  const tasks = m.w.tasks.filter((t) => t.state !== "done" && t.gates.some((g) => keys.has(g)));
  for (const k of [...nodes])
    for (const b of m.issue(k)?.blockedBy ?? [])
      if (!keys.has(b) && (m.isOpen(b) || show)) {
        keys.add(b);
        nodes.push(b);
      }
  for (const t of tasks) {
    keys.add(`task:${t.id}`);
    nodes.push(`task:${t.id}`);
  }
  const before = (k: Key): Key[] => {
    const t = m.task(k);
    if (t) return t.from && keys.has(t.from) ? [t.from] : [];
    return [
      ...(m.issue(k)?.blockedBy ?? []).filter((b) => keys.has(b)),
      ...tasks.filter((x) => x.gates.includes(k)).map((x) => `task:${x.id}`),
    ];
  };
  const D = new Map<Key, number>();
  const deep = (k: Key, seen: Key[] = []): number => {
    const hit = D.get(k);
    if (hit !== undefined) return hit;
    const v = Math.max(
      0,
      ...before(k)
        .filter((b) => !seen.includes(b))
        .map((b) => 1 + deep(b, [...seen, k])),
    );
    D.set(k, v);
    return v;
  };
  for (const k of nodes) deep(k);
  const band = (k: Key) => (k.startsWith("task:") ? "Outside" : (k.split("#")[0] as string));
  const lanes = uniq(nodes.map(band)).sort((a, b) => Number(b === "Outside") - Number(a === "Outside"));
  const pos = new Map<Key, [number, number]>();
  const bands: { name: string; y: number }[] = [];
  let y = 22;
  for (const r of lanes) {
    const c: number[] = [];
    let h = 0;
    for (const k of nodes.filter((x) => band(x) === r).sort((a, b) => (D.get(a) ?? 0) - (D.get(b) ?? 0))) {
      const d = D.get(k) ?? 0;
      const n = (c[d] = (c[d] ?? 0) + 1);
      pos.set(k, [X0 + d * CW + 16, y + (n - 1) * RH + 18]);
      h = Math.max(h, n);
    }
    bands.push({ name: r, y });
    y += h * RH + 14;
  }
  const edges: [Key, Key][] = [];
  for (const k of nodes)
    for (const b of before(k)) if (k.startsWith("task:") || !tasks.some((t) => t.from === b && t.gates.includes(k))) edges.push([b, k]);
  return { nodes, D, pos, bands, edges, own, keys, W: X0 + (Math.max(0, ...D.values()) + 1) * CW, H: y };
}

export function PlanMap({ id }: { id: string }) {
  const m = useModel();
  const sel = useUI((s) => s.sel);
  const all = useUI((s) => s.showDone);
  const box = useRef<HTMLDivElement>(null);
  const L = useMemo(() => layout(m, id, all), [m, id, all]);
  const on = sel && L.keys.has(sel) ? m.path(sel, L.keys) : null;
  useEffect(() => {
    const el = box.current;
    const p = sel ? L.pos.get(sel) : null;
    if (!el || !p) return;
    if (p[0] < el.scrollLeft + 40 || p[0] > el.scrollLeft + el.clientWidth - 180)
      el.scrollTo({ left: p[0] - el.clientWidth / 3, behavior: calm.matches ? "auto" : "smooth" });
  }, [sel, L]);
  if (!L.nodes.length) return null;
  const road = ([b, k]: [Key, Key]) => {
    const [x1, y1] = L.pos.get(b) as [number, number];
    const [x2, y2] = L.pos.get(k) as [number, number];
    const dy = y2 - y1;
    const sg = Math.sign(dy);
    if ((L.D.get(k) ?? 0) - (L.D.get(b) ?? 0) > 1) {
      // Long ways round go through the gap above their row, so they never cross another stop.
      const g = y2 - 23;
      const q = Math.min(20, Math.abs(g - y1) / 2);
      const t = Math.sign(g - y1);
      const x = x1 + CW - 66;
      return `M${x1} ${y1}H${x}l${q} ${q * t}V${g - q * t}l${q} ${q * t}H${x2 - 38}l22 23H${x2}`;
    }
    if (!dy) return `M${x1} ${y1}H${x2}`;
    const q = Math.min(20, Math.abs(dy) / 2);
    return `M${x1} ${y1}H${x2 - 26 - 2 * q}l${q} ${q * sg}V${y2 - q * sg}l${q} ${q * sg}H${x2}`;
  };
  return (
    <div className={`map glass${on ? " lit" : ""}`} ref={box} style={planStyle(m.plans.get(id))}>
      <svg width={L.W} height={L.H} viewBox={`0 0 ${L.W} ${L.H}`} role="group" aria-label={`Map of ${m.plans.get(id)?.name}`}>
        {L.bands.map((b, i) => (
          <g key={b.name}>
            {i > 0 && <path className="band" d={`M14 ${b.y - 9}H${L.W - 14}`} />}
            <text className="lane" x="16" y={b.y + 23}>
              {b.name === "polinetwork-cd" ? "pn-cd" : b.name}
            </text>
          </g>
        ))}
        {L.edges.map((e, i) => {
          const lit = on?.has(e[0]) && on.has(e[1]);
          const d = road(e);
          return (
            <g
              key={`${id}${e[0]}${e[1]}`}
              className={`edge${lit ? " on" : ""}${m.isOpen(e[0]) || e[0].startsWith("task:") ? "" : " open"}`}
            >
              <motion.path
                className="rail"
                d={d}
                initial={{ pathLength: 0 }}
                animate={{ pathLength: 1 }}
                transition={{ duration: 0.8, delay: (L.D.get(e[0]) ?? 0) * 0.22 + (i % 6) * 0.03, ease: "easeInOut" }}
              />
              {lit && !calm.matches && (
                <circle className="train" r="4.5">
                  <animateMotion dur="1.9s" repeatCount="indefinite" path={d} />
                </circle>
              )}
            </g>
          );
        })}
        {L.nodes.map((k, i) => {
          const [x, y] = L.pos.get(k) as [number, number];
          const issue = m.issue(k);
          const [a, b] = wrap(m.title(k) ?? k, 27);
          const st = issue ? m.state(issue) : null;
          const agent = m.agentsOn(k)[0];
          const w = !issue || st === "ready" ? m.behind(k) : 0;
          return (
            <motion.g
              key={id + k}
              className={`node${on?.has(k) ? " on" : ""}${sel === k ? " sel" : ""}`}
              data-key={k}
              tabIndex={0}
              role="button"
              aria-label={agent ? `${m.title(k)}, ${doing(agent).text}` : m.title(k)}
              initial={{ opacity: 0 }}
              animate={{ opacity: on && !on.has(k) ? 0.26 : 1 }}
              transition={{ duration: 0.3, delay: on ? 0 : 0.12 + (L.D.get(k) ?? 0) * 0.2 + (i % 8) * 0.03 }}
              onClick={() => select(k)}
              onKeyDown={(e) => e.key === "Enter" && select(k)}
            >
              <rect className="hitbox" x={x - 18} y={y - 20} width={CW - 24} height={RH - 8} rx="10" />
              {agent && <circle className="agent" cx={x} cy={y} r="15" />}
              {st === "ready" && !agent && <circle className="halo" cx={x} cy={y} r="17" />}
              {sel === k ? (
                <circle className="pick" cx={x} cy={y} r="17" />
              ) : (
                issue && !L.own.has(k) && <rect className="guest" x={x - 14} y={y - 14} width="28" height="28" rx="9" />
              )}
              <svg x={x - 14} y={y - 14} width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
                <Glyph k={k} m={m} />
              </svg>
              <text x={x - 9} y={y + 30}>
                {a}
              </text>
              <text x={x - 9} y={y + 45}>
                {b}
              </text>
              {w > 0 && (
                <text className="opens" x={x + 20} y={y - 9}>
                  {w === 1 ? "1 waits" : `${w} wait`} on it
                </text>
              )}
            </motion.g>
          );
        })}
      </svg>
    </div>
  );
}
