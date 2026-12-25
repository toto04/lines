import { AnimatePresence, motion } from "motion/react";
import { age, DEPENDABOT, type Duty, plural } from "../../shared/logic";
import type { Action } from "../../shared/types";
import { select, set, toPlan, useModel, useUI } from "../state";
import { Chain, Flaps, HandOff, planStyle, Ring, Row, Section, Sign, Strip } from "../ui/bits";
import { Icon } from "../ui/icons";
import { Network } from "../ui/Network";
import { Pattern } from "../ui/Pattern";
import { RunCard } from "./Agents";

const LABEL: Partial<Record<Action, string>> = {
  merge: "Merge",
  review: "Review",
  ask: "Ask for review",
  fix: "Fix",
  decide: "Outside GitHub",
};
const group = (a: Action): Action => (a === "hand" ? "decide" : a);

export function Now() {
  const m = useModel();
  const filter = useUI((s) => s.filter);
  const d = m.duties(m.w.me);
  const n: Partial<Record<Action, number>> = {};
  for (const x of d.todo) n[group(x.act)] = (n[group(x.act)] ?? 0) + 1;
  const list = d.todo.filter((x) => !filter || group(x.act) === filter);
  const back = m.waiting().filter((r) => r.kind !== "rabbit-trigger");
  const away = m.since(m.w.awaySince);
  const human = away.merged.filter((p) => p.author !== DEPENDABOT);
  const moved = m.w.plans
    .map((p) => ({ p, l: away.merged.filter((x) => x.plan === p.id) }))
    .filter((x) => x.l.length)
    .sort((a, b) => Number(a.p.id === "deps") - Number(b.p.id === "deps") || b.l.length - a.l.length);
  const deps = m.pulls.filter((p) => p.author === DEPENDABOT && p.state === "open");
  const failing = deps.filter((p) => p.checks === "FAILURE").length;

  return (
    <>
      <header className="hero">
        <Network />
        <div className="hero-text">
          <h1>
            <Flaps n={d.todo.length} pad={2} />
            <span>{d.todo.length === 1 ? "thing needs you" : "things need you"}</span>
          </h1>
          <p>
            Since you left {age(m.w.awaySince, m.now)}: <b>{human.length} merged</b>, {away.opened.length} opened,{" "}
            {plural(away.closed.length, "issue")} closed
          </p>
        </div>
      </header>
      <div className="tiles">
        {(["merge", "review", "ask", "fix", "decide"] as const)
          .filter((a) => n[a])
          .map((a, i) => (
            <motion.button
              key={a}
              type="button"
              className={`tile a-${a}`}
              aria-pressed={filter === a}
              onClick={() => set({ filter: filter === a ? null : a })}
              initial={{ opacity: 0, y: 26, rotateX: -35 }}
              animate={{ opacity: 1, y: 0, rotateX: 0 }}
              transition={{ delay: 0.16 + i * 0.06, type: "spring", stiffness: 260, damping: 22 }}
              whileTap={{ scale: 0.96 }}
            >
              <Pattern act={a} />
              <Icon n={a} />
              <b>{n[a]}</b>
              <span>{LABEL[a]}</span>
            </motion.button>
          ))}
      </div>
      {filter && (
        <div className="only">
          <span>
            Only <b>{LABEL[filter]}</b>: {list.length} of {d.todo.length}
          </span>
          <button type="button" className="btn" onClick={() => set({ filter: null })}>
            <Icon n="x" />
            Show everything
          </button>
        </div>
      )}
      <div className="rows">
        <AnimatePresence mode="popLayout">
          {list.map((x, i) => (
            <Row key={x.key} d={x} index={i} />
          ))}
        </AnimatePresence>
        {!list.length && (
          <p className="empty">{filter ? "Nothing left here." : "Nothing here. Take something from “Ready to hand off”."}</p>
        )}
      </div>
      {!filter && (
        <>
          {back.length > 0 && (
            <Section title="Back from your agents">
              <div className="cards">
                {back.map((r) => (
                  <RunCard key={r.id} r={r} />
                ))}
              </div>
            </Section>
          )}
          <Section title="Ready to hand off" side={<span className="soft">nobody on it, nothing in the way</span>}>
            <div className="rows">
              {m
                .ready()
                .slice(0, 4)
                .map((x) => (
                  <ReadyRow key={x.key} k={x.key} weight={x.weight} />
                ))}
            </div>
          </Section>
          {d.wait.length > 0 && (
            <Section title="You’re waiting on">
              <div className="rows">
                {d.wait.map((x, i) => (
                  <Row key={x.key} d={x} min index={i} />
                ))}
              </div>
            </Section>
          )}
          <Section
            title="Merged while you were away"
            side={
              <span className="soft">
                since {new Date(m.w.awaySince).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" })}
              </span>
            }
          >
            {moved.length ? (
              <div className="moved">
                {moved.map(({ p, l }) => (
                  <section key={p.id} className="glass" style={planStyle(p)}>
                    <header>
                      <Ring id={p.id} size="m" />
                      <button type="button" onClick={() => toPlan(p.id)}>
                        {p.name}
                      </button>
                      <b>{l.length}</b>
                    </header>
                    {p.road && <Strip id={p.id} max={12} />}
                    <ul>
                      {l.slice(0, 4).map((x) => (
                        <li key={x.key}>
                          <button type="button" onClick={() => select(x.key)}>
                            {x.title}
                          </button>
                        </li>
                      ))}
                    </ul>
                    {l.length > 4 && (
                      <button type="button" className="soft" onClick={() => set({ view: "time", by: "plan" })}>
                        {l.length - 4} more on the timeline
                      </button>
                    )}
                  </section>
                ))}
              </div>
            ) : (
              <p className="empty">Nothing was merged.</p>
            )}
          </Section>
          <Section title="Can wait">
            <div className="rows">
              {d.parked.map((x, i) => (
                <Row key={x.key} d={x} min index={i} />
              ))}
              {deps.length > 0 && (
                <Row
                  min
                  d={
                    {
                      key: "plan:deps",
                      act: failing ? "fix" : "done",
                      verb: "",
                      why: `${deps.length} open, ${failing} failing their checks`,
                      by: [],
                      weight: 0,
                    } satisfies Duty
                  }
                />
              )}
            </div>
          </Section>
        </>
      )}
      <p className="foot">
        <kbd>j</kbd>
        <kbd>k</kbd> move <kbd>o</kbd> open on GitHub <kbd>a</kbd> hand to an agent <kbd>[</kbd>
        <kbd>]</kbd> back and forward <kbd>1</kbd> to <kbd>5</kbd> switch view <kbd>/</kbd> find
      </p>
    </>
  );
}

export function ReadyRow({ k, weight }: { k: string; weight: number }) {
  const m = useModel();
  const on = useUI((s) => s.sel === k);
  return (
    <article
      className={`row min a-start${on ? " sel" : ""}`}
      data-key={k}
      tabIndex={0}
      onClick={(e) => select(k, { from: e.currentTarget })}
      onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && select(k, { from: e.currentTarget })}
    >
      <Sign act="start" />
      <div className="bd">
        <div className="t">{m.title(k)}</div>
        <Chain k={k} weight={weight} />
      </div>
      <div className="e">
        <HandOff k={k} label="Hand off" />
      </div>
    </article>
  );
}
