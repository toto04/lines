import { animate, motion, useIsPresent, useMotionValue, useMotionValueEvent } from "motion/react";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { age, onIt, refText } from "../../shared/logic";
import type { Key, RunKind } from "../../shared/types";
import { type Composer, calm, github, go, select, send, set, toast, useModel, useUI, VIEWS } from "../state";
import { KIND, useDispatcher } from "../views/Agents";
import { Chip, cx, Face, GitHubLink, Mark, Ring } from "./bits";
import { SHEET, sparksFrom, useSwipeAway } from "./effects";
import { Icon } from "./icons";
import { Pattern } from "./Pattern";

function Dialog({ label, className, onClose, children }: { label: string; className?: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const here = useIsPresent();
  const place = useMotionValue("translateY(0px)");
  useLayoutEffect(() => {
    const el = ref.current;
    el?.showModal();
    // Gives the focus back to where it was.
    return () => el?.close();
  }, []);
  const dim = useMotionValue(1);
  useMotionValueEvent(dim, "change", (v) => ref.current?.style.setProperty("--dim", String(v)));
  const pulled = useRef(0);
  useSwipeAway(ref, "y", {
    move: (px, size) => {
      place.stop();
      dim.stop();
      pulled.current = px;
      place.set(`translateY(${px}px)`);
      dim.set(1 - Math.min(1, px / size));
    },
    back: () => {
      const how = { duration: calm.matches ? 0 : 0.28, ease: SHEET };
      pulled.current = 0;
      animate(place, "translateY(0px)", how);
      animate(dim, 1, how);
    },
    away: onClose,
  });
  const away = (y: string) => ({ opacity: 0, ...(calm.matches ? {} : { transform: `translateY(${y})` }) });
  return (
    <motion.dialog
      ref={ref}
      aria-label={label}
      className={cx(className, !here && "away")}
      inert={!here}
      style={{ transform: place }}
      initial={away("-18px")}
      animate={{ opacity: 1, transform: "translateY(0px)" }}
      exit={{ ...away(`${pulled.current + 40}px`), transition: { duration: 0.18, ease: "easeInOut" } }}
      transition={{ duration: 0.3, ease: SHEET, opacity: { duration: 0.2, ease: "easeInOut" } }}
      onCancel={(e) => {
        // The browser would take it away at once.
        e.preventDefault();
        onClose();
      }}
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      {children}
    </motion.dialog>
  );
}

interface Hit {
  id: string;
  mark: ReactNode;
  name: string;
  side: string;
  run: () => void;
}
export function Finder() {
  const m = useModel();
  const sel = useUI((s) => s.sel);
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const hits = useMemo<Hit[]>(() => {
    const words = q.trim().toLowerCase().split(/\s+/);
    const hit = (s: string) => words.every((w) => s.toLowerCase().includes(w));
    const thing = (k: Key, side: string, text = m.title(k) ?? k): Hit => {
      const p = m.pull(k);
      const n = p && m.status(p);
      return { id: k, mark: n ? <Chip a={n.act} /> : <Mark k={k} />, name: text, side, run: () => select(k) };
    };
    const out: Hit[] = [];
    if (q.trim()) {
      for (const p of [...m.w.plans].sort((a, b) => Number(!!m.finished(a.id)) - Number(!!m.finished(b.id))))
        if (hit(p.name))
          out.push({
            id: p.id,
            mark: <Ring id={p.id} />,
            name: p.name,
            side: m.finished(p.id) ? "finished plan" : "plan",
            run: () => select(`plan:${p.id}`),
          });
      for (const u of new Set([...m.pulls.map((p) => p.author), ...m.w.tasks.flatMap((t) => t.assignee ?? [])]))
        if (hit(u)) out.push({ id: u, mark: <Face u={u} size={26} />, name: u, side: "person", run: () => select(`person:${u}`) });
      for (const t of m.w.tasks)
        if (hit(`${t.title} ${t.asks ?? ""} ${t.assignee ?? ""}`)) out.push(thing(`task:${t.id}`, "outside GitHub"));
      out.push(
        ...m.w.items
          .filter((i) => hit(`${i.key} ${i.title} ${i.author} ${m.plans.get(i.plan)?.name}`))
          .sort((a, b) => Number(m.isOpen(b.key)) - Number(m.isOpen(a.key)) || (a.updated < b.updated ? 1 : -1))
          .slice(0, 18)
          .map((i) => thing(i.key, refText(i.key))),
      );
    }
    const cmd = (name: string, icon: string, run: () => void): Hit => ({ id: name, mark: <Icon n={icon} />, name, side: "command", run });
    const cmds = [
      ...(sel && m.commands(sel).length
        ? m
            .commands(sel)
            .filter((c) => c !== "rabbit-trigger")
            .map((c) =>
              cmd(`${c === "work" ? "Hand over" : KIND[c]}: ${m.title(sel)}`, "agent", () =>
                set({ find: false, compose: { key: sel, kind: c } }),
              ),
            )
        : []),
      ...(sel && github(sel)
        ? [cmd(`Open ${refText(sel)} on GitHub`, "out", () => window.open(github(sel) as string, "_blank", "noopener"))]
        : []),
      ...VIEWS.map((v) => cmd(`Go to ${v.name}`, v.id, () => go(v.id))),
      cmd(m.w.admin ? "Go to your page: sign out, accounts" : "Go to your page: sign out", "people", () => go("you")),
      cmd("Go to Status", "clock", () => go("status")),
      ...(m.machine ? [cmd("New task for an agent", "plus", () => set({ find: false, compose: { key: null, kind: "custom" } }))] : []),
      cmd("Read GitHub again now", "time", () => void send("sync").then((ok) => ok && toast("Reading GitHub"))),
    ];
    return [...out, ...cmds.filter((c) => hit(c.name))];
  }, [q, m, sel]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: follows the highlighted line
  useEffect(() => {
    list.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  }, [at]);
  const pick = (h?: Hit) => {
    if (!h) return;
    set({ find: false });
    h.run();
  };
  return (
    <Dialog label="Find or do anything" className="finder" onClose={() => set({ find: false })}>
      <label data-grip>
        <Icon n="find" />
        <input
          value={q}
          placeholder="A PR, issue, plan, person or command"
          autoComplete="off"
          onChange={(e) => {
            setQ(e.target.value);
            setAt(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setAt((at + (e.key === "ArrowDown" ? 1 : -1) + hits.length) % Math.max(1, hits.length));
            } else if (e.key === "Enter") {
              e.preventDefault();
              pick(hits[at]);
            }
          }}
        />
      </label>
      <div className="hits" ref={list}>
        {hits.map((h, i) => (
          <button
            key={h.id}
            type="button"
            className={cx(i === at && "on")}
            onPointerMove={() => i !== at && setAt(i)}
            onClick={() => pick(h)}
          >
            {i === at && <motion.i layoutId="hit" transition={{ type: "spring", stiffness: 700, damping: 45 }} />}
            <span className="m">{h.mark}</span>
            <span className="n">{h.name}</span>
            <small>{h.side}</small>
          </button>
        ))}
        {!hits.length && <p className="empty">No match. Try a repo name or a number.</p>}
      </div>
    </Dialog>
  );
}

const NOTE: Partial<Record<RunKind, string>> = {
  review: "The review appears on GitHub under your name, like the ones your agents already post.",
  "look-after": "The agent pushes to the pull request’s branch and answers under your name. It never merges.",
  "rabbit-fix": "The agent pushes to the pull request’s branch and answers under your name.",
};
/** An issue that belongs to somebody else. Two people on one thing is the mistake that Lines is there to prevent. */
function TakeOver({ k, who, onYes }: { k: Key; who: string[]; onYes: () => void }) {
  const m = useModel();
  const i = m.issue(k);
  const them = who.join(" and ");
  return (
    <div className="take-over">
      <header data-grip>
        {who.slice(0, 3).map((u) => (
          <Face key={u} u={u} size={46} />
        ))}
        <div>
          <b>{onIt(who)}</b>
          <span>{m.title(k)}</span>
        </div>
      </header>
      <p>
        This issue is assigned to {them}, so take it that the work has started, even without a pull request. The last change to the issue
        was {age(i?.updated ?? null, m.now)}.
      </p>
      <p>
        If you take it over, you may both do the same work. Better ask first. Lines only adds you to the issue. It never takes anybody off
        it.
      </p>
      <footer>
        <GitHubLink k={k}>Ask on GitHub</GitHubLink>
        <span className="gap" />
        <button type="button" className="btn" onClick={onYes}>
          Take it over anyway
        </button>
        <button type="button" className="btn on" onClick={() => set({ compose: null })}>
          Leave it to them
        </button>
      </footer>
    </div>
  );
}
export function Compose({ c }: { c: Composer }) {
  const m = useModel();
  const theirs = c.kind === "work" && c.key ? m.issue(c.key) : undefined;
  // Decided when it opens: the dialog must not turn into another one while the user writes.
  const [who, setWho] = useState(() => (theirs && m.state(theirs) === "taken" ? m.others(theirs) : []));
  const field = useRef<HTMLTextAreaElement>(null);
  const warned = useRef(who.length > 0);
  // The button that had the focus is gone, and what comes next is the text.
  useEffect(() => {
    if (warned.current && !who.length) field.current?.focus();
  }, [who]);
  const link = useDispatcher();
  const [text, setText] = useState(() => (c.key ? m.brief(c.kind, c.key) : ""));
  const [busy, setBusy] = useState(false);
  const [stay, setStay] = useState(true);
  const p = c.key ? m.pull(c.key) : undefined;
  const mine = p?.author === m.w.me;
  const follow =
    c.kind === "review" && p && !p.outside
      ? mine
        ? "Look again after every fix, until nothing is left"
        : "Look again after every fix, until you approve it"
      : c.kind === "look-after"
        ? "Keep going until it’s merged"
        : c.kind === "work" && c.key && m.issue(c.key)
          ? "Then look after the pull request until it’s merged"
          : null;
  // It goes away by itself once the repo is there, and the text stays.
  const missing = m.notHere(c.kind, c.key, !follow || stay);
  const cautions = [...(missing ? [m.toHave(missing)] : []), ...(c.key ? m.cautions(c.key) : [])];
  // Somebody else can be faster while the user still writes. The server would refuse it.
  const possible = !missing && (c.key ? m.commands(c.key).includes(c.kind) : m.machine);
  const issue = c.kind === "work" && c.key ? m.issue(c.key) : undefined;
  const assigns = issue && !issue.assignees.includes(m.w.me) && !link.behind;
  const submit = async (el: Element) => {
    const sparks = sparksFrom(el, "--agent");
    setBusy(true);
    const ok = await send("runs", { kind: c.kind, on: c.key, brief: text, ...(follow ? { follow: stay } : {}) });
    setBusy(false);
    if (!ok) return;
    sparks();
    set({ compose: null });
    toast(link.on ? `On its way to ${m.w.box}` : `Saved. It goes out when ${m.w.box} connects.`);
  };
  return (
    <Dialog label={who.length ? "Somebody else is on it" : "Tell an agent"} className="compose" onClose={() => set({ compose: null })}>
      {who.length > 0 && c.key ? (
        <TakeOver k={c.key} who={who} onYes={() => setWho([])} />
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit(e.currentTarget.querySelector("[type=submit]") ?? e.currentTarget);
          }}
        >
          <header className="a-agent" data-grip>
            <Pattern act="agent" />
            <Icon n="agent" />
            <div>
              <b>{c.key ? KIND[c.kind] : "New task for an agent"}</b>
              {c.key && <span>{m.title(c.key)}</span>}
            </div>
          </header>
          {(cautions.length > 0 || !possible) && (
            <div className="caution">
              <b>{possible ? "Before you send it" : "You can’t send this now"}</b>
              {cautions.join(" ") || "Something has changed since you opened this."}
            </div>
          )}
          <label>
            What it should do
            <textarea
              ref={field}
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={6}
              required
              maxLength={8000}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && possible) e.currentTarget.form?.requestSubmit();
              }}
            />
          </label>
          {follow && (
            <label className="switch">
              <input type="checkbox" role="switch" aria-checked={stay} checked={stay} onChange={(e) => setStay(e.target.checked)} />
              <span>
                {follow}
                <small>
                  {c.kind === "review"
                    ? mine
                      ? "GitHub doesn’t let you approve your own pull request, so it only comments."
                      : "It wakes up for new commits and answers. It never approves: when nothing is left, Lines tells you."
                    : `It wakes up for comments from ${m.rabbits ? "CodeRabbit and the team" : "the team"}, failing checks and conflicts.`}
                </small>
              </span>
            </label>
          )}
          {p?.outside && c.kind === "review" && (
            <p className="soft">The author isn’t on the team: the agent only reads the code and never approves it.</p>
          )}
          {assigns && (
            <p className="soft">When the agent starts, the issue is assigned to you on GitHub, so the others see that it’s taken.</p>
          )}
          {NOTE[c.kind] && <p className="soft">{NOTE[c.kind]}</p>}
          <footer>
            <button type="button" className="btn" onClick={() => set({ compose: null })}>
              Cancel
            </button>
            <button type="submit" className="btn p a-agent" disabled={busy || !possible || !text.trim()}>
              <Icon n="send" />
              Send to {m.w.box}
            </button>
          </footer>
        </form>
      )}
    </Dialog>
  );
}
