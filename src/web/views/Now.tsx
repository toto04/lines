import { motion } from "motion/react";
import type { Ref } from "react";
import { age, DEPENDABOT, type Duty, plural } from "../../shared/logic";
import type { Action } from "../../shared/types";
import { select, set, toPlan, useModel, useUI } from "../state";
import { Chain, Flaps, Flow, flow, HandOff, HaveReviewed, Item, planStyle, Ring, Row, Section, Sign, Strip, Take } from "../ui/bits";
import { Icon } from "../ui/icons";
import { Network } from "../ui/Network";
import { Pattern } from "../ui/Pattern";
import { RunCard } from "./Agents";

const LABEL: Partial<Record<Action, string>> = {
  agent: "Answer an agent",
  merge: "Merge",
  review: "Review",
  ask: "Ask for review",
  fix: "Fix",
  decide: "Decide or do",
};
const group = (a: Action): Action => (a === "hand" ? "decide" : a);

export function Now() {
  const m = useModel();
  const filter = useUI((s) => s.filter);
  const d = m.board();
  const start = m.machine ? "Ready to hand off" : "Ready to start";
  const n: Partial<Record<Action, number>> = {};
  for (const x of d.todo) n[group(x.act)] = (n[group(x.act)] ?? 0) + 1;
  const list = d.todo.filter((x) => !filter || group(x.act) === filter);
  const back = m.waiting().filter((r) => r.kind !== "rabbit-trigger" && !m.needsAnswer(r));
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
            {away.finished.length > 0 && (
              <>
                . Finished: <b>{away.finished.map((x) => x.plan.name).join(", ")}</b>
              </>
            )}
          </p>
        </div>
      </header>
      <div className="tiles">
        <Flow>
          {(["agent", "merge", "review", "ask", "fix", "decide"] as const)
            .filter((a) => n[a])
            .map((a) => (
              <motion.button
                key={a}
                {...flow}
                layout
                type="button"
                className={`tile a-${a}`}
                aria-pressed={filter === a}
                onClick={() => set({ filter: filter === a ? null : a })}
                whileTap={{ scale: 0.96 }}
              >
                <Pattern act={a} />
                <motion.i layout="position" transition={flow.transition}>
                  <Icon n={a} />
                </motion.i>
                <motion.b layout="position" transition={flow.transition}>
                  {n[a]}
                </motion.b>
                <motion.span layout="position" transition={flow.transition}>
                  {LABEL[a]}
                </motion.span>
              </motion.button>
            ))}
        </Flow>
      </div>
      <Flow>
        {filter && (
          <motion.div key="only" {...flow} className="only">
            <span>
              Only <b>{LABEL[filter]}</b>: {list.length} of {d.todo.length}
            </span>
            <button type="button" className="btn" onClick={() => set({ filter: null })}>
              <Icon n="x" />
              Show everything
            </button>
          </motion.div>
        )}
        <motion.div key="todo" {...flow} className="rows">
          <Flow>
            {list.map((x) => (
              <Row key={x.key} d={x} />
            ))}
            {!list.length && (
              <motion.p key="empty" {...flow} className="empty">
                {filter ? "Nothing left here." : `Nothing here. Take something from “${d.free.length ? "Anyone can take" : start}”.`}
              </motion.p>
            )}
          </Flow>
        </motion.div>
        {!filter && back.length > 0 && (
          <Section key="back" title="Back from your agents">
            <div className="cards">
              <Flow>
                {back.map((r) => (
                  <RunCard key={r.id} r={r} />
                ))}
              </Flow>
            </div>
          </Section>
        )}
        {!filter && d.agents.length > 0 && (
          <Section key="agents" title="With your agents" side={<span className="soft">nothing for you to do yet</span>}>
            <Rows l={d.agents} />
          </Section>
        )}
        {!filter && d.mine.length > 0 && (
          <Section key="mine" title="Assigned to you" side={<span className="soft">no pull request yet</span>}>
            <div className="rows">
              <Flow>
                {d.mine.map((x) => (
                  <ReadyRow key={x.key} k={x.key} weight={x.weight} act={x.act} why={x.why} />
                ))}
              </Flow>
            </div>
          </Section>
        )}
        {!filter && d.free.length > 0 && (
          <Section key="free" title="Anyone can take" side={<span className="soft">outside GitHub, and nobody has it</span>}>
            <div className="rows">
              <Flow>
                {d.free.map((x) => {
                  const t = m.task(x.key);
                  return <Row key={x.key} d={x} min side={t && <Take t={t} />} />;
                })}
              </Flow>
            </div>
          </Section>
        )}
        {!filter && d.unasked.length > 0 && (
          <Section key="unasked" title="Open for review" side={<span className="soft">nobody was asked by name</span>}>
            <div className="rows">
              <Flow>
                {d.unasked.map((x) => (
                  <Row key={x.key} d={x} min side={<HaveReviewed k={x.key} />} />
                ))}
              </Flow>
            </div>
          </Section>
        )}
        {!filter && d.ready.length > 0 && (
          <Section key="ready" title={start} side={<span className="soft">nobody on it, nothing in the way</span>}>
            <div className="rows">
              <Flow>
                {d.ready.slice(0, 4).map((x) => (
                  <ReadyRow key={x.key} k={x.key} weight={x.weight} />
                ))}
              </Flow>
            </div>
          </Section>
        )}
        {!filter && d.later.length > 0 && (
          <Section key="later" title="By hand, after a merge" side={<span className="soft">comes up by itself</span>}>
            <Rows l={d.later} />
          </Section>
        )}
        {!filter && d.wait.length > 0 && (
          <Section key="wait" title="You’re waiting on">
            <Rows l={d.wait} />
          </Section>
        )}
        {!filter && d.elsewhere.length > 0 && <Elsewhere key="elsewhere" l={d.elsewhere} />}
        {!filter && (
          <Section
            key="moved"
            title="Merged while you were away"
            side={
              <span className="soft">
                since {new Date(m.w.awaySince).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" })}
              </span>
            }
          >
            {moved.length ? (
              <div className="moved">
                <Flow>
                  {moved.map(({ p, l }) => (
                    <motion.section key={p.id} {...flow} className="glass" style={planStyle(p)}>
                      <header>
                        <Ring id={p.id} size="m" />
                        <button type="button" onClick={() => toPlan(p.id)}>
                          {p.name}
                          {m.finished(p.id) && <small>Finished</small>}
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
                    </motion.section>
                  ))}
                </Flow>
              </div>
            ) : (
              <p className="empty">Nothing was merged.</p>
            )}
          </Section>
        )}
        {!filter && (d.parked.length > 0 || deps.length > 0) && (
          <Section key="parked" title="Can wait">
            <Rows
              l={[
                ...d.parked,
                ...(deps.length
                  ? [
                      {
                        key: "plan:deps",
                        act: failing ? "fix" : "done",
                        verb: "",
                        why: `${deps.length} open, ${failing} failing their checks`,
                        by: [],
                        weight: 0,
                      } satisfies Duty,
                    ]
                  : []),
              ]}
            />
          </Section>
        )}
        <motion.p key="foot" {...flow} className="foot">
          <kbd>j</kbd>
          <kbd>k</kbd> move <kbd>o</kbd> open on GitHub {m.machine && <kbd>a</kbd>} {m.machine && "hand to an agent "}
          <kbd>[</kbd>
          <kbd>]</kbd> back and forward <kbd>1</kbd> to <kbd>5</kbd> switch view <kbd>/</kbd> find
        </motion.p>
      </Flow>
    </>
  );
}

/** Everybody else's pull requests, folded away. Nothing here is for the user, but it should be possible to look. */
function Elsewhere({ l, ref }: { l: Duty[]; ref?: Ref<HTMLElement> }) {
  const open = useUI((s) => s.elsewhere);
  return (
    <motion.section {...flow} ref={ref} className="past sec">
      <button type="button" className="fold" aria-expanded={open} onClick={() => set({ elsewhere: !open })}>
        <Icon n="people" />
        {plural(l.length, "more pull request")} by the others
        <i />
        <Icon n="fwd" />
      </button>
      <Flow>
        {open && (
          <Item key="list">
            <Rows l={l} />
          </Item>
        )}
      </Flow>
    </motion.section>
  );
}

const Rows = ({ l }: { l: Duty[] }) => (
  <div className="rows">
    <Flow>
      {l.map((x) => (
        <Row key={x.key} d={x} min />
      ))}
    </Flow>
  </div>
);

/** An issue that an agent could take. */
export function ReadyRow({
  k,
  weight,
  act = "start",
  why,
  ref,
}: {
  k: string;
  weight: number;
  act?: Action;
  why?: string;
  ref?: Ref<HTMLElement>;
}) {
  const m = useModel();
  const on = useUI((s) => s.sel === k);
  return (
    <motion.article
      {...flow}
      ref={ref}
      className={`row min a-${act}${on ? " sel" : ""}`}
      data-key={k}
      tabIndex={0}
      onClick={(e) => select(k, { from: e.currentTarget })}
      onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && select(k, { from: e.currentTarget })}
    >
      <Sign act={act} />
      <div className="bd">
        <div className="t">{m.title(k)}</div>
        {why && <div className="why">{why}</div>}
        <Chain k={k} weight={weight} />
      </div>
      <div className="e">
        <HandOff k={k} label="Hand off" />
      </div>
    </motion.article>
  );
}
