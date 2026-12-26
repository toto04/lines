import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { useEffect, useRef } from "react";
import { age } from "../shared/logic";
import { back, close, get, github, go, select, set, start, useModel, useUI, VIEWS, type View, wide } from "./state";
import { Ambient } from "./ui/Ambient";
import { Compose, Finder } from "./ui/Dialogs";
import { Sparks, Tracks, useSteadyTaps } from "./ui/effects";
import { Icon } from "./ui/icons";
import { Panel } from "./ui/Panel";
import { Agents } from "./views/Agents";
import { Now } from "./views/Now";
import { People } from "./views/People";
import { Plans } from "./views/Plans";
import { Time } from "./views/Time";

const VIEW: Record<View, () => React.ReactNode> = { now: Now, plans: Plans, time: Time, people: People, agents: Agents };

function keys(e: KeyboardEvent) {
  const s = get();
  const t = e.target as Element;
  if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !t.matches("input,textarea"))) {
    e.preventDefault();
    return set({ find: true, compose: null });
  }
  if (t.matches("input,textarea") || s.find || s.compose || e.metaKey || e.ctrlKey || e.altKey || !s.model) return;
  const v = VIEWS[Number(e.key) - 1];
  if (v) return go(v.id);
  if (e.key === "j" || e.key === "k") {
    const rows = [...document.querySelectorAll<HTMLElement>("main .row")];
    const i = rows.findIndex((r) => r.dataset.key === s.sel);
    const n = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "j" ? 1 : -1)))];
    if (!n) return;
    n.focus({ preventScroll: true });
    n.scrollIntoView({ block: "nearest" });
    select(n.dataset.key as string, { quiet: !wide() });
  } else if (e.key === "o" && s.sel) {
    const u = github(s.sel);
    if (u) window.open(u, "_blank", "noopener");
  } else if (e.key === "a" && s.sel && s.model.commands(s.sel).length) {
    e.preventDefault();
    set({ compose: { key: s.sel, kind: s.model.task(s.sel) ? "prepare" : "work" } });
  } else if (e.key === "[") back(-1);
  else if (e.key === "]") back(1);
  else if (e.key === "Escape") close();
}

function Status() {
  const link = useUI((s) => s.link);
  const m = useModel();
  const { sync } = m.w;
  if (link === "signed-out")
    return (
      <button type="button" className="status bad" onClick={() => location.reload()}>
        <i />
        Sign in again
      </button>
    );
  const bad = link === "stale" || sync.error;
  return (
    <span className={`status${bad ? " bad" : ""}`} title={sync.error ?? `GitHub was read ${age(sync.at, m.now)}`}>
      <i />
      {link === "stale" ? "Offline" : sync.error ? `GitHub: ${age(sync.at, m.now)}` : "Live"}
    </span>
  );
}

function Shell() {
  const m = useModel();
  const view = useUI((s) => s.view);
  const sheet = useUI((s) => s.sheet);
  const sel = useUI((s) => s.sel);
  const find = useUI((s) => s.find);
  const compose = useUI((s) => s.compose);
  const toast = useUI((s) => s.toast);
  const main = useRef<HTMLElement>(null);
  const need = m.duties(m.w.me).todo.length;
  const wait = m.widget().agents.waiting;
  useSteadyTaps();
  // biome-ignore lint/correctness/useExhaustiveDependencies: every view starts from the top
  useEffect(() => {
    main.current?.scrollTo(0, 0);
  }, [view]);
  useEffect(() => {
    document.title = need ? `(${need}) Lines` : "Lines";
  }, [need]);
  // First look: open the most useful thing, so the panel is never empty on a big screen.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only once
  useEffect(() => {
    const top = m.duties(m.w.me).todo[0];
    if (!get().sel && top && wide() && !location.hash.includes("/"))
      select(get().view === "plans" && get().plan ? `plan:${get().plan}` : top.key, { quiet: true });
    addEventListener("keydown", keys);
    return () => removeEventListener("keydown", keys);
  }, []);
  const V = VIEW[view];
  return (
    <div id="shell" className={sheet ? "sheet" : ""} data-panel={!!sel}>
      <header id="top">
        <a className="brand" href="#now">
          <svg viewBox="0 0 46 26" aria-hidden="true">
            <path className="r1" d="M-4 7H13l12 12H50" />
            <path className="r2" d="M-4 19H13L25 7H50" />
            <circle cx="19" cy="13" r="6.500" />
          </svg>
          Lines
        </a>
        <nav aria-label="Views">
          {VIEWS.map((v) => {
            const n = v.id === "now" ? need : v.id === "agents" ? wait : 0;
            return (
              <a
                key={v.id}
                href={`#${v.id}`}
                aria-current={v.id === view ? "page" : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  go(v.id);
                }}
              >
                {v.id === view && <motion.i layoutId="tab" transition={{ type: "spring", stiffness: 430, damping: 34 }} />}
                <Icon n={v.id} />
                <span>{v.name}</span>
                {n > 0 && <b>{n}</b>}
              </a>
            );
          })}
        </nav>
        <Status />
        <button id="find" type="button" onClick={() => set({ find: true })}>
          <Icon n="find" />
          <span>Find or do anything</span>
          <kbd>/</kbd>
        </button>
      </header>
      <motion.main ref={main} tabIndex={-1} layoutScroll>
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={view}
            className="view"
            initial={{ opacity: 0, x: 44, filter: "blur(7px)" }}
            animate={{ opacity: 1, x: 0, filter: "blur(0px)", transitionEnd: { filter: "none", transform: "none" } }}
            exit={{ opacity: 0, x: -34, filter: "blur(7px)", transition: { duration: 0.12 } }}
            transition={{ duration: 0.28, ease: [0.2, 0.8, 0.2, 1] }}
          >
            <V />
          </motion.div>
        </AnimatePresence>
        <Tracks root={main} />
      </motion.main>
      <Panel />
      <button type="button" id="scrim" aria-label="Close details" onClick={close} tabIndex={-1} />
      {find && <Finder />}
      {compose && <Compose key={`${compose.key}${compose.kind}`} c={compose} />}
      <AnimatePresence>
        {toast && (
          <motion.div
            key={toast.n}
            id="toast"
            role="status"
            initial={{ x: "-140%", opacity: 0 }}
            animate={{ x: "-50%", opacity: 1 }}
            exit={{ x: "60%", opacity: 0 }}
            transition={{ type: "spring", stiffness: 260, damping: 27 }}
          >
            {toast.text}
          </motion.div>
        )}
      </AnimatePresence>
      <Sparks />
    </div>
  );
}

export function App() {
  const ready = useUI((s) => !!s.model && s.model.w.items.length > 0);
  const link = useUI((s) => s.link);
  const error = useUI((s) => s.model?.w.sync.error);
  useEffect(start, []);
  return (
    <MotionConfig reducedMotion="user">
      <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
        <defs>
          <linearGradient id="g-decide" x1="0" y1="0" x2="1" y2="1">
            <stop stopColor="#ffe06b" />
            <stop offset="1" stopColor="#ff9f1a" />
          </linearGradient>
        </defs>
      </svg>
      <Ambient />
      {ready ? (
        <Shell />
      ) : (
        <div className="boot">
          <svg viewBox="0 0 220 70" aria-hidden="true">
            <path className="r1" d="M0 18H70l36 36H220" />
            <path className="r2" d="M0 54H70l36-36H220" />
            <circle cx="88" cy="36" r="13" />
          </svg>
          <p>
            {link === "signed-out" ? (
              <button type="button" className="btn" onClick={() => location.reload()}>
                Sign in again
              </button>
            ) : error ? (
              `Can’t read GitHub: ${error}`
            ) : (
              "Reading GitHub. The first time takes about a minute."
            )}
          </p>
        </div>
      )}
    </MotionConfig>
  );
}
