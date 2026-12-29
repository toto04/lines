import { motion } from "motion/react";
import { age, type Model, onIt, plural, refText } from "../../shared/logic";
import type { Action, Plan } from "../../shared/types";
import { calm, set, toPlan, useModel, useUI } from "../state";
import { cx, Face, Flaps, Flow, flow, GitHubLink, Go, Half, Item, planStyle, Ring, Row, Section, Strip, Swap } from "../ui/bits";
import { Icon } from "../ui/icons";
import { PlanMap } from "../ui/Map";

const LEGEND: [string, React.ReactNode][] = [
  ["Done", <circle key="a" cx="14" cy="14" r="8" fill="var(--c)" />],
  ["Has an open PR", <circle key="b" cx="14" cy="14" r="8" fill="var(--ink)" stroke="var(--c)" strokeWidth="4" />],
  [
    "Somebody else is on it",
    <g key="h">
      <circle cx="14" cy="14" r="8" fill="var(--panel)" stroke="var(--c)" strokeWidth="4" />
      <Half />
    </g>,
  ],
  ["Can start", <circle key="c" cx="14" cy="14" r="8" fill="var(--panel)" stroke="var(--c)" strokeWidth="4" />],
  ["Blocked", <circle key="d" cx="14" cy="14" r="6" fill="var(--panel)" stroke="var(--stream)" strokeWidth="3" />],
  ["Agent on it", <circle key="g" className="agent" cx="14" cy="14" r="11" />],
  ["To do by hand", <path key="e" d="M14 4l10 10-10 10L4 14z" fill="url(#g-decide)" />],
  ["From another plan", <rect key="f" x="3" y="3" width="22" height="22" rx="7" fill="none" stroke="var(--stream)" strokeWidth="2.5" />],
];

/** On a phone the map is below the tickets, so picking one goes there. */
function show(id: string) {
  toPlan(id);
  if (innerWidth <= 720)
    setTimeout(() => document.querySelector(".plan")?.scrollIntoView({ block: "start", behavior: calm.matches ? "auto" : "smooth" }), 60);
}

/** Everything planned is done, but something else of the plan is still open. */
function left(m: Model, id: string): string {
  const { pulls, issues } = m.extra(id);
  const tasks = m.w.tasks.filter((t) => t.plan === id && t.state !== "done").length;
  return (
    [pulls.length && plural(pulls.length, "open PR"), issues.length && plural(issues.length, "open issue"), tasks && plural(tasks, "to-do")]
      .filter(Boolean)
      .join(", ") || "Nothing open"
  );
}

/** Finished plans, folded away. They leave by themselves when something new is opened for them. */
function Past({ over, id }: { over: { plan: Plan; at: string }[]; id: string }) {
  const m = useModel();
  const open = useUI((s) => s.past);
  return (
    <motion.section key="past" {...flow} className="past">
      <button type="button" className="fold" aria-expanded={open} onClick={() => set({ past: !open })}>
        <Icon n="done" />
        {plural(over.length, "finished plan")}
        <i />
        <Icon n="fwd" />
      </button>
      <Flow>
        {open && (
          <Item key="list" className="tickets">
            <Flow>
              {over.map(({ plan, at }) => (
                <motion.button
                  key={plan.id}
                  {...flow}
                  type="button"
                  className="ticket over"
                  style={planStyle(plan)}
                  aria-pressed={plan.id === id}
                  onClick={() => show(plan.id)}
                >
                  <Ring id={plan.id} size="m" />
                  <span>
                    <b>{plan.name}</b>
                    <small>{age(at, m.now)}</small>
                  </span>
                </motion.button>
              ))}
            </Flow>
          </Item>
        )}
      </Flow>
    </motion.section>
  );
}

export function Plans() {
  const m = useModel();
  const id = useUI((s) => s.plan) ?? "";
  if (!m.plans.has(id)) return <p className="empty">No plans yet.</p>;
  const { going, over } = m.roads();
  return (
    <>
      <div className="tickets">
        <Flow>
          {going.map((p) => {
            const l = m.line(p.id);
            const n = (s: string) => l.filter((x) => x.state === s).length;
            return (
              <motion.button
                key={p.id}
                {...flow}
                type="button"
                className="ticket"
                style={planStyle(p)}
                aria-pressed={p.id === id}
                onClick={() => show(p.id)}
              >
                <span className="h">
                  <Ring id={p.id} size="m" />
                  {p.name}
                </span>
                <Strip id={p.id} max={10} />
                <span className="n">
                  {n("done") === l.length ? (
                    <span>{left(m, p.id)}</span>
                  ) : (
                    <>
                      <span>
                        <b>{n("ready") + n("taken") + n("pr")}</b> can move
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
        </Flow>
      </div>
      <Flow>{over.length > 0 && <Past over={over} id={id} />}</Flow>
      <motion.div layout="position" transition={flow.transition} className="streams">
        <Flow>
          {m.w.plans
            .filter((p) => !p.road)
            .map((p) => (
              <motion.button key={p.id} {...flow} type="button" aria-pressed={p.id === id} onClick={() => show(p.id)}>
                <Ring id={p.id} />
                {p.name}
              </motion.button>
            ))}
        </Flow>
      </motion.div>
      <motion.div layout="position" transition={flow.transition} className="plan">
        <Swap id={id}>
          <PlanPage id={id} />
        </Swap>
      </motion.div>
    </>
  );
}

/** Takes its plan from above and not from the store: while it fades out, another one is picked already. */
function PlanPage({ id }: { id: string }) {
  const m = useModel();
  const showDone = useUI((s) => s.showDone);
  const plan = m.plans.get(id);
  if (!plan) return null;
  const line = m.line(id);
  const count = (s: string) => line.filter((x) => x.state === s).length;
  const over = m.finished(id);
  const pulls = m.pulls.filter((p) => p.plan === id);
  const { pulls: open, issues: loose } = m.extra(id);
  const merged = pulls.filter((p) => p.merged).sort((a, b) => ((a.merged ?? "") < (b.merged ?? "") ? 1 : -1));
  const waits = m.waitsOn(id);
  const pct = line.length ? Math.round((count("done") / line.length) * 100) : 0;
  return (
    <Flow>
      <motion.header key="hero" {...flow} className={cx("plan-hero", over && "over")} style={planStyle(plan)}>
        <svg className="speed" viewBox="0 0 900 160" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">
          {[0, 1, 2, 3, 4, 5, 6].map((n) => (
            <path key={n} d={`M${430 + n * 58} 170l${120 - n * 14}-${120 - n * 14}H920`} style={{ animationDelay: `${-n * 0.7}s` }} />
          ))}
        </svg>
        <Ring id={id} size="l" />
        <div>
          <h1>{plan.name}</h1>
          <p>
            {over ? (
              `Finished ${age(over, m.now)}, with ${plural(line.length, "issue")}`
            ) : plan.road ? (
              <>
                {count("done")} of {line.length} done
                {count("done") === line.length && `, ${left(m, id)}`}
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
      {over && (
        <Item key="over" className="put-away" style={planStyle(plan)}>
          <Icon n="done" />
          <p>
            It comes back by itself when somebody opens an issue or a pull request for it.
            {plan.rootOpen && plan.root && <> Its plan issue {refText(plan.root)} is still open, so you may want to close it.</>}
          </p>
          {plan.rootOpen && plan.root && <GitHubLink k={plan.root}>Plan issue</GitHubLink>}
        </Item>
      )}
      {/* Without the finished ones it's another map. */}
      {plan.road && (
        <Item key={`map ${showDone}`}>
          <PlanMap id={id} all={showDone} />
        </Item>
      )}
      {plan.road && !over && (
        <Item key="legend" className="legend" style={planStyle(plan)}>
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
        </Item>
      )}
      {open.length > 0 && (
        <Section key="open" title="Open pull requests">
          <div className="rows">
            <Flow>
              {open.map((p) => {
                const n = m.status(p);
                return (
                  n && (
                    <Row
                      key={p.key}
                      min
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
            </Flow>
          </div>
        </Section>
      )}
      {loose.length > 0 && (
        <Section key="loose" title="Open issues">
          <div className="rows">
            <Flow>
              {loose.map((i) => {
                const st = m.state(i);
                const others = m.onIssue(i);
                return (
                  <Row
                    key={i.key}
                    min
                    side={others[0] && <Face u={others[0]} />}
                    d={{
                      key: i.key,
                      act: st === "ready" ? "start" : st === "blocked" ? "stop" : "wait",
                      verb: "",
                      by: [],
                      weight: 0,
                      why: `${refText(i.key)}, ${st === "pr" ? "has an open pull request" : others.length ? m.theirs(i.key) || onIt(others) : i.assignees.length ? "assigned to you" : "unassigned"}`,
                    }}
                  />
                );
              })}
            </Flow>
          </div>
        </Section>
      )}
      {merged.length > 0 && (
        <Section key="merged" title="Merged lately">
          <div className="rows">
            <Flow>
              {merged.slice(0, 8).map((p) => (
                <Row
                  key={p.key}
                  min
                  d={{ key: p.key, act: "done" as Action, verb: "", by: [], weight: 0, why: `${refText(p.key)}, ${age(p.merged, m.now)}` }}
                />
              ))}
            </Flow>
          </div>
        </Section>
      )}
    </Flow>
  );
}
