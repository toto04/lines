import { motion } from "motion/react";
import { Fragment, type Ref, useState } from "react";
import { flushSync } from "react-dom";
import { type Duty, type Model, PHASES, type Row, refText, rowsOf, uniq, type Work } from "../../shared/logic";
import type { Key } from "../../shared/types";
import { select, set, useModel, useUI } from "../state";
import { cx, Face, Flow, flow, Item, Mini, Ring, Seg, Swap, Take } from "../ui/bits";
import { Icon } from "../ui/icons";

/** So many cards of a group are there from the start. */
const FEW = 4;
const NOBODY = "nobody";
const AGENTS = "agents";
const person = (u: string) => `@${u}`;
/** What a filter leaves. */
const fits = (w: Work, f: string | null) =>
  !f || (f === NOBODY ? !w.who.length : f === AGENTS ? w.agents.length > 0 : w.who.some((u) => person(u) === f));

const DAY = 864e5;
/** Rounded like every other age on the page. */
const days = (m: Model, w: Work) => {
  const d = (m.now - +new Date(w.since)) / DAY;
  return d < 1 ? 0 : Math.round(d);
};
const since = (m: Model, w: Work) => {
  const d = days(m, w);
  return (
    <time dateTime={w.since} className={cx(w.late && "late")} title={w.late ? "Longer than usual" : undefined}>
      {d ? `${d}d` : "today"}
    </time>
  );
};
/** The number on GitHub that says where to find it. A to-do has the one it comes from. */
const refOf = (m: Model, k: Key) => {
  const from = m.task(k) ? m.task(k)?.from : m.run(k) ? null : k;
  return from ? refText(from) : "";
};

type Tag = Work["agents"][number];
/** What a card opens: the first thing to do, and that can be the question of an agent instead of what the card is about. */
const opens = (w: Work) => w.duties[0]?.key ?? w.key;
const isOn = (w: Work, sel: string | null) => !!sel && (sel === w.key || w.duties.some((d) => d.key === sel));

const Nobody = ({ size = 24 }: { size?: number }) => (
  <span className="nobody" style={{ width: size, height: size }} aria-hidden="true">
    ?
  </span>
);
const Who = ({ who, size = 24 }: { who: string[]; size?: number }) =>
  who.length ? (
    <span className="faces">
      {who.slice(0, 3).map((u) => (
        <Face key={u} u={u} size={size} />
      ))}
    </span>
  ) : (
    <Nobody size={size} />
  );

export function Board() {
  const m = useModel();
  const by = useUI((s) => s.board);
  const whose = useUI((s) => s.whose);
  const { going, parked } = m.work();
  const me = m.w.me;
  const count = new Map<string, number>();
  for (const w of going) for (const u of w.who) count.set(u, (count.get(u) ?? 0) + 1);
  // The last one of a person may be gone while the filter is still on them.
  const picked = whose?.startsWith("@") ? whose.slice(1) : null;
  if (picked && !count.has(picked)) count.set(picked, 0);
  const people = [...count].filter(([u]) => u !== me).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const free = going.filter((w) => !w.who.length).length;
  const agents = going.filter((w) => w.agents.length).length;
  const yours = going.reduce((n, w) => n + w.duties.length, 0);
  const options: { id: string | null; name: string; n: number; face?: string | null }[] = [
    { id: null, name: "Everything", n: going.length },
    { id: person(me), name: "You", n: count.get(me) ?? 0, face: me },
    { id: NOBODY, name: "Nobody", n: free, face: null },
    ...(agents || whose === AGENTS ? [{ id: AGENTS, name: "With your agents", n: agents }] : []),
    ...people.map(([u, n]) => ({ id: person(u), name: u, n, face: u })),
  ];
  const list = going.filter((w) => fits(w, whose));
  return (
    <>
      <header className="plain-hero">
        <div>
          <h1>
            <span>Everything in the works</span>
          </h1>
          <p className="soft">
            <b>{yours === 1 ? "1 needs you" : `${yours} need you`}</b>, {free} {free === 1 ? "has" : "have"} nobody, and the rest is with
            the others.
          </p>
        </div>
        <div className="controls">
          <Seg
            label="Order"
            value={by}
            options={[
              ["phase", "By phase"],
              ["person", "By person"],
            ]}
            onChange={(v) => set({ board: v })}
          />
        </div>
      </header>
      <div className="whose" role="group" aria-label="Whose">
        {options.map((o) => (
          <button
            key={o.id ?? "all"}
            type="button"
            aria-pressed={whose === o.id}
            onClick={() => set({ whose: whose === o.id ? null : o.id })}
          >
            {o.face === undefined ? null : o.face ? <Face u={o.face} size={24} /> : <Nobody />}
            {o.name} <b>{o.n}</b>
          </button>
        ))}
      </div>
      <Swap id={by}>{by === "phase" ? <Phases l={list} all={!!whose} /> : <Persons l={list} only={picked} />}</Swap>
      <Parked l={parked.filter((w) => fits(w, whose))} />
      <p className="foot plain">
        The days count from the last commit, review or answer, or from when a to-do could be done. <span className="late">This colour</span>{" "}
        means longer than usual. Dependency updates are on Now.
      </p>
    </>
  );
}

function Phases({ l, all }: { l: Work[]; all: boolean }) {
  const [open, setOpen] = useState<string[]>([]);
  // The button goes away, so whoever used the keyboard goes on with the first card that took its place.
  const more = (g: string, w: Work) => {
    flushSync(() => setOpen([...open, g]));
    document.querySelector<HTMLElement>(`.job[data-key="${CSS.escape(opens(w))}"] h3 button`)?.focus();
  };
  return (
    <div className="lanes">
      <div className="phases">
        {PHASES.map((p) => {
          const here = l.filter((w) => w.phase === p.id);
          return (
            <section key={p.id} className="phase" aria-label={p.name}>
              <header>
                <i>{here.length}</i>
                <h2>{p.name}</h2>
                <u />
                <small>{p.says}</small>
              </header>
              <Flow>
                {p.groups.flatMap((g) => {
                  const group = here.filter((w) => w.group === g);
                  if (!group.length) return [];
                  // One more line to say that there is one more would save nothing.
                  const few = all || open.includes(g) || group.length <= FEW + 1 ? group.length : FEW;
                  return [
                    <Item key={g} className="group">
                      {g} <span>{group.length}</span>
                    </Item>,
                    ...group.slice(0, few).map((w) => <Card key={w.key} w={w} />),
                    ...(few < group.length
                      ? [
                          <Item key={`${g}+`}>
                            <button type="button" className="rest" onClick={() => more(g, group[few] as Work)}>
                              {group.length - few} more
                            </button>
                          </Item>,
                        ]
                      : []),
                  ];
                })}
                {!here.length && (
                  <Item key="none" className="soft">
                    Nothing here
                  </Item>
                )}
              </Flow>
            </section>
          );
        })}
      </div>
    </div>
  );
}

function Card({ w, ref }: { w: Work; ref?: Ref<HTMLElement> }) {
  const m = useModel();
  const on = useUI((s) => isOn(w, s.sel));
  const task = m.task(w.key);
  const [first, ...rest] = w.duties;
  const to = opens(w);
  const asked = (a: Tag, d: Duty) => d.key === `run:${a.run.id}`;
  const tag = (a: Tag) => <Agent key={a.run.id} a={a} />;
  const agentsFor = (d: Duty) => w.agents.filter((a) => asked(a, d)).map(tag);
  return (
    <motion.article
      {...flow}
      ref={ref}
      className={cx("job", first && `yours a-${first.act}`, on && "sel")}
      data-key={to}
      tabIndex={-1}
      onClick={(e) => select(to, { from: e.currentTarget })}
    >
      {first && (
        <div className="verb">
          <Icon n={first.act} />
          {first.verb}
        </div>
      )}
      <div className="bd">
        <div className="from">
          <Ring id={m.planOf(w.key) ?? ""} />
          {refOf(m, w.key)}
          {since(m, w)}
        </div>
        <h3>
          {/* The whole card is its target. A click goes on to the card, which opens it. */}
          <button type="button">{m.title(w.key)}</button>
        </h3>
        <Next w={w} />
        <div className="who">
          <Who who={w.who} />
          <span>
            {w.on && <b>{w.on} </b>}
            {w.what}
          </span>
        </div>
        {/* Each question is followed by the way to the agent that asks it. */}
        {first && agentsFor(first)}
        {rest.map((d) => (
          <Fragment key={d.key + d.act}>
            <Also d={d} />
            {agentsFor(d)}
          </Fragment>
        ))}
        {w.agents.filter((a) => !w.duties.some((d) => asked(a, d))).map(tag)}
        {task && !task.assignee && w.group === "Nobody has it" && <Take t={task} />}
      </div>
    </motion.article>
  );
}
/** What comes after it, and whether that waits for it. */
const Next = ({ w }: { w: Work }) => w.next && <div className={cx("holds", !w.holds.length && "soft")}>{w.next}</div>;
/** One more thing the user has to do about the same. */
const Also = ({ d }: { d: Duty }) => (
  <button
    type="button"
    className={`also a-${d.act}`}
    onClick={(e) => {
      e.stopPropagation();
      select(d.key, { from: e.currentTarget });
    }}
  >
    <b>
      <Icon n={d.act} />
      {d.verb}
    </b>
    <span>{d.why}</span>
  </button>
);
/** The user's agent, with the way to its thread. */
function Agent({ a }: { a: Tag }) {
  const text = (
    <>
      <Icon n="agent" />
      {a.text}
    </>
  );
  return a.run.link ? (
    <a
      className={cx("agent-tag", a.tone)}
      href={a.run.link}
      target="_blank"
      rel="noopener noreferrer"
      title="Open its thread in T3 Code"
      onClick={(e) => e.stopPropagation()}
    >
      {text}
    </a>
  ) : (
    <span className={cx("agent-tag", a.tone)}>{text}</span>
  );
}

const ROWS: Record<string, string> = { nobody: "Nobody", several: "Several people" };
function Persons({ l, only }: { l: Work[]; only: string | null }) {
  const m = useModel();
  const rows = rowsOf(l, m.w.me, only);
  const name = (r: Row) => (r.who === m.w.me ? "You" : (ROWS[r.who] ?? r.who));
  return (
    <div className="lanes">
      <div className="who-rows">
        <div className="who-row head" aria-hidden="true">
          <span>Who has it</span>
          {PHASES.map((p) => (
            <span key={p.id}>{p.name}</span>
          ))}
        </div>
        <Flow>
          {rows.map((r) => (
            <motion.section key={r.who} {...flow} className={cx("who-row", r.who === NOBODY && "free")} aria-label={name(r)}>
              <div className="name">
                {r.who === NOBODY ? (
                  <Nobody size={30} />
                ) : r.who === "several" ? (
                  <span className="nobody some" aria-hidden="true">
                    <Icon n="people" />
                  </span>
                ) : (
                  <Face u={r.who} size={30} />
                )}
                <span>
                  <b>{name(r)}</b>
                  <small>
                    {r.own.length} {r.own.length === 1 ? "thing" : "things"}
                  </small>
                </span>
              </div>
              {PHASES.map((p) => {
                const here = r.own.filter((w) => w.phase === p.id);
                return (
                  <div key={p.id} className="cell" {...(here.length && { role: "group", "aria-label": p.name })}>
                    <Flow>
                      {here.map((w) => (
                        <Piece key={w.key} w={w} row={r.who} />
                      ))}
                    </Flow>
                  </div>
                );
              })}
            </motion.section>
          ))}
          {!rows.length && (
            <Item key="none" className="empty">
              Nothing here
            </Item>
          )}
        </Flow>
      </div>
    </div>
  );
}
function Piece({ w, row, ref }: { w: Work; row: string; ref?: Ref<HTMLButtonElement> }) {
  const m = useModel();
  const on = useUI((s) => isOn(w, s.sel));
  const from = refOf(m, w.key);
  const others = w.who.filter((u) => u !== row);
  const duties = row === m.w.me ? w.duties : [];
  const [first] = duties;
  const verbs = uniq(duties.map((d) => d.verb)).map((v) => {
    const n = duties.filter((d) => d.verb === v).length;
    return n > 1 ? `${v} (${n})` : v;
  });
  const what = [w.on, w.what].filter(Boolean).join(" ");
  return (
    <motion.button
      {...flow}
      ref={ref}
      type="button"
      className={cx("piece", first && `yours a-${first.act}`, on && "sel")}
      data-key={opens(w)}
      title={what}
      onClick={(e) => select(opens(w), { from: e.currentTarget })}
    >
      {first && <i>{verbs.join(", ")}</i>}
      <b>{m.title(w.key)}</b>
      <small>
        {from && `${from}, `}
        {since(m, w)}
        {w.agents.length > 0 && <Icon n="agent" />}
      </small>
      {w.next && <small>{w.next}</small>}
      {others.length > 0 && <Who who={others} size={18} />}
    </motion.button>
  );
}

function Parked({ l }: { l: Work[] }) {
  const m = useModel();
  const [open, setOpen] = useState(false);
  if (!l.length) return null;
  return (
    <section className="past sec">
      <button type="button" className="fold" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon n="stop" />
        {l.length} parked, without a commit for a month
        <i />
        <Icon n="fwd" />
      </button>
      <Flow>
        {open && (
          <Item key="list" className="parked">
            {l.map((w) => (
              <div key={w.key}>
                <Mini k={w.key}>
                  {m.title(w.key)} <small className="soft">{[refOf(m, w.key), w.next].filter(Boolean).join(", ")}</small>
                </Mini>
                <Who who={w.who} />
              </div>
            ))}
          </Item>
        )}
      </Flow>
    </section>
  );
}
