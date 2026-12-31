import { motion } from "motion/react";
import { type Ref, useState } from "react";
import { type Model, PHASES, refText, uniq, type Work } from "../../shared/logic";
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
  !f || (f === NOBODY ? !w.who.length : f === AGENTS ? !!w.agent : w.who.some((u) => person(u) === f));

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

const Nobody = ({ size = 24 }: { size?: number }) => (
  <span className="nobody" style={{ width: size, height: size }} aria-hidden="true">
    ?
  </span>
);
const Who = ({ who }: { who: string[] }) =>
  who.length ? (
    <span className="faces">
      {who.slice(0, 3).map((u) => (
        <Face key={u} u={u} size={24} />
      ))}
    </span>
  ) : (
    <Nobody />
  );

export function Board() {
  const m = useModel();
  const by = useUI((s) => s.board);
  const whose = useUI((s) => s.whose);
  const { going, parked } = m.work();
  const me = m.w.me;
  const count = new Map<string, number>();
  for (const w of going) for (const u of w.who) count.set(u, (count.get(u) ?? 0) + 1);
  const others = [...count.keys()].filter((u) => u !== me).sort((a, b) => (count.get(b) ?? 0) - (count.get(a) ?? 0) || a.localeCompare(b));
  const free = going.filter((w) => !w.who.length).length;
  const agents = going.filter((w) => w.agent).length;
  const yours = going.filter((w) => w.duty).length;
  // The last one of a person may be gone while the filter is still on them.
  const picked = whose?.startsWith("@") ? whose.slice(1) : null;
  const people = uniq([...others.slice(0, 6), ...(picked && picked !== me ? [picked] : [])]);
  const options: { id: string | null; name: string; n: number; face?: string | null }[] = [
    { id: null, name: "Everything", n: going.length },
    { id: person(me), name: "You", n: count.get(me) ?? 0, face: me },
    { id: NOBODY, name: "Nobody", n: free, face: null },
    ...(agents || whose === AGENTS ? [{ id: AGENTS, name: "With your agents", n: agents }] : []),
    ...people.map((u) => ({ id: person(u), name: u, n: count.get(u) ?? 0, face: u })),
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
      <Swap id={by}>{by === "phase" ? <Phases l={list} all={!!whose} /> : <Persons l={list} others={others} whose={whose} />}</Swap>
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
                            <button type="button" className="rest" onClick={() => setOpen([...open, g])}>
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
  const on = useUI((s) => s.sel === w.key);
  const task = m.task(w.key);
  const holds = w.holds.filter((k) => m.isOpen(k) || m.task(k));
  return (
    <motion.article
      {...flow}
      ref={ref}
      className={cx("job", w.duty && `yours a-${w.duty.act}`, on && "sel")}
      data-key={w.key}
      tabIndex={0}
      onClick={(e) => select(w.key, { from: e.currentTarget })}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          select(w.key, { from: e.currentTarget });
        }
      }}
    >
      {w.duty && (
        <div className="verb">
          <Icon n={w.duty.act} />
          {w.duty.verb}
        </div>
      )}
      <div className="bd">
        <div className="from">
          <Ring id={m.planOf(w.key) ?? ""} />
          {refOf(m, w.key)}
          {since(m, w)}
        </div>
        <h3>{m.title(w.key)}</h3>
        {holds.length > 0 && (
          <div className="holds">
            Holds up {m.task(holds[0] as Key) ? `“${m.title(holds[0] as Key)}”` : refText(holds[0] as Key)}
            {holds.length > 1 && ` and ${holds.length - 1} more`}
          </div>
        )}
        <div className="who">
          <Who who={w.who} />
          <span>
            {w.on && <b>{w.on} </b>}
            {w.what}
          </span>
        </div>
        {w.agent && <Agent a={w.agent} />}
        {task && !task.assignee && w.group === "Nobody has it" && <Take t={task} />}
      </div>
    </motion.article>
  );
}
/** The user's agent, with the way to its thread. */
function Agent({ a }: { a: NonNullable<Work["agent"]> }) {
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

function Persons({ l, others, whose }: { l: Work[]; others: string[]; whose: string | null }) {
  const m = useModel();
  // Whoever is picked is there alone. With another filter, everybody with something in it is.
  const rows = [m.w.me, null, ...others].filter((u) => (whose?.startsWith("@") ? u && person(u) === whose : true));
  const has = rows.map((u) => ({ u, own: l.filter((w) => (u ? w.who.includes(u) : !w.who.length)) })).filter((x) => x.own.length);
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
          {has.map(({ u, own }) => (
            <motion.section key={u ?? NOBODY} {...flow} className={cx("who-row", !u && "free")}>
              <div className="name">
                {u ? <Face u={u} size={30} /> : <Nobody size={30} />}
                <span>
                  <b>{u === m.w.me ? "You" : (u ?? "Nobody")}</b>
                  <small>
                    {own.length} {own.length === 1 ? "thing" : "things"}
                  </small>
                </span>
              </div>
              {PHASES.map((p) => (
                <div key={p.id} className="cell">
                  <Flow>
                    {own
                      .filter((w) => w.phase === p.id)
                      .map((w) => (
                        <Piece key={w.key} w={w} mine={u === m.w.me} />
                      ))}
                  </Flow>
                </div>
              ))}
            </motion.section>
          ))}
          {!has.length && (
            <Item key="none" className="empty">
              Nothing here
            </Item>
          )}
        </Flow>
      </div>
    </div>
  );
}
function Piece({ w, mine, ref }: { w: Work; mine: boolean; ref?: Ref<HTMLButtonElement> }) {
  const m = useModel();
  const on = useUI((s) => s.sel === w.key);
  const from = refOf(m, w.key);
  return (
    <motion.button
      {...flow}
      ref={ref}
      type="button"
      className={cx("piece", mine && w.duty && `yours a-${w.duty.act}`, on && "sel")}
      data-key={w.key}
      title={[w.on, w.what].filter(Boolean).join(" ")}
      onClick={(e) => select(w.key, { from: e.currentTarget })}
    >
      <b>{m.title(w.key)}</b>
      <small>
        {from && `${from}, `}
        {since(m, w)}
        {w.agent && <Icon n="agent" />}
      </small>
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
                  {m.title(w.key)} <small className="soft">{refOf(m, w.key)}</small>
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
