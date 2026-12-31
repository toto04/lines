/** Small pieces every view uses. A solid sign is an action, a ring is a plan, a stop is an issue, a capsule is a PR. */
import { AnimatePresence, type HTMLMotionProps, motion } from "motion/react";
import { type CSSProperties, lazy, type ReactNode, type Ref, Suspense, useEffect, useState } from "react";
import { AGENT, ANSWERS, age, type Duty, doing, plural, refText } from "../../shared/logic";
import type { Action, Key, Plan, Pull, Rabbit, Run, Task } from "../../shared/types";
import { github, select, send, set, toast, toPlan, useModel, useUI } from "../state";
import { sparksFrom } from "./effects";
import { Icon } from "./icons";
import { Pattern } from "./Pattern";

export const planStyle = (p?: Plan) => ({ "--c": `var(--${p?.color ?? "stream"})` }) as CSSProperties;
/**
 * How rows, cards and sections come, go and make room. Everything on a page has to use it: what doesn't would jump to its
 * new place while the rest slides there. The rest starts at once and together. What is new waits until there is room.
 * Motion writes `opacity` and `transform` on these. A CSS transition on one of the two would play the same change again as
 * soon as Motion is done, so the stylesheet dims them with `filter` instead.
 */
export const flow = {
  layout: "position",
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0, transition: { duration: 0.18, ease: "easeInOut" } },
  transition: { duration: 0.28, ease: "easeInOut", delay: 0.1, layout: { duration: 0.36, ease: [0.4, 0, 0.1, 1], delay: 0 } },
} as const;
/** Children that come and go. What is there from the start doesn't fade in, because the page does that already. */
export const Flow = ({ children }: { children: ReactNode }) => (
  <AnimatePresence mode="popLayout" initial={false}>
    {children}
  </AnimatePresence>
);
/** Something in a `Flow` that has no element of its own to animate. */
export const Item = (p: HTMLMotionProps<"div">) => <motion.div {...flow} {...p} />;
/**
 * One thing in place of another. The old one fades where it was while the new one comes, each as a whole: what comes and
 * goes inside belongs in a `Flow`, or it would fade a second time.
 */
export const Swap = ({ id, className, children }: { id: string; className?: string; children: ReactNode }) => (
  <AnimatePresence mode="popLayout" initial={false}>
    <motion.div
      key={id}
      className={className}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: { duration: 0.14, ease: "easeInOut" } }}
      transition={{ duration: 0.24, ease: "easeInOut", delay: 0.05 }}
    >
      {children}
    </motion.div>
  </AnimatePresence>
);

/** What an agent does with something right now. */
export function AgentTag({ r }: { r: Run }) {
  const { tone, text } = doing(r, useModel().w.box);
  return (
    <span className={cx("agent-tag", tone)}>
      <Icon n="agent" />
      {text}
    </span>
  );
}
/** Somebody else's agent is on this. More than that nobody else gets to know. */
export function TheirAgents({ k }: { k: Key }) {
  const m = useModel();
  const l = m.theirAgents(k);
  if (!l.length) return null;
  return (
    <span className="agent-tag waits theirs">
      {l.slice(0, 3).map((b) => (
        <Face key={b.who} u={b.who} size={20} />
      ))}
      {m.theirs(k)}, since {age(m.theirsSince(k), m.now)}
    </span>
  );
}
/** One tap answers an agent. */
export function Answers({ r }: { r: Run }) {
  const q = useModel().question(r.id);
  const [text, setText] = useState("");
  if (!q) return null;
  const answer = async (a: string, el: Element) => {
    const sparks = sparksFrom(el, "--agent");
    if (a.trim() && (await send(`questions/${q.id}/answer`, { text: a.trim() }))) {
      sparks();
      toast(r.thread ? "Answer sent to the agent" : "Answer saved. The agent will ask for it.");
    }
  };
  return (
    <div className="answers" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      {q.options.map((o, i) => (
        <button key={o} type="button" className={cx("btn", !i && "p a-agent")} onClick={(e) => void answer(o, e.currentTarget)}>
          {o}
        </button>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void answer(text, e.currentTarget);
        }}
      >
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Or write an answer" aria-label="Your answer" />
        <button type="submit" className="square" aria-label="Send the answer" disabled={!text.trim()}>
          <Icon n="send" />
        </button>
      </form>
    </div>
  );
}
export const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(" ");

export function Ring({ id, size = "" }: { id: string; size?: "" | "m" | "l" }) {
  const p = useModel().plans.get(id);
  return p ? (
    <span className={cx("ring", size)} style={planStyle(p)} title={p.name}>
      {p.code}
    </span>
  ) : null;
}
export function Face({ u, size = 28 }: { u: string; size?: number }) {
  const [bad, setBad] = useState(false);
  return bad || u === "ghost" ? (
    <span className="face" style={{ width: size, height: size }} title={u}>
      {u.slice(0, 2)}
    </span>
  ) : (
    <img
      className="face"
      src={`https://github.com/${encodeURIComponent(u)}.png?size=${size * 2}`}
      width={size}
      height={size}
      alt={u}
      title={u}
      loading="lazy"
      onError={() => setBad(true)}
    />
  );
}
export const Chip = ({ a, children }: { a: Action; children?: ReactNode }) => (
  <span className={`chip a-${a}`}>{children ?? <Icon n={a} />}</span>
);

const parser = () => import("./Markdown");
const Markdown = lazy(parser);
// Already there when the first text opens, which would change its size otherwise.
setTimeout(() => void parser().catch(() => {}), 1200);
/** Text by an agent or by you, as Markdown. It reads fine as plain text until the parser is there. */
export const Md = ({ text, className }: { text: string; className?: string }) => (
  <div className={cx("md", className)}>
    <Suspense fallback={<p className="pre">{text}</p>}>
      <Markdown text={text} />
    </Suspense>
  </div>
);

/** One tap asks somebody for a review on GitHub. */
export function AskReview({ p, max = 4 }: { p: Pull; max?: number }) {
  const m = useModel();
  const [all, setAll] = useState(false);
  const asking = m.asking(p.key);
  const people = m.candidates(p).filter((u) => !p.requested.includes(u));
  // The user's machine does the asking.
  if (!people.length || !m.machine) return null;
  return (
    // It gets taller. As a part of the layout it tells the rows below, so they slide too.
    <motion.div layout="position" transition={flow.transition} className="ask-row">
      {people.slice(0, all ? 40 : max).map((u) => {
        const on = asking.includes(u);
        return (
          <button
            key={u}
            type="button"
            className={cx("btn", on && "on")}
            disabled={on}
            title={`Ask ${u} for a review on GitHub`}
            onClick={async (e) => {
              e.stopPropagation();
              const sparks = sparksFrom(e.currentTarget, "--ask");
              if (await send("runs", { kind: "ask-review", on: p.key, brief: u })) {
                sparks();
                toast(`Asking ${u} for a review`);
              }
            }}
          >
            <Face u={u} size={22} />
            {on ? "Asking…" : u}
          </button>
        );
      })}
      {people.length > max && (
        <button
          type="button"
          className="quiet"
          onClick={(e) => {
            e.stopPropagation();
            setAll(!all);
          }}
        >
          {all ? "Fewer" : `${people.length - max} more`}
        </button>
      )}
    </motion.div>
  );
}

export function Sign({ act, verb, big }: { act: Action; verb?: string; big?: boolean }) {
  return (
    <div className={cx("sign", `a-${act}`, big && "big")}>
      <Pattern act={act} />
      <Icon n={act} />
      {verb && <span>{verb}</span>}
    </div>
  );
}

/** Anything that leads to something else. */
export function Go({ k, className, children, title }: { k: Key; className?: string; children: ReactNode; title?: string }) {
  return (
    <button
      type="button"
      className={cx("go", className)}
      data-key={k}
      title={title}
      onClick={(e) => {
        e.stopPropagation();
        select(k, { from: e.currentTarget });
      }}
    >
      {children}
    </button>
  );
}
export function GitHubLink({ k, children }: { k: Key; children?: ReactNode }) {
  const u = github(k);
  if (!u) return null;
  return (
    <a
      className={children ? "btn" : "square"}
      href={u}
      target="_blank"
      rel="noopener"
      aria-label={children ? undefined : `Open ${refText(k)} on GitHub`}
      title="Open on GitHub"
      onClick={(e) => e.stopPropagation()}
    >
      <Icon n="out" />
      {children}
    </a>
  );
}

/** Approving and merging takes one visit to GitHub. */
export const MERGE_TOO = "Once you approve it, you can merge it there too";

/** PR → issue → plan. Every part leads somewhere. */
export function Chain({ k, weight = 0 }: { k: Key; weight?: number }) {
  const m = useModel();
  const t = m.task(k);
  const p = m.pull(k);
  const plan = m.plans.get(m.planOf(k) ?? "");
  const r = m.run(k);
  const from = r ? [r.pr, r.on].find((x) => x && m.byKey.has(x)) : t?.from;
  return (
    <div className="chain" style={planStyle(plan)}>
      {t || r ? (
        from && (
          <span>
            <Go k={from}>{refText(from)}</Go>
          </span>
        )
      ) : (
        <span>{refText(k)}</span>
      )}
      {p?.closes.slice(0, 2).map((c) => (
        <span key={c}>
          closes&nbsp;<Go k={c}>{refText(c)}</Go>
        </span>
      ))}
      {plan && (
        <span>
          <Go k={`plan:${plan.id}`} className="tag">
            <Ring id={plan.id} />
            {plan.name}
          </Go>
        </span>
      )}
      {weight > 0 && <span className="opens">{weight === 1 ? "1 issue waits" : `${weight} issues wait`} on it</span>}
    </div>
  );
}

/**
 * What comes before and after a merge, on the row of the pull request: things to do by hand and other merges, in one line.
 * And the other way round, what may be merged after a to-do. They are one job, so none is shown without the others.
 */
function Order({ k }: { k: Key }) {
  const m = useModel();
  const p = m.pull(k);
  const t = m.task(k);
  const l: [string, Key][] = [];
  const byHand = (when: string, x: Key) => {
    const has = m.task(x)?.assignee;
    return has === m.w.me ? `${when}, by hand` : has ? `${when} ${has}, by hand` : `${when}, by hand (nobody has it yet)`;
  };
  // Further down the line. The panel has all of it.
  let later = 0;
  if (p) {
    const { before, after, next } = m.steps(p);
    later = after.length - next.length;
    // Only the better order: without it the merge would have to wait, and this row would be further down.
    for (const x of before) l.push([m.task(x) ? byHand("First", x) : m.between(x, p.key)?.must ? "First merge" : "Better first", x]);
    for (const x of next) l.push([m.task(x) ? byHand("Then", x) : "Then merge", x]);
  } else if (t)
    for (const g of m.order(t).next) {
      const q = m.pull(g);
      // Everything else is ready, so this is all that holds it up.
      const last = !!q && m.need(q)?.act === "wait" && !m.held(q).length;
      l.push([!q ? "Opens the way to" : last ? "Then you can merge" : "Has to come before merging", g]);
    }
  if (!l.length) return null;
  return (
    <div className={cx("order", l.every(([, x]) => m.pull(x)) && "pulls")}>
      {l.slice(0, 3).map(([rel, x]) => (
        <Go key={x} k={x}>
          <Mark k={x} />
          <span>
            <small>{m.pull(x) ? `${rel} ${refText(x)}` : rel}</small> {m.title(x)}
          </span>
        </Go>
      ))}
      {l.length > 3 && <span className="soft">and {l.length - 3 + later} more</span>}
      {l.length <= 3 && later > 0 && <span className="soft">{later} more after that</span>}
    </div>
  );
}
/** Takes a to-do that nobody has, wherever it's shown. */
export const Take = ({ t, main }: { t: Task; main?: boolean }) => (
  <button
    type="button"
    className={cx("btn take", main && "p a-hand")}
    aria-label={`I’ll do it: ${t.title}`}
    onClick={async (e) => {
      e.stopPropagation();
      const sparks = sparksFrom(e.currentTarget, "--decide");
      if (!(await send(`tasks/${t.id}/take`))) return;
      sparks();
      toast("It’s yours now", `task:${t.id}`);
    }}
  >
    <Icon n="hand" />
    I’ll do it
  </button>
);
/** Marks a to-do as done, wherever it's shown. */
export async function finish(t: Task, el: Element) {
  const sparks = sparksFrom(el, "--decide");
  if (!(await send(`tasks/${t.id}`, { state: "done" }))) return;
  sparks();
  toast("Done. Update the issue too, so the others know.");
}

/** One plan as a line of stops. `max` shortens the done part into one bar. */
export function Strip({ id, max }: { id: string; max?: number }) {
  const m = useModel();
  const l = m.line(id);
  const done = l.filter((s) => s.state === "done").length;
  const rest = l.filter((s) => s.state !== "done");
  return (
    <span className={cx("strip", !!max && "short")} style={planStyle(m.plans.get(id))}>
      {max
        ? done > 0 && <span className="st fill" style={{ "--n": Math.max(1, Math.round((done / l.length) * max)) } as CSSProperties} />
        : null}
      {(max ? rest.slice(0, max) : l).map((s) => (
        <span key={s.issue.key} className={`st ${s.state}`} title={`${refText(s.issue.key)} ${s.issue.title}`}>
          <i />
        </span>
      ))}
    </span>
  );
}

export function Mark({ k }: { k: Key }) {
  const m = useModel();
  if (k.startsWith("plan:")) return <Ring id={k.slice(5)} />;
  if (k.startsWith("person:")) return <Face u={k.slice(7)} />;
  if (k.startsWith("run:")) return <Chip a="agent" />;
  return (
    <svg className="mark" viewBox="0 0 28 28" aria-hidden="true">
      <Glyph k={k} m={m} />
    </svg>
  );
}
export function Glyph({ k, m }: { k: Key; m: ReturnType<typeof useModel> }) {
  if (k.startsWith("task:")) {
    // Solid is something to do. One that waits for a merge is only an outline.
    const t = m.task(k);
    const act = t ? m.taskAct(t) : "hand";
    if (act === "wait")
      return <path d="M14 5.500l8.500 8.500-8.500 8.500L5.500 14z" fill="var(--panel)" stroke="var(--decide)" strokeWidth="3" />;
    return <path d="M14 4l10 10-10 10L4 14z" fill={act === "done" ? "var(--stream)" : "url(#g-decide)"} />;
  }
  const c = `var(--${m.plans.get(m.planOf(k) ?? "")?.color ?? "stream"})`;
  // A ring is a plan, and this issue is the whole plan.
  if (m.openRoot(k))
    return (
      <g fill="var(--panel)" stroke={c} strokeWidth="3">
        <circle cx="14" cy="14" r="11" />
        <circle cx="14" cy="14" r="4.500" />
      </g>
    );
  const i = m.byKey.get(k);
  if (!i) return null;
  if (i.type === "pull")
    return (
      <rect
        x="3"
        y="8"
        width="22"
        height="12"
        rx="6"
        fill={i.state === "open" ? "var(--panel)" : c}
        stroke={i.state === "closed" ? "var(--stream)" : c}
        strokeWidth="3.5"
      />
    );
  const s = m.state(i);
  return (
    <>
      <circle
        cx="14"
        cy="14"
        r={s === "blocked" ? 6 : 8}
        fill={s === "done" ? c : s === "pr" ? "var(--ink)" : "var(--panel)"}
        stroke={s === "blocked" ? "var(--stream)" : c}
        strokeWidth={s === "blocked" ? 3 : 4}
      />
      {s === "taken" && <Half />}
    </>
  );
}

/** Half full: somebody else has started. */
export const Half = () => <path d="M14 7a7 7 0 0 1 0 14z" fill="var(--ink)" />;

/* CodeRabbit */
export function useNow(every = 1000) {
  const [n, setN] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setN(Date.now()), every);
    return () => clearInterval(t);
  }, [every]);
  return n;
}
/** `what`: for the message that it's copied. */
export const Copy = ({ text, what }: { text: string; what: string }) => (
  <button
    type="button"
    className="btn"
    onClick={() =>
      void navigator.clipboard.writeText(text).then(
        () => toast(`${what} copied`),
        () => toast("Copying is blocked here. Select the text instead."),
      )
    }
  >
    <Icon n="copy" />
    Copy
  </button>
);
export const countdown = (to: string, now: number) => {
  const s = Math.max(0, Math.round((+new Date(to) - now) / 1000));
  return s >= 3600
    ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
    : s >= 60
      ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`
      : `${s}s`;
};
export function rabbitText(r: Rabbit, now = Date.now()): { short: string; long: string; tone: string } {
  const open = `${r.open ? ` ${plural(r.open, "comment")} still open.` : ""}${r.extra ? ` ${plural(r.extra, "more finding")} in its review’s text.` : ""}`;
  switch (r.state) {
    case "clean":
      return {
        short: "",
        long: `${r.total ? `All ${plural(r.total, "comment")} resolved.` : "Reviewed, no comments."}${open}`,
        tone: "clean",
      };
    case "found":
      return {
        short: String(r.open),
        long: `${plural(r.open, "comment")} open${r.total > r.open ? `, ${r.total - r.open} resolved` : ""}.${r.stale ? " It hasn’t looked at the latest commits." : ""}${r.extra ? ` ${plural(r.extra, "more finding")} in its review’s text.` : ""}`,
        tone: "found",
      };
    case "running":
      return { short: "", long: `Reviewing now.${open}`, tone: "running" };
    case "limited":
      return r.lifts && +new Date(r.lifts) > now
        ? { short: countdown(r.lifts, now), long: `Out of reviews for now.${open}`, tone: "limited" }
        : { short: "ready", long: `The rate limit is over, but it hasn’t reviewed yet.${open}`, tone: "asleep" };
    case "paused":
      return { short: r.open ? String(r.open) : "", long: `Paused after many commits.${open}`, tone: r.open ? "found" : "asleep" };
    case "skipped":
      return { short: r.open ? String(r.open) : "", long: `Waits to be asked for a review.${open}`, tone: r.open ? "found" : "asleep" };
    default:
      return { short: "", long: r.stale ? "Hasn’t looked at the latest commits." : "Hasn’t looked at this yet.", tone: "asleep" };
  }
}
/** A pill with ears. Up and wiggling: working. Folded: asleep. */
export function RabbitBadge({ r, large }: { r: Rabbit; large?: boolean }) {
  const now = useNow(r.state === "limited" ? 1000 : 60_000);
  const t = rabbitText(r, now);
  return (
    <span className={cx("rabbit", t.tone, large && "large")} title={`CodeRabbit: ${t.long}`}>
      <svg viewBox="0 0 30 34" aria-hidden="true">
        <g className="ear l">
          <path d="M10 17C5 12 4 3 8 2s6 8 5.500 14z" />
          <path className="in" d="M10.200 13C7.800 10 7.300 6 8.500 5.400s2.700 3.600 2.700 7z" />
        </g>
        <g className="ear r">
          <path d="M20 17c5-5 6-14 2-15s-6 8-5.500 14z" />
          <path className="in" d="M19.800 13c2.400-3 2.900-7 1.700-7.600s-2.700 3.600-2.700 7z" />
        </g>
        <ellipse className="head" cx="15" cy="23" rx="10.500" ry="9.500" />
        {t.tone === "clean" ? (
          <path className="face-line" d="M10.500 23l3.200 3.200 6-6.400" />
        ) : t.tone === "asleep" ? (
          <path className="face-line" d="M9.500 22.500h3.400M17 22.500h3.400" />
        ) : (
          <>
            <circle className="eye" cx="11.300" cy="22" r="1.500" />
            <circle className="eye" cx="18.700" cy="22" r="1.500" />
          </>
        )}
      </svg>
      {t.short && <b>{t.short}</b>}
      <span className="sr">CodeRabbit: {t.long}</span>
    </span>
  );
}

/** Departure-board digits. */
export function Flaps({ n, pad = 1 }: { n: number; pad?: number }) {
  const ds = String(n).padStart(pad, "0").split("");
  return (
    <span className="flaps">
      <span className="sr">{n}</span>
      {ds.map((d, i) => (
        <span className="flap" key={ds.length - i} aria-hidden="true">
          <AnimatePresence initial mode="popLayout">
            <motion.span
              key={d}
              initial={{ rotateX: 88, y: "-32%" }}
              animate={{ rotateX: 0, y: 0 }}
              exit={{ rotateX: -88, y: "32%" }}
              transition={{ type: "spring", stiffness: 260, damping: 22, delay: i * 0.07 }}
            >
              {d}
            </motion.span>
          </AnimatePresence>
        </span>
      ))}
    </span>
  );
}

export function Row({ d, min, side, ref }: { d: Duty; min?: boolean; side?: ReactNode; ref?: Ref<HTMLElement> }) {
  const m = useModel();
  const on = useUI((s) => s.sel === d.key);
  const p = m.pull(d.key);
  const t = m.task(d.key);
  const run = m.agentsOn(d.key)[0];
  // All that a pull request waits for, and anybody could do it.
  const free = min && p && d.act === "wait" && m.need(p)?.act === "wait" ? m.gatesOn(p.key).find((x) => !x.assignee) : undefined;
  const answering = d.act === "agent" ? (m.run(d.key) ?? run) : undefined;
  // A question says itself who asks, and in the row of its own run nobody else does.
  const tag = run && !(d.act === "agent" && d.key.startsWith("run:"));
  // The label says already that it's with an agent. The rest of the line says what.
  const byAgent = tag && d.on === AGENT;
  const about = [!d.key.includes(":") && refText(d.key), d.verb.toLowerCase()].filter(Boolean).join(", ");
  return (
    <motion.article
      {...flow}
      ref={ref}
      className={cx("row", `a-${d.act}`, min && "min", on && "sel", tag && doing(run, m.w.box).tone === "works" && "live")}
      data-key={d.key}
      tabIndex={0}
      onClick={(e) => select(d.key, { from: e.currentTarget })}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          select(d.key, { from: e.currentTarget });
        }
      }}
    >
      <Sign act={d.act} verb={min ? undefined : d.verb} />
      <div className="bd">
        <div className="t">{m.title(d.key)}</div>
        <div className="why">
          {tag && <AgentTag r={run} />}
          <span>
            {min && d.on && !byAgent && <b>{d.on} </b>}
            {byAgent && ["works", "waits"].includes(doing(run, m.w.box).tone) ? about : d.why}
            {!min && p?.lines ? `, ${p.lines.toLocaleString("en")} lines` : ""}
            {!min && (d.act === "review" || d.verb === "Approve") && p && m.approveAndMerge(p) && `. ${MERGE_TOO}`}
          </span>
        </div>
        {/* What waits on a to-do is named below. The number is for what comes on top of that. */}
        {!min && <Chain k={d.key} weight={t && m.order(t).next.length >= d.weight ? 0 : d.weight} />}
        {!min && <Order k={d.key} />}
        {!min && d.act === "ask" && p && <AskReview p={p} max={3} />}
        {!min && d.verb === "Decide" && p && <Stuck p={p} />}
        {!min && d.act === "merge" && (
          <div className="btns">
            <GitHubLink k={d.key}>{d.verb === "Approve" ? "Approve" : "Merge"} on GitHub</GitHubLink>
          </div>
        )}
        {!min && d.act === "decide" && m.issue(d.key) && <GaveBack k={d.key} />}
        {!min && answering && m.needsAnswer(answering) && (
          <>
            <Answers r={answering} />
            {answering.waiting && answering.link && (
              <div className="btns">
                <a
                  className="btn p a-agent"
                  href={answering.link}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => e.stopPropagation()}
                >
                  <Icon n="agent" />
                  Answer in T3 Code
                </a>
              </div>
            )}
          </>
        )}
      </div>
      <div className="e">
        {side}
        {free && <Take t={free} />}
        {p?.rabbit && <RabbitBadge r={p.rabbit} />}
        {p && (
          <Go k={`person:${p.author}`} title={p.author}>
            <Face u={p.author} />
          </Go>
        )}
        <GitHubLink k={d.key} />
      </div>
    </motion.article>
  );
}
/** Threads in which two people's agents don't agree: what each side said last, and what the user can do about it. */
export function Stuck({ p }: { p: Pull }) {
  const m = useModel();
  const mine = m.stuck(p);
  const r = m.follower(p);
  const threads = p.talk.filter((t) => t.stuck);
  if (!threads.length) return null;
  return (
    <div className="stuck">
      {threads.map((t) => (
        <section key={t.url}>
          {t.stuck?.map((s) => (
            <blockquote key={s.by}>
              <Face u={s.by} size={20} />
              <div>
                <b>{s.by === m.w.me ? "You" : s.by}</b> <small>{age(s.at, m.now)}</small>
                <p>{s.text || "No text"}</p>
              </div>
            </blockquote>
          ))}
          <div className="btns">
            <a className="btn" href={t.url} target="_blank" rel="noopener" onClick={(e) => e.stopPropagation()}>
              <Icon n="out" />
              Open the thread
            </a>
            {r && mine.includes(t) && !m.w.dispatcher.old && (
              <button
                type="button"
                className="btn"
                title={`Your agent may answer ${ANSWERS} more times there`}
                onClick={async (e) => {
                  e.stopPropagation();
                  if (await send(`runs/${r.id}/more`, { url: t.url })) toast(`Your agent may answer ${ANSWERS} more times there`);
                }}
              >
                <Icon n="agent" />
                Let them go on
              </button>
            )}
          </div>
        </section>
      ))}
      {mine.length > 0 && (
        <p className="soft">
          Resolve the thread on GitHub to end this, and tell your agent in T3 Code what you decided. If the thread is opened again, the old
          answers still count: GitHub doesn’t say when that happened.
        </p>
      )}
    </div>
  );
}
/** An issue whose agent is gone is still assigned to the user. They go on with it, or let go of it on GitHub. */
export function GaveBack({ k }: { k: Key }) {
  const r = useModel().gaveBack(k);
  if (!r) return null;
  return (
    <div className="btns">
      <HandOff k={k} label="Send another agent" />
      <button
        type="button"
        className="btn"
        onClick={async (e) => {
          e.stopPropagation();
          if (await send(`runs/${r.id}/keep`)) toast("It’s under “Assigned to you”. Lines asks again in a week.");
        }}
      >
        <Icon n="start" />
        I’m on it
      </button>
      <GitHubLink k={k}>Unassign on GitHub</GitHubLink>
    </div>
  );
}
/** One line: a mark, a name, a way there. */
export const Mini = ({ k, act, children }: { k: Key; act?: Action; children?: ReactNode }) => {
  const m = useModel();
  return (
    <Go k={k} className="mini">
      {act ? <Chip a={act} /> : <Mark k={k} />}
      <span>{children ?? m.title(k)}</span>
    </Go>
  );
};
export function HandOff({ k, label = "Hand to an agent" }: { k: Key; label?: string }) {
  const m = useModel();
  const i = m.issue(k);
  // It belongs to somebody else, so this isn't what one should do first. The dialog asks before it goes on.
  const taken = !!i && m.state(i) === "taken";
  const kind = m.task(k) ? "prepare" : "work";
  if (!m.commands(k).includes(kind)) return null;
  return (
    <button
      type="button"
      className={cx("btn", !taken && "p a-agent")}
      onClick={(e) => {
        e.stopPropagation();
        set({ compose: { key: k, kind } });
      }}
    >
      <Icon n="agent" />
      {taken ? "Take it over…" : label}
    </button>
  );
}
/** Sends an agent to read somebody's pull request. */
export const HaveReviewed = ({ k }: { k: Key }) =>
  useModel().commands(k).includes("review") ? (
    <button
      type="button"
      className="btn"
      onClick={(e) => {
        e.stopPropagation();
        set({ compose: { key: k, kind: "review" } });
      }}
    >
      <Icon n="agent" />
      Review
    </button>
  ) : null;
export const Section = ({
  title,
  side,
  children,
  ref,
}: {
  title: string;
  side?: ReactNode;
  children: ReactNode;
  ref?: Ref<HTMLElement>;
}) => (
  <motion.section {...flow} ref={ref} className="sec">
    <header>
      <h2>{title}</h2>
      {side}
    </header>
    {children}
  </motion.section>
);
export function Seg<T extends string | number>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: [T, string][];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <span className="seg" role="group" aria-label={label}>
      {options.map(([v, l]) => (
        <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)}>
          {v === value && <motion.i layoutId={`seg-${label}`} transition={{ type: "spring", stiffness: 500, damping: 38 }} />}
          <span>{l}</span>
        </button>
      ))}
    </span>
  );
}
export const PlanButton = ({ id, children }: { id: string; children: ReactNode }) => (
  <button type="button" className="btn" onClick={() => toPlan(id)}>
    <Icon n="plans" />
    {children}
  </button>
);
