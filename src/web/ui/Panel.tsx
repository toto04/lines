/** Everything about one thing, and the way to everything next to it. */
import { AnimatePresence, animate, type MotionValue, motion, useIsPresent, useMotionValue } from "motion/react";
import { type ReactNode, type Ref, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { age, asks, doing, isActive, listed, type Model, onIt, plural, refText, uniq } from "../../shared/logic";
import type { Action, Issue, Key, OpenRoadmapRoot, Pull, RunKind, Task } from "../../shared/types";
import { back, calm, close, send, set, toast, useModel, useUI } from "../state";
import { face, KIND, PullLine, RunCard } from "../views/Agents";
import {
  AgentTag,
  AskReview,
  countdown,
  cx,
  Face,
  finish,
  GaveBack,
  GitHubLink,
  Go,
  HandOff,
  Mark,
  Md,
  MERGE_TOO,
  Mini,
  PlanButton,
  planStyle,
  RabbitBadge,
  Ring,
  rabbitText,
  Strip,
  Stuck,
  Swap,
  Take,
  TheirAgents,
  useNow,
} from "./bits";
import { SHEET, sparksFrom, useSwipeAway } from "./effects";
import { Icon } from "./icons";
import { Pattern } from "./Pattern";

const Banner = ({ act, title, who, children }: { act: Action; title: string; who?: string; children: ReactNode }) => (
  <div className={`banner a-${act}`}>
    <Pattern act={act} />
    {who ? <Face u={who} size={46} /> : <Icon n={act} />}
    <div>
      <b>{title}</b>
      <span>{children}</span>
    </div>
  </div>
);
const Block = ({ title, side, children }: { title: string; side?: ReactNode; children: ReactNode }) => (
  <section>
    <h3>
      {title}
      {side && <span className="soft">{side}</span>}
    </h3>
    {children}
  </section>
);

interface Step {
  k: Key;
  rel: string;
  me?: boolean;
  dash?: boolean;
}
function Route({ steps }: { steps: Step[] }) {
  const m = useModel();
  return (
    <div className="route">
      {steps.map((s) => {
        const body = (
          <>
            <span className="mk">
              <Mark k={s.k} />
            </span>
            <span className="x">
              <small>{s.rel}</small>
              <b>{m.title(s.k)}</b>
            </span>
          </>
        );
        return (
          <div key={s.k + s.rel} className={cx("step", s.me && "me", s.dash && "dash")} style={planStyle(m.plans.get(m.planOf(s.k) ?? ""))}>
            {s.me ? <div className="go">{body}</div> : <Go k={s.k}>{body}</Go>}
          </div>
        );
      })}
    </div>
  );
}

/** What was typed and isn't saved yet. The panel can close and open again before the server has it. */
const drafts = new Map<Key, string>();
async function keep(key: Key, text: string) {
  if ((await send("mine", { key, text }, "PUT")) && drafts.get(key) === text) drafts.delete(key);
}
function MyNote({ k }: { k: Key }) {
  const saved = useModel().w.mine[k] ?? "";
  const [v, setV] = useState(() => drafts.get(k) ?? saved);
  const last = useRef(saved);
  const now = useRef(v);
  now.current = v;
  useEffect(() => {
    if (v === last.current) return;
    const t = setTimeout(() => {
      last.current = v;
      void keep(k, v);
    }, 700);
    return () => clearTimeout(t);
  }, [v, k]);
  // Closing the panel must not lose the last words.
  useEffect(
    () => () => {
      if (now.current !== last.current) void keep(k, now.current);
    },
    [k],
  );
  return (
    <Block title="Your note">
      <textarea
        value={v}
        onChange={(e) => {
          drafts.set(k, e.target.value);
          setV(e.target.value);
        }}
        placeholder="Agents that work on this can read it"
        aria-label="Your note"
      />
    </Block>
  );
}

const DO: Record<RunKind, [string, string]> = {
  "look-after": ["agent", "Look after it until it’s merged"],
  "ask-review": ["ask", "Ask for a review"],
  "rabbit-fix": ["fix", "Fix its comments and push"],
  review: ["review", "Review it and post"],
  "rabbit-trigger": ["clock", "Ask CodeRabbit again"],
  work: ["agent", "Something else"],
  prepare: ["agent", "Have an agent prepare it"],
  custom: ["agent", "New task"],
};
/** The orders you can give about a pull request. */
function Deck({ p }: { p: Pull }) {
  const m = useModel();
  const now = useNow();
  const active = m
    .runsOn(p.key)
    .filter(isActive)
    .map((r) => r.kind);
  const can = m.commands(p.key);
  if (!can.length) return null;
  return (
    <Block title="Tell an agent">
      <div className="deck">
        {can.map((kind) => {
          const [icon, label] = DO[kind];
          const lifts = kind === "rabbit-trigger" && p.rabbit?.lifts && +new Date(p.rabbit.lifts) > now ? p.rabbit.lifts : null;
          const on = kind !== "work" && active.includes(kind);
          return (
            <button
              key={kind}
              type="button"
              disabled={on}
              onClick={async (e) => {
                // Nothing to write for this one: it is a single fixed comment.
                if (kind !== "rabbit-trigger") return set({ compose: { key: p.key, kind } });
                const sparks = sparksFrom(e.currentTarget, "--ask");
                if (await send("runs", { kind, on: p.key })) {
                  sparks();
                  toast(lifts ? "It goes out when the limit lifts" : "On its way to CodeRabbit");
                }
              }}
            >
              <Icon n={icon} />
              <span>
                {label}
                {on && <small>Already sent</small>}
                {lifts && !on && <small>in {countdown(lifts, now)}, when the limit lifts</small>}
              </span>
            </button>
          );
        })}
      </div>
    </Block>
  );
}
function RabbitCard({ p }: { p: Pull }) {
  const now = useNow(p.rabbit?.state === "limited" ? 1000 : 60_000);
  const [all, setAll] = useState(false);
  const r = p.rabbit;
  if (!r) return null;
  const t = rabbitText(r, now);
  return (
    <section className={cx("rabbit-card", t.tone)}>
      <header>
        <RabbitBadge r={r} large />
        <div>
          <h3>CodeRabbit</h3>
          <p>{t.long}</p>
        </div>
      </header>
      {r.total > 0 && (
        <div className="meter" title={`${r.total - r.open} of ${r.total} resolved`}>
          <i style={{ width: `${((r.total - r.open) / r.total) * 100}%` }} />
        </div>
      )}
      {r.findings.slice(0, all ? 40 : 3).map((f) => (
        <a key={f.url} className="finding" href={f.url} target="_blank" rel="noopener">
          <i className={f.severity ?? ""} title={f.severity ?? undefined} />
          <span>
            {f.title}
            <small>
              {f.path.split("/").slice(-2).join("/")}
              {f.line ? `:${f.line}` : ""}
            </small>
          </span>
        </a>
      ))}
      {r.findings.length > 3 && (
        <button type="button" className="quiet" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${r.findings.length}`}
        </button>
      )}
    </section>
  );
}

/** Who has a to-do and what it waits for, next to what it holds up. `known`: the page says already what comes first. */
function standing(m: Model, t: Task, known = false): string {
  const rest = t.state === "asked" ? `waits on ${t.asks}` : (!known && m.order(t).first.length && m.when(t)) || t.why;
  const who = m.isTheirs(t) ? `${t.assignee} has it` : t.assignee ? "" : "Nobody has it yet";
  return [who, rest].filter(Boolean).join(t.state === "asked" ? " and " : ". ");
}
/** A to-do next to what it holds up, with the one thing that the user can do about it. */
function Hand({ t, known }: { t: Task; known?: boolean }) {
  const m = useModel();
  return (
    <div>
      <Go k={`task:${t.id}`}>
        <Mark k={`task:${t.id}`} />
        <span>
          <b>{t.title}</b>
          <small>{standing(m, t, known)}</small>
        </span>
      </Go>
      {!t.assignee ? (
        <Take t={t} />
      ) : (
        !["wait", "done"].includes(m.taskAct(t)) && (
          <button type="button" className="btn" onClick={(e) => void finish(t, e.currentTarget)}>
            <Icon n="done" />
            Done
          </button>
        )
      )}
    </div>
  );
}
/** Another pull request that goes before or after this one, and why. */
function Neighbour({ k, p }: { k: Key; p: Pull }) {
  const m = useModel();
  const n = m.status(m.pull(k) as Pull);
  const o = m.between(k, p.key);
  const stage =
    n?.verb === "Merge" ? "ready to merge" : n && !["wait", "decide"].includes(n.act) ? `not ready yet (${n.verb.toLowerCase()})` : "";
  return (
    <div>
      <Go k={k}>
        <Mark k={k} />
        <span>
          <b>{m.title(k)}</b>
          <small>
            {[refText(k), stage].filter(Boolean).join(", ")}
            {o && `. ${o.first === k ? "It" : "This one"} goes first because ${o.why}`}
          </small>
        </span>
      </Go>
      {o && (
        <button
          type="button"
          className="quiet"
          title="Merge them in any order"
          onClick={async () => {
            if (await send(`orders/${o.id}`, { ignored: true })) toast("The order doesn’t count any more, for anybody");
          }}
        >
          Ignore
        </button>
      )}
    </div>
  );
}
/**
 * What comes before and after a merge, right below what the pull request needs: things to do by hand, and other pull
 * requests. Before the merge it has to be in sight, and after it, it's what is left.
 */
function Around({ p }: { p: Pull }) {
  const m = useModel();
  const { also, before: missed } = m.byHand(p);
  const { before, after } = m.steps(p);
  const open = p.state === "open";
  const you = p.author === m.w.me;
  const held = m.held(p);
  const strict = before.some((k) => m.task(k)) || held.some((o) => o.must);
  const group = (title: string, text: string, l: Key[], now: boolean) =>
    l.length > 0 && (
      <section className={cx("by-hand", now && "now", l.every((k) => m.pull(k)) && "pulls")}>
        <header>
          <h3>{title}</h3>
          <p>{text}</p>
        </header>
        {l.map((k) => {
          const t = m.task(k);
          if (!t) return <Neighbour key={k} k={k} p={p} />;
          return <Hand key={t.id} t={t} known={m.order(t).first[0] === p.key} />;
        })}
      </section>
    );
  const keys = (l: Task[]) => l.map((t) => `task:${t.id}`);
  const byHand = after.some((k) => m.task(k));
  const first = strict
    ? "The merge has to wait for this. GitHub won’t stop you."
    : held.length
      ? "A suggestion by your agents. GitHub won’t stop you."
      : "This would be the better order, but it isn’t worth waiting for.";
  return (
    <>
      {open &&
        group(
          "Goes in a circle",
          "Each of these is meant to come before the other, so nothing waits. Ignore one, or merge them the way you think.",
          m.circle(p),
          true,
        )}
      {open
        ? group(you ? "Before you merge" : "Before it’s merged", first, before, strict || held.length > 0)
        : p.merged &&
          group("Merged without this", "It should have come first. Do it now, or check if it’s still needed.", keys(missed), true)}
      {open
        ? group(
            you ? "After you merge" : "After it’s merged",
            after.length > 1 ? "In this order. Each comes up when it’s its turn." : "It comes up by itself after the merge.",
            after,
            false,
          )
        : p.merged
          ? group(byHand ? "Now by hand" : "Next to merge", "The pull request is merged. This is what is left.", after, true)
          : group("Was meant for after the merge", "It was closed without one. Check if this is still needed.", after, true)}
      {group("Also by hand", "About the same work. Nobody said if it comes before or after the merge.", keys(also), false)}
      {m.ignored(p).map((o) => (
        <p key={o.id} className="set-aside">
          <span>
            {o.ignored === m.w.me ? "You ignore" : `${o.ignored} ignores`} that {refText(o.first)} goes before {refText(o.next)}. So it
            counts for nobody.
          </span>
          <button type="button" className="quiet" onClick={() => void send(`orders/${o.id}`, { ignored: false })}>
            Follow it
          </button>
        </p>
      ))}
    </>
  );
}

const Kind = ({ children }: { children: ReactNode }) => <div className="kind">{children}</div>;
const Runs = ({ m, k }: { m: Model; k: Key }) => {
  const l = m
    .runsOn(k)
    .filter((r) => r.state !== "cancelled")
    .slice(0, 5);
  return l.length ? (
    <Block title="Agents on this">
      {l.map((r) => (
        <Mini key={r.id} k={`run:${r.id}`} act={r.state === "watching" ? "wait" : r.state === "failed" && !r.unsure ? "fix" : "agent"}>
          {KIND[r.kind]}: {face(r, m.w.box)[1]}
        </Mini>
      ))}
    </Block>
  ) : null;
};
const Notes = ({ m, k }: { m: Model; k: Key }) => {
  const l = k.startsWith("run:") ? m.w.notes.filter((n) => n.run === k.slice(4)) : m.notesOn(k);
  return l.length ? (
    <Block title="Notes from agents">
      {l.slice(0, 8).map((n) => (
        <div key={n.id} className={`said ${n.kind}`}>
          <Md text={n.text} />
          <small>{age(n.created, m.now)}</small>
        </div>
      ))}
    </Block>
  ) : null;
};

function PlanBody({ id }: { id: string }) {
  const m = useModel();
  const p = m.plans.get(id);
  const open = m.pulls.filter((x) => x.plan === id && x.state === "open");
  const tasks = m.w.tasks.filter((t) => t.plan === id && t.state !== "done");
  const now = m.line(id).filter((s) => ["ready", "taken", "pr"].includes(s.state));
  const over = m.finished(id);
  return (
    <>
      <div className="crest" style={planStyle(p)}>
        <Ring id={id} size="l" />
        <div>
          <h2>{p?.name}</h2>
          {over && <p className="soft">Finished {age(over, m.now)}</p>}
        </div>
      </div>
      {p?.road && <Strip id={id} max={14} />}
      <div className="btns">
        <PlanButton id={id}>{p?.road ? "Open the map" : "Open"}</PlanButton>
        <button type="button" className="btn" onClick={() => set({ view: "time", by: "plan", sheet: false })}>
          <Icon n="time" />
          Timeline
        </button>
        {p?.root && <GitHubLink k={p.root}>Plan issue</GitHubLink>}
      </div>
      {tasks.length > 0 && (
        <Block title="Outside GitHub">
          {tasks.map((t) => (
            <Mini key={t.id} k={`task:${t.id}`} />
          ))}
        </Block>
      )}
      {open.length > 0 && (
        <Block title="Open pull requests">
          {open.map((x) => (
            <Mini key={x.key} k={x.key} act={m.status(x)?.act} />
          ))}
        </Block>
      )}
      {now.length > 0 && (
        <Block title="Can move now">
          <Route
            steps={now.slice(0, 9).map((s) => ({
              k: s.issue.key,
              rel:
                s.state === "taken"
                  ? m.theirs(s.issue.key) || onIt(m.others(s.issue))
                  : m.behind(s.issue.key)
                    ? `${m.behind(s.issue.key)} wait on it`
                    : refText(s.issue.key),
            }))}
          />
        </Block>
      )}
      {m.team(id).length > 0 && (
        <Block title="Who works on it">
          <div className="btns">
            {m
              .team(id)
              .slice(0, 8)
              .map((u) => (
                <Go key={u} k={`person:${u}`} className="btn">
                  <Face u={u} size={20} />
                  {u}
                </Go>
              ))}
          </div>
        </Block>
      )}
    </>
  );
}
function PersonBody({ u }: { u: string }) {
  const m = useModel();
  const d = m.duties(u);
  const plans = uniq(m.pulls.filter((p) => p.author === u).map((p) => p.plan)).slice(0, 8);
  const issues = m.issues.filter((i) => i.open && i.assignees.includes(u) && m.state(i) !== "pr");
  const list = (title: string, l: typeof d.todo) =>
    l.length > 0 && (
      <Block title={title}>
        {l.map((x) => (
          <Mini key={x.key} k={x.key} act={x.act} />
        ))}
      </Block>
    );
  return (
    <>
      <div className="crest">
        <Face u={u} size={58} />
        <h2>{u}</h2>
      </div>
      {list("Has to do", d.todo)}
      {issues.length > 0 && (
        <Block title="Is assigned to">
          {issues.slice(0, 12).map((i) => (
            <Mini key={i.key} k={i.key} />
          ))}
        </Block>
      )}
      {list("Is waiting on", d.wait)}
      {list("By hand, after a merge", d.later)}
      {list("Can wait", d.parked)}
      {plans.length > 0 && (
        <Block title="Works on">
          <div className="btns">
            {plans.map((p) => (
              <Go key={p} k={`plan:${p}`} className="btn">
                <Ring id={p} />
                {m.plans.get(p)?.name}
              </Go>
            ))}
          </div>
        </Block>
      )}
    </>
  );
}
function TaskBody({ t }: { t: Task }) {
  const m = useModel();
  const k = `task:${t.id}`;
  const mine = t.assignee === m.w.me;
  const theirs = m.isTheirs(t);
  const move = async (state: "todo" | "asked") => {
    if (await send(`tasks/${t.id}`, { state })) toast(state === "asked" ? "Moved to “You’re waiting on”" : "Back on your list");
  };
  const free = async () => {
    if (await send(`tasks/${t.id}/free`, { from: t.assignee, claim: t.claim })) toast("Nobody has it now, so anyone can take it");
  };
  const writer = t.by === m.w.me ? "you" : t.by;
  const added = t.origin === "agent" ? `, added by ${writer === "you" ? "your" : `${writer}’s`} agent` : `, added by ${writer}`;
  const { first, done, dropped, next, missed } = m.order(t);
  const act = m.taskAct(t);
  const later = t.state === "todo" && first.length > 0;
  // The title says who has it, so this is left to say. On the user's own ones it's the title.
  const ask = !mine && t.asks && t.state !== "done" && (t.state === "asked" ? `Waits on ${t.asks}` : `${t.asks} has to be asked`);
  const from = t.from && ![...first, ...done, ...dropped, ...next, ...missed].includes(t.from) ? [{ k: t.from, rel: "comes from" }] : [];
  const steps: Step[] = [
    ...from,
    ...done.map((g) => ({ k: g, rel: m.pull(g) ? "came first, and is merged" : "came first, and is closed" })),
    ...dropped.map((g) => ({ k: g, rel: "should have come first, but was closed" })),
    ...first.map((g) => ({ k: g, rel: m.pull(g) ? "has to be merged first" : "has to be closed first", dash: true })),
    { k, rel: "this", me: true },
    ...missed.map((g) => ({ k: g, rel: "was merged without this" })),
    ...next.map((g) => ({ k: g, rel: m.pull(g) ? "then this pull request can be merged" : "then this can go ahead", dash: true })),
    ...(m.plans.has(t.plan) ? [{ k: `plan:${t.plan}`, rel: "part of" }] : []),
  ];
  return (
    <>
      <Kind>Outside GitHub{added}</Kind>
      <h2>{t.title}</h2>
      <TheirAgents k={k} />
      <Banner
        act={act}
        who={theirs ? (t.assignee ?? undefined) : undefined}
        title={
          t.state === "done"
            ? theirs
              ? `Done by ${t.assignee}`
              : "Done"
            : theirs
              ? `${t.assignee} has it`
              : !t.assignee
                ? "Nobody has it yet"
                : t.state === "asked"
                  ? `Waiting on ${t.asks}`
                  : later
                    ? "Not yet"
                    : t.asks
                      ? `Ask ${t.asks}`
                      : "Do by hand"
        }
      >
        {[ask, (t.state === "todo" && m.when(t)) || t.why].filter(Boolean).join(". ")}
      </Banner>
      {t.state === "todo" && m.when(t) && t.why && <p>{t.why}</p>}
      {t.state !== "done" && [...first, ...next].filter((g) => m.pull(g)).map((g) => <PullLine key={g} m={m} k={g} />)}
      {t.detail && <Md text={t.detail} />}
      <div className="btns">
        {!t.assignee && <Take t={t} main />}
        {mine && t.asks && t.state === "todo" && (
          <>
            <HandOff k={k} label="Have an agent prepare it" />
            <button type="button" className="btn" onClick={() => void move("asked")}>
              <Icon n="wait" />I asked
            </button>
          </>
        )}
        {mine && t.state !== "done" && (
          <button type="button" className="btn" onClick={(e) => void finish(t, e.currentTarget)}>
            <Icon n="done" />
            Done
          </button>
        )}
        {mine && t.state !== "todo" && (
          <button type="button" className="btn" onClick={() => void move("todo")}>
            Back to to-do
          </button>
        )}
        {t.state !== "done" && (mine || (theirs && m.w.admin)) && (
          <button type="button" className="btn" onClick={() => void free()}>
            <Icon n="back" />
            {mine ? "Give it back" : "Free it"}
          </button>
        )}
      </div>
      {t.message && (
        <Block
          title="Message, ready to send"
          side={
            <button
              type="button"
              className="quiet"
              onClick={() =>
                void navigator.clipboard.writeText(t.message ?? "").then(
                  () => toast("Message copied"),
                  () => toast("Copying is blocked here. Select the text instead."),
                )
              }
            >
              <Icon n="copy" />
              Copy
            </button>
          }
        >
          <p className="note pre">{t.message}</p>
        </Block>
      )}
      <Block title="What hangs on it">
        <Route steps={steps} />
      </Block>
      <Runs m={m} k={k} />
      <MyNote key={k} k={k} />
    </>
  );
}
function PullBody({ p }: { p: Pull }) {
  const m = useModel();
  const n = m.status(p);
  const { before, after, next } = m.steps(p);
  const hands = next.filter((k) => m.task(k)).length;
  const left = [
    hands > 0 && `${plural(hands, "thing")} to do by hand`,
    next.length > hands && `${listed(next.filter((k) => m.pull(k)).map(refText))} to merge`,
  ].filter((x): x is string => !!x);
  const agent = m.agentsOn(p.key)[0];
  const others = n?.by.filter((u) => u !== m.w.me) ?? [];
  const opens = uniq(p.closes.flatMap(m.dependents));
  const road = m.plans.get(p.plan)?.road;
  const steps: Step[] = [
    ...before.map((k) => {
      const t = m.task(k);
      return { k, rel: t ? needs(m, t) : m.between(k, p.key)?.must ? "has to be merged first" : "goes first", dash: true };
    }),
    { k: p.key, rel: `this pull request, ${refText(p.key)}`, me: true },
    ...p.closes.map((c) => ({ k: c, rel: "closes" })),
    ...after.map((k) => ({ k, rel: m.task(k) ? "then by hand" : "then this pull request", dash: true })),
    ...opens.slice(0, 6).map((d) => ({ k: d, rel: "then opens the way to", dash: true })),
    { k: `plan:${p.plan}`, rel: road && p.via !== "closes" && p.via !== "says" ? "probably part of" : "part of" },
  ];
  const reviewers = uniq([...p.requested, ...p.reviews.map((r) => r.by)]);
  return (
    <>
      <Kind>
        <span className="glyph">
          <Mark k={p.key} />
        </span>
        Pull request {refText(p.key)}
      </Kind>
      <h2>{p.title}</h2>
      {agent && <AgentTag r={agent} />}
      <TheirAgents k={p.key} />
      {n ? (
        <Banner act={n.act} title={n.verb}>
          {others.length && !n.by.includes(m.w.me) ? `${others.join(", ")}: ` : ""}
          {n.why}
          {n.act === "merge" && left.length > 0 && `. Then ${listed(left)}`}
          {m.approveAndMerge(p) && `. ${MERGE_TOO}`}
        </Banner>
      ) : (
        <Banner act={p.merged ? "done" : "stop"} title={p.merged ? "Merged" : "Closed without merging"}>
          {age(p.merged ?? p.closed, m.now)}
        </Banner>
      )}
      {p.talk.some((t) => t.stuck) && (
        <Block title="Where the agents stopped">
          <Stuck p={p} />
        </Block>
      )}
      <Around p={p} />
      {p.excerpt && <p>{p.excerpt}</p>}
      {p.warning && (
        <div className="caution">
          <b>The description warns</b>
          {p.warning}
        </div>
      )}
      {n && p.author === m.w.me && !p.draft && m.machine && m.candidates(p).length > 0 && (
        <Block title="Ask for a review" side={p.requested.length > 0 && `asked ${p.requested.join(", ")}`}>
          <AskReview p={p} />
        </Block>
      )}
      <RabbitCard p={p} />
      {n && <Deck p={p} />}
      <Block title="How it connects" side={m.behind(p.key) > 1 && `${m.behind(p.key)} wait on it`}>
        <Route steps={steps} />
      </Block>
      <Runs m={m} k={p.key} />
      <Notes m={m} k={p.key} />
      <Related m={m} k={p.key} not={p.closes} />
      <dl>
        <dt>By</dt>
        <dd>
          <Go k={`person:${p.author}`}>
            <Face u={p.author} size={20} />
            {p.author}
          </Go>
        </dd>
        {n && (
          <>
            <dt>Reviewers</dt>
            <dd>
              {reviewers.length
                ? reviewers.map((u) => (
                    <Go key={u} k={`person:${u}`}>
                      <Face u={u} size={20} />
                      {u}
                    </Go>
                  ))
                : "Nobody asked"}
            </dd>
            <dt>Checks</dt>
            <dd>{p.checks === "SUCCESS" ? "Passing" : p.checks === "FAILURE" ? "Failing" : p.checks === "PENDING" ? "Running" : "None"}</dd>
          </>
        )}
        <dt>Size</dt>
        <dd>{p.lines.toLocaleString("en")} lines</dd>
        <dt>Updated</dt>
        <dd>{age(p.updated, m.now)}</dd>
      </dl>
      <MyNote key={p.key} k={p.key} />
    </>
  );
}
const needs = (m: Model, t: Task) => {
  if (!t.assignee) return "nobody has it yet, and it has to be done first";
  if (m.isTheirs(t)) return `${t.assignee} has to do it first`;
  return t.asks ? `needs an answer from ${t.asks}` : "has to be done by hand first";
};
function IssueBody({ i }: { i: Issue }) {
  const m = useModel();
  const st = m.state(i);
  const tasks = m.tasksOn(i.key).filter((t) => t.state !== "done");
  const gates = m.gatesOn(i.key);
  const blockers = m.blockers(i);
  const waits = blockers.length + gates.length;
  const others = m.onIssue(i);
  const theirs = m.theirs(i.key);
  const B: Record<typeof st, [Action, string, string]> = {
    done: ["done", "Done", age(i.closed, m.now)],
    pr: ["review", "In progress", "a pull request is open"],
    taken: [
      "wait",
      theirs || onIt(others),
      theirs
        ? `Since ${age(m.theirsSince(i.key), m.now)}. No pull request yet`
        : `Leave it to them. No pull request yet, last change ${age(i.updated, m.now)}`,
    ],
    ready: ["start", "Can start", i.assignees.length ? "it’s assigned to you" : "nobody is on it"],
    blocked: [
      "stop",
      "Blocked",
      `waits on ${plural(waits, "other thing")}${m.others(i).length ? `, and it’s assigned to ${m.others(i).join(" and ")}` : ""}`,
    ],
  };
  const agent = m.agentsOn(i.key)[0];
  const left = m.duties(m.w.me).todo.find((d) => d.key === i.key);
  // With an open pull request, that is the news. Without one, the agent is all there is.
  const [act, title, why]: [Action, string, string] =
    agent && st !== "pr" && st !== "done"
      ? [asks(agent) ? "agent" : "wait", doing(agent, m.w.box).text, `handed over ${age(agent.created, m.now)}`]
      : left
        ? [left.act, left.verb, left.why]
        : B[st];
  const steps: Step[] = [
    ...blockers.map((b) => ({ k: b, rel: "waits on", dash: true })),
    ...i.blockedBy
      .filter((b) => !m.isOpen(b))
      .slice(0, 3)
      .map((b) => ({ k: b, rel: "came after" })),
    ...gates.map((t) => ({ k: `task:${t.id}`, rel: needs(m, t), dash: true })),
    { k: i.key, rel: `this issue, ${refText(i.key)}`, me: true },
    ...m.solving(i.key).map((p) => ({ k: p.key, rel: p.state === "open" ? "being solved by" : p.merged ? "solved by" : "tried in" })),
    ...m
      .dependents(i.key)
      .slice(0, 6)
      .map((d) => ({ k: d, rel: "then opens the way to", dash: true })),
    { k: `plan:${i.plan}`, rel: "part of" },
  ];
  // A new one may not say yet which issue it closes, but its run does.
  const pulls = uniq([...m.solving(i.key).map((p) => p.key), ...m.runsOn(i.key).flatMap((r) => r.pr ?? [])]).filter((k) => m.pull(k));
  const from = tasks.filter((t) => t.from === i.key && !t.gates.includes(i.key));
  return (
    <>
      <Kind>
        <span className="glyph">
          <Mark k={i.key} />
        </span>
        Issue {refText(i.key)}
      </Kind>
      <h2>{i.title}</h2>
      {title !== theirs && <TheirAgents k={i.key} />}
      <Banner act={act} title={title} who={title === B.taken[1] ? others[0] : undefined}>
        {why}
      </Banner>
      {pulls.length > 0 && (
        <Block title={pulls.length === 1 ? "Its pull request" : "Its pull requests"}>
          {pulls.map((p) => (
            <PullLine key={p} m={m} k={p} />
          ))}
        </Block>
      )}
      {gates.length > 0 && (
        <section className="by-hand now">
          <header>
            <h3>Before it can go on</h3>
            <p>Something outside GitHub holds it up.</p>
          </header>
          {gates.map((t) => (
            <Hand key={t.id} t={t} />
          ))}
        </section>
      )}
      {i.excerpt && <p>{i.excerpt}</p>}
      {left ? (
        <GaveBack k={i.key} />
      ) : (
        m.commands(i.key).length > 0 && (
          <div className="btns">
            <HandOff k={i.key} />
          </div>
        )
      )}
      <Block title="How it connects" side={m.behind(i.key) > 1 && `${m.behind(i.key)} wait on it`}>
        <Route steps={steps} />
      </Block>
      {from.length > 0 && (
        <Block title="Outside GitHub">
          {from.map((t) => (
            <Mini key={t.id} k={`task:${t.id}`} />
          ))}
        </Block>
      )}
      <Runs m={m} k={i.key} />
      <Notes m={m} k={i.key} />
      <Related m={m} k={i.key} not={m.solving(i.key).map((p) => p.key)} />
      <dl>
        <dt>By</dt>
        <dd>
          <Go k={`person:${i.author}`}>
            <Face u={i.author} size={20} />
            {i.author}
          </Go>
        </dd>
        {i.open && (
          <>
            <dt>Assigned to</dt>
            <dd>
              {i.assignees.length
                ? i.assignees.map((u) => (
                    <Go key={u} k={`person:${u}`}>
                      <Face u={u} size={20} />
                      {u}
                    </Go>
                  ))
                : "Nobody"}
            </dd>
          </>
        )}
        <dt>Updated</dt>
        <dd>{age(i.updated, m.now)}</dd>
      </dl>
      <MyNote key={i.key} k={i.key} />
    </>
  );
}
/** An open roadmap issue has no item of its own, but others wait on it. */
function RootBody({ r }: { r: OpenRoadmapRoot }) {
  const m = useModel();
  const steps: Step[] = [
    { k: r.key, rel: `this roadmap issue, ${refText(r.key)}`, me: true },
    ...m.dependents(r.key).map((d) => ({ k: d, rel: "then opens the way to", dash: true })),
    ...(m.plans.has(r.plan) ? [{ k: `plan:${r.plan}`, rel: "the plan it describes" }] : []),
  ];
  return (
    <>
      <Kind>
        <span className="glyph">
          <Mark k={r.key} />
        </span>
        Roadmap issue {refText(r.key)}
      </Kind>
      <h2>{r.title}</h2>
      <Block title="How it connects" side={m.behind(r.key) > 1 && `${m.behind(r.key)} wait on it`}>
        <Route steps={steps} />
      </Block>
    </>
  );
}
function Related({ m, k, not }: { m: Model; k: Key; not: Key[] }) {
  const l = uniq([...(m.pull(k)?.refs ?? []), ...m.mentionedBy(k)])
    .filter((x) => !not.includes(x))
    .slice(0, 7);
  return l.length ? (
    <Block title="Mentioned together">
      {l.map((x) => (
        <Mini key={x} k={x} />
      ))}
    </Block>
  ) : null;
}

function Body({ k }: { k: Key }) {
  const m = useModel();
  if (k.startsWith("plan:")) return <PlanBody id={k.slice(5)} />;
  if (k.startsWith("person:")) return <PersonBody u={k.slice(7)} />;
  const t = m.task(k);
  if (t) return <TaskBody t={t} />;
  const r = m.run(k);
  if (r)
    return (
      <>
        <Kind>Agent run</Kind>
        <RunCard r={r} plain />
        {r.brief && (
          <Block title="What you asked">
            <Md className="note" text={r.brief} />
          </Block>
        )}
        <Notes m={m} k={k} />
        {m.w.tasks.some((x) => x.run === r.id) && (
          <Block title="Left for you">
            {m.w.tasks
              .filter((x) => x.run === r.id)
              .map((x) => (
                <Mini key={x.id} k={`task:${x.id}`} />
              ))}
          </Block>
        )}
        {r.on && (
          <Block title="Working on">
            <Route
              steps={[
                { k: r.on, rel: refText(r.on.replace("task:", "to-do ")) },
                ...(m.planOf(r.on) ? [{ k: `plan:${m.planOf(r.on)}`, rel: "part of" }] : []),
              ]}
            />
          </Block>
        )}
      </>
    );
  const root = m.openRoot(k);
  if (root) return <RootBody r={root} />;
  const i = m.byKey.get(k);
  if (!i) return <p className="empty">This isn’t in Lines any more.</p>;
  return i.type === "pull" ? <PullBody p={i} /> : <IssueBody i={i} />;
}

const WIDE = matchMedia("(min-width: 1181px)");
const PHONE = matchMedia("(max-width: 720px)");
const useMatch = (q: MediaQueryList) =>
  useSyncExternalStore(
    (f) => {
      q.addEventListener("change", f);
      return () => q.removeEventListener("change", f);
    },
    () => q.matches,
  );

/** Beside the page on a big screen, over it from the right on a smaller one, from below on a phone. */
export function Panel() {
  const k = useUI((s) => s.sel);
  const sheet = useUI((s) => s.sheet);
  const wide = useMatch(WIDE);
  const phone = useMatch(PHONE);
  const dim = useMotionValue(0);
  const open = !!k && (wide || sheet);
  return (
    <AnimatePresence initial={false} mode={wide ? "popLayout" : "sync"}>
      {open && !wide && (
        <motion.button
          key="scrim"
          type="button"
          id="scrim"
          aria-label="Close details"
          tabIndex={-1}
          onClick={close}
          style={{ opacity: dim }}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.3, ease: "easeInOut" }}
        />
      )}
      {open && <Details key={wide ? "side" : "sheet"} k={k} dim={dim} from={wide ? "side" : phone ? "below" : "right"} />}
    </AnimatePresence>
  );
}

const AWAY = { side: "translateX(28px)", right: "translateX(103%)", below: "translateY(103%)" };
// Always the unit of AWAY. Between two units Motion only counts the number on: 300px would become 300%.
const HERE = { side: "translateX(0px)", right: "translateX(0%)", below: "translateY(0%)" };
function Details({ k, from, dim, ref }: { k: Key; from: keyof typeof AWAY; dim: MotionValue<number>; ref?: Ref<HTMLElement> }) {
  const at = useUI((s) => s.at);
  const len = useUI((s) => s.trail.length);
  const m = useModel();
  const box = useRef<HTMLElement>(null);
  useImperativeHandle(ref, () => box.current as HTMLElement);
  // One string, not Motion's `x` and `y`: the browser can move that by itself while React is still busy with the content.
  const place = useMotionValue(HERE[from]);
  useSwipeAway(box, from === "below" ? "y" : from === "right" ? "x" : null, {
    move: (px, size) => {
      place.stop();
      dim.stop();
      place.set(`translate${from === "below" ? "Y" : "X"}(${(px / size) * 100}%)`);
      dim.set(1 - px / size);
    },
    back: () => {
      const how = { duration: calm.matches ? 0 : 0.28, ease: SHEET };
      animate(place, HERE[from], how);
      animate(dim, 1, how);
    },
    away: close,
  });
  // Without motion it fades where the finger left it. If it's opened again before that is over, it belongs in its place.
  const here = useIsPresent();
  useLayoutEffect(() => {
    if (here && calm.matches) place.set(HERE[from]);
  }, [here, from, place]);
  // Focus must not disappear with the panel. It goes back to what is open on the page, or to the page if that has gone.
  useLayoutEffect(() => {
    if (here || !box.current?.contains(document.activeElement)) return;
    const on = `[data-key="${CSS.escape(k)}"]`;
    const rows = document.querySelectorAll<HTMLElement>(`main ${on}:is(button, [tabindex]), main ${on} [data-run-opener]`);
    const to = [...rows].find((x) => !x.closest("[inert]")) ?? document.querySelector<HTMLElement>("main");
    to?.focus({ preventScroll: true });
  }, [here, k]);
  // A new item starts from the top. The old one fades where the eye left it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only for a new item
  useLayoutEffect(() => {
    const el = box.current;
    if (!el?.scrollTop) return;
    for (const old of el.querySelectorAll<HTMLElement>("[inert] > .body")) old.style.translate = `0 ${-el.scrollTop}px`;
    el.scrollTop = 0;
  }, [k]);
  const beside = from === "side";
  const away = { ...(calm.matches ? {} : { transform: AWAY[from] }), ...(beside || calm.matches ? { opacity: 0 } : {}) };
  return (
    <motion.aside
      id="panel"
      ref={box}
      aria-label="Details"
      style={{ ...planStyle(m.plans.get(m.planOf(k) ?? "")), transform: place }}
      initial={away}
      animate={{ transform: HERE[from], opacity: 1 }}
      exit={{ ...away, transition: { duration: beside ? 0.18 : 0.28, ease: beside ? "easeInOut" : SHEET } }}
      transition={{ duration: beside ? 0.32 : 0.42, ease: SHEET, opacity: { duration: 0.26, ease: "easeInOut" } }}
    >
      <nav data-grip>
        <button type="button" className="square" disabled={at < 1} onClick={() => back(-1)} aria-label="Back">
          <Icon n="back" />
        </button>
        <button type="button" className="square" disabled={at >= len - 1} onClick={() => back(1)} aria-label="Forward">
          <Icon n="fwd" />
        </button>
        <span className="gap" />
        <GitHubLink k={k}>Open on GitHub</GitHubLink>
        <button type="button" className="square" onClick={close} aria-label="Close details">
          <Icon n="x" />
        </button>
      </nav>
      <Swap id={k}>
        <div className="body">
          <Body k={k} />
        </div>
      </Swap>
    </motion.aside>
  );
}
