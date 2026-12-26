import { motion } from "motion/react";
import { age, plural, refText } from "../../shared/logic";
import type { Action } from "../../shared/types";
import { calm, set, toPlan, useModel, useUI } from "../state";
import { cx, Face, Flaps, Go, planStyle, Ring, Row, Section, Strip } from "../ui/bits";
import { PlanMap } from "../ui/Map";

const LEGEND: [string, React.ReactNode][] = [
  ["Done", <circle key="a" cx="14" cy="14" r="8" fill="var(--c)" />],
  ["Has an open PR", <circle key="b" cx="14" cy="14" r="8" fill="var(--ink)" stroke="var(--c)" strokeWidth="4" />],
  ["Can start", <circle key="c" cx="14" cy="14" r="8" fill="var(--panel)" stroke="var(--c)" strokeWidth="4" />],
  ["Blocked", <circle key="d" cx="14" cy="14" r="6" fill="var(--panel)" stroke="var(--stream)" strokeWidth="3" />],
  ["Agent on it", <circle key="g" className="agent" cx="14" cy="14" r="11" />],
  ["Outside GitHub", <path key="e" d="M14 4l10 10-10 10L4 14z" fill="url(#g-decide)" />],
  ["From another plan", <rect key="f" x="3" y="3" width="22" height="22" rx="7" fill="none" stroke="var(--stream)" strokeWidth="2.5" />],
];

/** On a phone the map is below the tickets, so picking one goes there. */
function show(id: string) {
  toPlan(id);
  if (innerWidth <= 720)
    setTimeout(
      () => document.querySelector(".plan-hero")?.scrollIntoView({ block: "start", behavior: calm.matches ? "auto" : "smooth" }),
      60,
    );
}

export function Plans() {
  const m = useModel();
  const id = useUI((s) => s.plan) ?? "";
  const showDone = useUI((s) => s.showDone);
  const plan = m.plans.get(id);
  if (!plan) return <p className="empty">No plans yet.</p>;
  const line = m.line(id);
  const count = (s: string) => line.filter((x) => x.state === s).length;
  const pulls = m.pulls.filter((p) => p.plan === id);
  const open = pulls.filter((p) => p.state === "open");
  const loose = m.issues.filter((i) => !i.tree && i.plan === id && i.open);
  const merged = pulls.filter((p) => p.merged).sort((a, b) => ((a.merged ?? "") < (b.merged ?? "") ? 1 : -1));
  const waits = m.waitsOn(id);
  const pct = line.length ? Math.round((count("done") / line.length) * 100) : 0;
  return (
    <>
      <div className="tickets">
        {m.w.plans
          .filter((p) => p.road)
          .map((p, i) => {
            const l = m.line(p.id);
            const n = (s: string) => l.filter((x) => x.state === s).length;
            return (
              <motion.button
                key={p.id}
                type="button"
                className="ticket"
                style={planStyle(p)}
                aria-pressed={p.id === id}
                onClick={() => show(p.id)}
                initial={{ opacity: 0, y: 18 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: i * 0.035, type: "spring", stiffness: 300, damping: 26 }}
              >
                {p.id === id && (
                  <motion.span className="lit" layoutId="ticket" transition={{ type: "spring", stiffness: 380, damping: 34 }} />
                )}
                <span className="h">
                  <Ring id={p.id} size="m" />
                  {p.name}
                </span>
                <Strip id={p.id} max={10} />
                <span className="n">
                  {n("done") === l.length ? (
                    <span>All done</span>
                  ) : (
                    <>
                      <span>
                        <b>{n("ready") + n("pr")}</b> can move
                      </span>
                      <span>
                        <b>{n("blocked")}</b> blocked
                      </span>
                    </>
                  )}
                </span>
              </motion.button>
            );
          })}
      </div>
      <div className="streams">
        {m.w.plans
          .filter((p) => !p.road)
          .map((p) => (
            <button key={p.id} type="button" aria-pressed={p.id === id} onClick={() => show(p.id)}>
              <Ring id={p.id} />
              {p.name}
            </button>
          ))}
      </div>
      <motion.header
        key={id}
        className="plan-hero"
        style={planStyle(plan)}
        initial={{ opacity: 0, clipPath: "inset(0 100% 0 0 round 20px)" }}
        animate={{ opacity: 1, clipPath: "inset(0 0% 0 0 round 20px)" }}
        transition={{ duration: 0.6, ease: [0.2, 0.8, 0.2, 1] }}
      >
        <svg className="speed" viewBox="0 0 900 160" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">
          {[0, 1, 2, 3, 4, 5, 6].map((n) => (
            <path key={n} d={`M${430 + n * 58} 170l${120 - n * 14}-${120 - n * 14}H920`} style={{ animationDelay: `${-n * 0.7}s` }} />
          ))}
        </svg>
        <Ring id={id} size="l" />
        <div>
          <h1>{plan.name}</h1>
          <p>
            {plan.road ? (
              <>
                {count("done")} of {line.length} done
                {waits.length > 0 && (
                  <>
                    , waits on{" "}
                    {waits.map((w, i) => (
                      <span key={w}>
                        {i > 0 && " and "}
                        <Go k={`plan:${w}`}>{m.plans.get(w)?.name}</Go>
                      </span>
                    ))}
                  </>
                )}
              </>
            ) : (
              `${plural(open.length, "open PR")}, no plan issue on GitHub`
            )}
          </p>
        </div>
        <span className="team">
          {m
            .team(id)
            .slice(0, 6)
            .map((u) => (
              <Go key={u} k={`person:${u}`} title={u}>
                <Face u={u} size={34} />
              </Go>
            ))}
        </span>
        {plan.road && (
          <span className="pct">
            <Flaps n={pct} />%
          </span>
        )}
      </motion.header>
      {plan.road && (
        <>
          <PlanMap id={id} />
          <div className="legend" style={planStyle(plan)}>
            {LEGEND.map(([l, s]) => (
              <span key={l}>
                <svg viewBox="0 0 28 28" aria-hidden="true">
                  {s}
                </svg>
                {l}
              </span>
            ))}
            {count("done") > 0 && count("done") < line.length && (
              <button type="button" className={cx("btn", showDone && "on")} onClick={() => set({ showDone: !showDone })}>
                {showDone ? "Hide" : "Show"} {count("done")} done
              </button>
            )}
          </div>
        </>
      )}
      {open.length > 0 && (
        <Section title="Open pull requests">
          <div className="rows">
            {open.map((p, i) => {
              const n = m.need(p);
              return (
                n && (
                  <Row
                    key={p.key}
                    min
                    index={i}
                    d={{
                      key: p.key,
                      ...n,
                      weight: 0,
                      why: `${n.verb}${n.by[0] && n.by[0] !== p.author ? `, ${n.by.join(", ")}` : ""}: ${n.why}`,
                    }}
                  />
                )
              );
            })}
          </div>
        </Section>
      )}
      {loose.length > 0 && (
        <Section title="Open issues">
          <div className="rows">
            {loose.map((i, n) => (
              <Row
                key={i.key}
                min
                index={n}
                d={{
                  key: i.key,
                  act: "start",
                  verb: "",
                  by: [],
                  weight: 0,
                  why: `${refText(i.key)}, ${i.assignees.join(", ") || "unassigned"}`,
                }}
              />
            ))}
          </div>
        </Section>
      )}
      {merged.length > 0 && (
        <Section title="Merged lately">
          <div className="rows">
            {merged.slice(0, 8).map((p, n) => (
              <Row
                key={p.key}
                min
                index={n}
                d={{ key: p.key, act: "done" as Action, verb: "", by: [], weight: 0, why: `${refText(p.key)}, ${age(p.merged, m.now)}` }}
              />
            ))}
          </div>
        </Section>
      )}
    </>
  );
}
