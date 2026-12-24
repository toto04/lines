import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { age } from "../../shared/logic";
import type { Action, Run } from "../../shared/types";
import { select, send, set, toast, useModel } from "../state";
import { Chain, countdown, cx, Mini, Section, Sign, useNow } from "../ui/bits";
import { sparksFrom } from "../ui/effects";
import { Icon } from "../ui/icons";
import { ReadyRow } from "./Now";

export const KIND: Record<Run["kind"], string> = {
  review: "Review",
  "rabbit-fix": "Fix CodeRabbit’s comments",
  "rabbit-trigger": "Trigger CodeRabbit",
  prepare: "Prepare",
  work: "Work",
  custom: "Task",
};
const FACE: Record<Run["state"], [Action, string]> = {
  question: ["agent", "Needs an answer"],
  reported: ["agent", "Reported back"],
  working: ["wait", "Working"],
  queued: ["wait", "Waiting for Naydra"],
  scheduled: ["wait", "Scheduled"],
  failed: ["fix", "Couldn’t do it"],
  cancelled: ["stop", "Cancelled"],
};
export const useDispatcher = () => {
  const at = useModel().w.dispatcher.at;
  const now = useNow(15_000);
  return { at, on: !!at && now - +new Date(at) < 90_000 };
};

export function RunCard({ r, plain }: { r: Run; plain?: boolean }) {
  const m = useModel();
  const now = useNow(r.state === "scheduled" ? 1000 : 60_000);
  const [text, setText] = useState("");
  const q = m.question(r.id);
  const [act, label] = FACE[r.state];
  const lately = m.w.notes.find((n) => n.run === r.id);
  const answer = async (a: string, el: Element) => {
    const sparks = sparksFrom(el, "--agent");
    if (a.trim() && q && (await send(`questions/${q.id}/answer`, { text: a.trim() }))) {
      sparks();
      toast(r.thread ? "Answer sent to the agent" : "Answer saved. The agent will ask for it.");
    }
  };
  return (
    <motion.article
      layout={plain ? false : "position"}
      className={cx("run card", `a-${act}`, r.state)}
      data-key={plain ? undefined : `run:${r.id}`}
      initial={plain ? false : { opacity: 0, y: 18 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.94 }}
      onClick={plain ? undefined : (e) => select(`run:${r.id}`, { from: e.currentTarget })}
    >
      <Sign act={act} verb={label} />
      <div className="b">
        <small className="soft">
          {KIND[r.kind]}, {age(r.updated, m.now)}
        </small>
        <h3>{r.title}</h3>
        {r.on && <Chain k={r.on} />}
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
        {q && <p className="note ask">{q.text}</p>}
        {!q && r.summary && r.state !== "failed" && <p className={cx("note", !plain && "clamp")}>{r.summary}</p>}
        {r.error && <p className="note warn">{r.error}</p>}
        {!q && !r.summary && !r.error && lately && <p className="note">{lately.text}</p>}
        {r.links.length > 0 && (
          <div className="btns">
            {r.links.map((l) => (
              <a key={l.url} className="btn" href={l.url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
                <Icon n="out" />
                {l.label}
              </a>
            ))}
          </div>
        )}
        {q && (
          // biome-ignore lint/a11y/noStaticElementInteractions: only keeps clicks on the answer from opening the card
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
        )}
        {["scheduled", "queued", "working", "question"].includes(r.state) && (
          <button
            type="button"
            className="quiet"
            onClick={(e) => {
              e.stopPropagation();
              void send(`runs/${r.id}/cancel`);
            }}
          >
            Cancel
          </button>
        )}
      </div>
    </motion.article>
  );
}

export function Agents() {
  const m = useModel();
  const link = useDispatcher();
  const some = (...s: Run["state"][]) => m.w.runs.filter((r) => s.includes(r.state));
  const back = [...some("question"), ...some("reported", "failed").filter((r) => !r.seen)];
  const busy = some("working", "queued", "scheduled");
  const old = some("reported", "failed", "cancelled")
    .filter((r) => r.seen || r.state === "cancelled")
    .slice(0, 12);
  const by = m.w.tasks.filter((t) => t.origin === "agent" && t.state !== "done");
  const cards = (l: Run[]) => (
    <div className="cards">
      <AnimatePresence mode="popLayout">
        {l.map((r) => (
          <RunCard key={r.id} r={r} />
        ))}
      </AnimatePresence>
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
          <h1>Agents on Naydra</h1>
          <p>
            {link.on
              ? busy.length
                ? `Connected. ${busy.length} on the way.`
                : "Connected and free."
              : link.at
                ? `Not connected since ${age(link.at, m.now)}. What you send waits until it is back.`
                : "Not connected yet. What you send waits here."}
          </p>
        </div>
        <button type="button" className="btn p a-agent" onClick={() => set({ compose: { key: null, kind: "custom" } })}>
          <Icon n="plus" />
          New task
        </button>
      </header>
      {back.length > 0 && <Section title="Back to you">{cards(back)}</Section>}
      {busy.length > 0 && <Section title="On the way">{cards(busy)}</Section>}
      {!back.length && !busy.length && (
        <p className="empty">No agent is working. Open a pull request to send one, or start with something below.</p>
      )}
      {by.length > 0 && (
        <Section title="To-dos from agents">
          <div className="glass list">
            {by.map((t) => (
              <Mini key={t.id} k={`task:${t.id}`} act={t.kind} />
            ))}
          </div>
        </Section>
      )}
      <Section title="Ready to hand off" side={<span className="soft">the ones that hold up the most work come first</span>}>
        <div className="rows">
          {m
            .ready()
            .slice(0, 10)
            .map((x) => (
              <ReadyRow key={x.key} k={x.key} weight={x.weight} />
            ))}
        </div>
      </Section>
      {m.w.notes.length > 0 && (
        <Section title="Notes">
          <div className="glass list">
            {m.w.notes.slice(0, 15).map((n) => (
              <button
                key={n.id}
                type="button"
                className={`feed ${n.kind}`}
                onClick={() => (n.on || n.run) && select(n.on ?? `run:${n.run}`)}
              >
                <Icon n={n.kind === "warning" ? "warn" : n.kind === "finding" ? "note" : "agent"} />
                <span>
                  {n.text}
                  <small>
                    {n.on ? `${n.on.replace("#", " #")}, ` : ""}
                    {age(n.created, m.now)}
                  </small>
                </span>
              </button>
            ))}
          </div>
        </Section>
      )}
      {old.length > 0 && (
        <Section title="Before that">
          <div className="glass list">
            {old.map((r) => (
              <Mini key={r.id} k={`run:${r.id}`} act={FACE[r.state][0]}>
                {KIND[r.kind]}: {r.title}
              </Mini>
            ))}
          </div>
        </Section>
      )}
    </>
  );
}
