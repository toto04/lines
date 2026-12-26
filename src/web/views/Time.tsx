import { motion } from "motion/react";
import { DEPENDABOT, refText } from "../../shared/logic";
import type { Pull } from "../../shared/types";
import { select, set, useModel, useUI } from "../state";
import { Chip, cx, Face, Flaps, flow, Go, planStyle, Ring, Seg, Swap } from "../ui/bits";

export function Time() {
  const m = useModel();
  const by = useUI((s) => s.by);
  const days = useUI((s) => s.days);
  const sel = useUI((s) => s.sel);
  const span = days * 864e5;
  const from = m.now - span;
  const key = (p: Pull) => (by === "plan" ? p.plan : by === "person" ? p.author : (p.key.split("#")[0] as string));
  const lanes = new Map<string, { merged: Pull[]; open: Pull[] }>();
  const lane = (k: string) => lanes.get(k) ?? (lanes.set(k, { merged: [], open: [] }), lanes.get(k) as { merged: Pull[]; open: Pull[] });
  let total = 0;
  for (const p of m.pulls) {
    if (p.author === DEPENDABOT) continue;
    if (p.merged && +new Date(p.merged) >= from) {
      lane(key(p)).merged.push(p);
      total++;
    } else if (p.state === "open") lane(key(p)).open.push(p);
  }
  const small = innerWidth < 720;
  const bins = small ? 22 : days > 7 ? 72 : 64;
  const x = (t: number) => ((t - from) / span) * 100;
  const mid: number[] = [];
  const d0 = new Date(m.now);
  d0.setHours(0, 0, 0, 0);
  for (let t = +d0; t > from; t -= 864e5) mid.push(t);
  const each = small || days > 7 ? 3 : 1;
  const away = x(+new Date(m.w.awaySince));
  return (
    <>
      <header className="plain-hero">
        <h1>
          <Flaps n={total} pad={2} />
          <span>merges in {days} days</span>
        </h1>
        <div className="controls">
          <Seg
            label="Group"
            value={by}
            options={[
              ["plan", "By plan"],
              ["person", "By person"],
              ["repo", "By repo"],
            ]}
            onChange={(v) => set({ by: v })}
          />
          <Seg
            label="Window"
            value={days}
            options={[
              [3, "3 days"],
              [7, "Week"],
              [14, "2 weeks"],
              [28, "4 weeks"],
            ]}
            onChange={(v) => set({ days: v })}
          />
        </div>
      </header>
      <div className="times">
        <Swap id={`${by} ${days}`} className="time glass">
          <div className="lane axis">
            <div />
            <div className="track">
              {mid
                .filter((_, i) => i % each === 0)
                .map((t) => (
                  <span key={t} style={{ left: `${x(t)}%` }}>
                    {new Date(t).toLocaleDateString("en-GB", { weekday: "short", day: "numeric" })}
                  </span>
                ))}
            </div>
            <div className="open">Still open</div>
          </div>
          {[...lanes]
            .sort((a, b) => b[1].merged.length - a[1].merged.length || b[1].open.length - a[1].open.length)
            .map(([k, l]) => {
              const fill: number[] = [];
              let top = 0;
              const dots = l.merged
                .sort((a, b) => ((a.merged ?? "") < (b.merged ?? "") ? -1 : 1))
                .map((p) => {
                  const b = Math.min(bins - 1, Math.floor((x(+new Date(p.merged as string)) / 100) * bins));
                  const n = (fill[b] = (fill[b] ?? 0) + 1);
                  top = Math.max(top, n);
                  return { p, b, n };
                });
              return (
                <div className="lane" key={`${by}${k}`} style={by === "plan" ? planStyle(m.plans.get(k)) : undefined}>
                  <div className="name">
                    {by === "plan" ? (
                      <Go k={`plan:${k}`}>
                        <Ring id={k} />
                        {m.plans.get(k)?.name}
                      </Go>
                    ) : by === "person" ? (
                      <Go k={`person:${k}`}>
                        <Face u={k} />
                        {k}
                      </Go>
                    ) : (
                      k
                    )}
                  </div>
                  <div className="track" style={{ minHeight: Math.max(44, top * 12 + 16) }}>
                    {mid.map((t) => (
                      <i key={t} className="day" style={{ left: `${x(t)}%` }} />
                    ))}
                    {away > 0 && <i className="away" style={{ left: `${away}%` }} title="While you were away" />}
                    {dots.map(({ p, b, n }) => (
                      <button
                        key={p.key}
                        type="button"
                        className={cx("dot", sel === p.key && "sel")}
                        style={{ ...planStyle(m.plans.get(p.plan)), left: `${(b / bins) * 100}%`, bottom: (n - 1) * 12 + 8 }}
                        title={`${refText(p.key)} ${p.title}`}
                        aria-label={p.title}
                        data-key={p.key}
                        onClick={() => select(p.key)}
                      />
                    ))}
                  </div>
                  <div className="open">
                    {l.open.map((p) => {
                      const n = m.need(p);
                      return (
                        n && (
                          <button
                            key={p.key}
                            type="button"
                            title={`${n.verb}: ${p.title}`}
                            aria-label={`${n.verb}: ${p.title}`}
                            onClick={() => select(p.key)}
                          >
                            <Chip a={n.act} />
                          </button>
                        )
                      );
                    })}
                  </div>
                </div>
              );
            })}
        </Swap>
      </div>
      <motion.p layout="position" transition={flow.transition} className="foot">
        Each dot is a merged pull request in its plan’s colour. The shaded part is the time you were away. The signs on the right are open
        pull requests and show what they need.
      </motion.p>
    </>
  );
}
