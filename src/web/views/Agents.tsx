import { motion } from "motion/react";
import type { MouseEvent, Ref } from "react";
import { flushSync } from "react-dom";
import { boxCommand } from "../../shared/box";
import { age, connected, isActive, type Model, neverStarted, refText, startsIn } from "../../shared/logic";
import { atStart } from "../../shared/org";
import type { Action, Run } from "../../shared/types";
import { select, send, set, useModel, useUI } from "../state";
import { Answers, Chain, countdown, cx, Flow, flow, Item, Md, Mini, Section, Sign, useNow } from "../ui/bits";
import { Icon } from "../ui/icons";
import { Command, Connect, useConnect } from "./Connect";
import { ReadyRow } from "./Now";

export const KIND: Record<Run["kind"], string> = {
  review: "Review",
  "look-after": "Look after it",
  "ask-review": "Ask for a review",
  "rabbit-fix": "Fix CodeRabbit’s comments",
  "rabbit-trigger": "Trigger CodeRabbit",
  prepare: "Prepare",
  work: "Work",
  custom: "Task",
};
const faces = (box: string): Record<Run["state"], [Action, string]> => ({
  question: ["agent", "Needs an answer"],
  reported: ["agent", "Reported back"],
  working: ["wait", "Working"],
  watching: ["wait", "Watching"],
  queued: ["wait", `Waiting for ${box}`],
  scheduled: ["wait", "Scheduled"],
  failed: ["fix", "Couldn’t do it"],
  cancelled: ["stop", "Cancelled"],
});
/** What a run looks like now, as an action and two or three words. */
export const face = (r: Run, box: string): [Action, string] =>
  r.waiting ? ["agent", "Needs you in T3 Code"] : r.unsure ? ["agent", "May have worked"] : faces(box)[r.state];

/** An automatic review couldn't start. When does Lines try again in that repo? */
function NextStart({ on, now }: { on: string; now: number }) {
  const m = useModel();
  const repo = on.split("#")[0] as string;
  const { how, again } = startsIn(m.w.runs, m.w.dispatcher, repo);
  if (m.notHere("review", on))
    return (
      <p className="soft">
        Automatic reviews in {repo} start once it’s on {m.w.box}.
      </p>
    );
  if (how !== "failed") return null;
  return (
    <p className="soft">
      {again === null
        ? `Lines starts no other review in ${repo} by itself until an agent has started there or you link another machine.`
        : `With automatic reviews on, Lines tries again in ${repo} ${again > now ? `in ${countdown(new Date(again).toISOString(), now)}` : "soon"}.`}
    </p>
  );
}

/** The pull request a run opened or takes care of, with what it needs now. */
export function PullLine({ m, k }: { m: Model; k: string }) {
  const p = m.pull(k);
  if (!p) return null;
  const n = m.status(p);
  return (
    <Mini k={k} act={n?.act ?? (p.merged ? "done" : "stop")}>
      <b>{refText(k)}</b> {n ? n.verb : p.merged ? "Merged" : "Closed"}
      <small>{n ? n.why : age(p.merged ?? p.closed, m.now)}</small>
    </Mini>
  );
}
export const useDispatcher = () => {
  const { old, behind } = useModel().w.dispatcher;
  const at = useUI((s) => s.heard);
  return { at, old, behind, on: connected(at, useNow(15_000)) };
};

export function RunCard({ r, plain, ref }: { r: Run; plain?: boolean; ref?: Ref<HTMLElement> }) {
  const m = useModel();
  const now = useNow(r.state === "scheduled" ? 1000 : 60_000);
  const q = m.question(r.id);
  const [act, label] = q ? faces(m.w.box).question : face(r, m.w.box);
  const p = r.pr ? m.pull(r.pr) : undefined;
  const mine = p?.author === m.w.me;
  const resume =
    !isActive(r) && !!r.thread && p?.state === "open" && !p.outside && (r.kind === "review" || mine) && r.kind !== "ask-review";
  // The pull request has its own line.
  const links = r.links.filter((l) => !r.pr || m.org.pull(l.url) !== r.pr);
  const order = (path: string, body?: unknown) => (e: MouseEvent) => {
    e.stopPropagation();
    void send(`runs/${r.id}/${path}`, body);
  };
  const key = `run:${r.id}`;
  const lately = m.w.notes.find((n) => n.run === r.id);
  return (
    <motion.article
      {...(plain ? {} : flow)}
      ref={ref}
      className={cx("run card", `a-${act}`, r.waiting ? "question" : r.state)}
      data-key={plain ? undefined : key}
      onClick={plain ? undefined : (e) => select(key, { from: e.currentTarget })}
    >
      <Sign act={act} verb={label} />
      <div className="b">
        <small className="soft">
          {KIND[r.kind]}, {age(r.updated, m.now)}
        </small>
        {plain ? (
          <h3 data-run-title={r.id} tabIndex={-1}>
            {r.title}
          </h3>
        ) : (
          <h3>
            <button
              type="button"
              data-run-opener={r.id}
              aria-label={`Open details for ${r.title}`}
              onClick={(e) => {
                e.stopPropagation();
                if (e.detail) return select(key, { from: e.currentTarget });
                // Without a pointer, focus goes along: an unread card can leave the list as soon as its report opens. The
                // panel may show this report already, so nothing in there would notice.
                flushSync(() => select(key));
                document.querySelector<HTMLElement>(`#panel [data-run-title="${r.id}"]`)?.focus({ preventScroll: true });
              }}
            >
              {r.title}
            </button>
          </h3>
        )}
        {r.on && r.on !== r.pr && <Chain k={r.on} />}
        {r.pr && <PullLine m={m} k={r.pr} />}
        {r.auto && (
          <p className="soft">
            {r.auto === "asked"
              ? "Lines started this, because your review was requested."
              : `Lines started this, because ${m.pull(r.pr ?? "")?.author ?? "somebody"}’s pull request was ready.`}
          </p>
        )}
        {r.state === "watching" && (
          <p className="soft watch">
            <Icon n="review" />
            {r.follow?.as === "reviewer"
              ? "Looks again when there are new commits, until you approve it."
              : "Takes care of new comments, failing checks and conflicts until it’s merged."}
          </p>
        )}
        {r.state === "scheduled" && (
          <p className="note">
            {r.notBefore && +new Date(r.notBefore) > now ? (
              <>
                Goes out in <b>{countdown(r.notBefore, now)}</b>, when CodeRabbit’s limit lifts.
              </>
            ) : (
              "Next in line. Triggers go out one at a time."
            )}
          </p>
        )}
        {q && <Md className="note ask" text={q.text} />}
        {!q && r.summary && r.state !== "failed" && <Md className={cx("note", !plain && "clamp")} text={r.summary} />}
        {r.error && <p className="note warn">{r.error}</p>}
        {neverStarted(r) && r.on && <NextStart on={r.on} now={now} />}
        {!q && !r.summary && !r.error && lately && <Md className="note" text={lately.text} />}
        {(r.link || links.length > 0) && (
          <div className="btns">
            {r.link && (
              <a
                className={cx("btn", r.waiting && "p a-agent")}
                href={r.link}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
              >
                <Icon n="agent" />
                {r.waiting ? "Answer in T3 Code" : "Open in T3 Code"}
              </a>
            )}
            {links.map((l) => (
              <a key={l.url} className="btn" href={l.url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
                <Icon n="out" />
                {l.label}
              </a>
            ))}
          </div>
        )}
        <Answers r={r} />
        {(isActive(r) || resume) && (
          <div className="btns">
            {isActive(r) && r.state !== "watching" && (
              <button type="button" className="quiet" onClick={order("cancel")}>
                Cancel
              </button>
            )}
            {isActive(r) && r.follow && (
              <button type="button" className="quiet" onClick={order("watch", { on: false })}>
                Stop watching
              </button>
            )}
            {resume && (
              <button type="button" className="quiet" onClick={order("watch", { on: true })}>
                Keep watching
              </button>
            )}
          </div>
        )}
      </div>
    </motion.article>
  );
}

export function Agents() {
  const m = useModel();
  const link = useDispatcher();
  const connect = useConnect();
  const some = (...s: Run["state"][]) => m.w.runs.filter((r) => s.includes(r.state));
  const back = m.waiting();
  const busy = some("working", "queued", "scheduled").filter((r) => !r.waiting && !m.needsAnswer(r));
  const watching = some("watching").filter((r) => !back.includes(r));
  const old = some("reported", "failed", "cancelled")
    .filter((r) => (r.seen || r.state === "cancelled") && !m.needsAnswer(r))
    .slice(0, 12);
  const by = m.w.tasks.filter((t) => t.origin === "agent" && t.by === m.w.me && t.state !== "done");
  const cards = (l: Run[]) => (
    <div className="cards">
      <Flow>
        {l.map((r) => (
          <RunCard key={r.id} r={r} />
        ))}
      </Flow>
    </div>
  );
  return (
    <>
      <header className="depot glass">
        <div className={cx("beacon", link.on && "on")}>
          <i />
          <i />
          <i />
          <Icon n="agent" />
        </div>
        <div>
          <h1>{m.machine ? `Agents on ${m.w.box}` : "No machine yet"}</h1>
          <p>
            {!m.machine
              ? "Agents run on a machine of your own, in T3 Code. None is connected to your account, so you can’t send any. Everything else works without one."
              : link.on
                ? busy.length
                  ? `Connected. ${busy.length} on the way.`
                  : "Connected and free."
                : link.at
                  ? `Not connected since ${age(link.at, m.now)}. What you send waits until it is back.`
                  : "Not connected yet. What you send waits here."}
            {link.on &&
              (link.old
                ? ` ${atStart(m.w.box)} runs an older version: agents aren’t woken and nobody is asked for a review until it updates.`
                : link.behind
                  ? ` ${atStart(m.w.box)} runs an older version: issues aren’t assigned to you and threads stay open in T3 Code until it updates.`
                  : "")}
          </p>
        </div>
        {m.machine ? (
          <button type="button" className="btn p a-agent" onClick={() => set({ compose: { key: null, kind: "custom" } })}>
            <Icon n="plus" />
            New task
          </button>
        ) : (
          !connect.way && (
            <button type="button" className="btn p a-agent" disabled={connect.busy} onClick={connect.start}>
              <Icon n="plus" />
              Connect a machine
            </button>
          )
        )}
      </header>
      <Flow>
        {connect.way && (
          <Item key="connect" className="way glass card connect">
            <Connect c={connect} />
          </Item>
        )}
        {m.w.dispatcher.update && (
          <Item key="update" className="way glass card connect">
            <div className="made">
              <p>
                <b>There is a newer lines-box for {m.w.box}.</b> Run this there. It goes on by itself after that.
              </p>
              <Command text={boxCommand(location.origin, m.w.dispatcher.update, "update")} />
            </div>
          </Item>
        )}
        {back.length > 0 && (
          <Section key="back" title="Back to you">
            {cards(back)}
          </Section>
        )}
        {busy.length > 0 && (
          <Section key="busy" title="On the way">
            {cards(busy)}
          </Section>
        )}
        {watching.length > 0 && (
          <Section key="watching" title="Watching" side={<span className="soft">asleep until something happens on the pull request</span>}>
            {cards(watching)}
          </Section>
        )}
        {m.machine && !back.length && !busy.length && (
          <motion.p key="empty" {...flow} className="empty">
            No agent is working. Open a pull request to send one, or start with something below.
          </motion.p>
        )}
        {by.length > 0 && (
          <Section key="todos" title="To-dos from your agents">
            <div className="glass list">
              <Flow>
                {by.map((t) => (
                  <Item key={t.id}>
                    <Mini k={`task:${t.id}`} />
                  </Item>
                ))}
              </Flow>
            </div>
          </Section>
        )}
        {m.machine && (
          <Section
            key="ready"
            title="Ready to hand off"
            side={<span className="soft">the ones that hold up the most work come first</span>}
          >
            <div className="rows">
              <Flow>
                {m
                  .ready()
                  .slice(0, 10)
                  .map((x) => (
                    <ReadyRow key={x.key} k={x.key} weight={x.weight} />
                  ))}
              </Flow>
            </div>
          </Section>
        )}
        {m.w.notes.length > 0 && (
          <Section key="notes" title="Notes">
            <div className="glass list">
              <Flow>
                {m.w.notes.slice(0, 15).map((n) => (
                  <motion.article key={n.id} {...flow} className={`feed ${n.kind}`}>
                    <Icon n={n.kind === "warning" ? "warn" : n.kind === "finding" ? "note" : "agent"} />
                    <div>
                      <Md text={n.text} />
                      <small>
                        {(n.on || n.run) && (
                          <button type="button" className="go" onClick={() => select(n.on ?? `run:${n.run}`)}>
                            {n.on ? refText(n.on) : "The agent’s run"}
                          </button>
                        )}
                        {(n.on || n.run) && ", "}
                        {age(n.created, m.now)}
                      </small>
                    </div>
                  </motion.article>
                ))}
              </Flow>
            </div>
          </Section>
        )}
        {old.length > 0 && (
          <Section key="old" title="Before that">
            <div className="glass list">
              <Flow>
                {old.map((r) => (
                  <Item key={r.id}>
                    <Mini k={`run:${r.id}`} act={face(r, m.w.box)[0]}>
                      {KIND[r.kind]}: {r.title}
                    </Mini>
                  </Item>
                ))}
              </Flow>
            </div>
          </Section>
        )}
      </Flow>
    </>
  );
}
