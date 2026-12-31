import { AnimatePresence, LayoutGroup, MotionConfig, MotionGlobalConfig, motion } from "motion/react";
import { useEffect, useRef } from "react";
import { age } from "../shared/logic";
import { back, calm, close, get, github, go, select, set, start, useModel, useUI, VIEWS, type View, wide } from "./state";
import { Ambient } from "./ui/Ambient";
import { Face } from "./ui/bits";
import { Compose, Finder } from "./ui/Dialogs";
import { Sparks, Tracks, useSteadyTaps } from "./ui/effects";
import { Icon } from "./ui/icons";
import { Panel } from "./ui/Panel";
import { Agents } from "./views/Agents";
import { Board } from "./views/Board";
import { Now } from "./views/Now";
import { People } from "./views/People";
import { Plans } from "./views/Plans";
import { Setup } from "./views/Setup";
import { Status as StatusView } from "./views/Status";
import { Time } from "./views/Time";
import { You } from "./views/You";

// Without this, Motion only leaves out what moves, and everything still fades.
const still = () => {
  MotionGlobalConfig.skipAnimations = calm.matches;
};
still();
calm.addEventListener("change", still);

const VIEW: Record<View, () => React.ReactNode> = {
  now: Now,
  board: Board,
  plans: Plans,
  time: Time,
  people: People,
  agents: Agents,
  status: StatusView,
  you: You,
};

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
    const rows = [...document.querySelectorAll<HTMLElement>("main :is(.row, .job, .piece)")];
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
    <button
      type="button"
      className={`status${bad ? " bad" : ""}`}
      title={sync.error ?? `GitHub was read ${age(sync.at, m.now)}`}
      onClick={() => go("status")}
    >
      <i />
      {link === "stale" ? "Offline" : sync.error ? `GitHub: ${age(sync.at, m.now)}` : "Live"}
    </button>
  );
}

function Shell() {
  const m = useModel();
  const view = useUI((s) => s.view);
  const sel = useUI((s) => s.sel);
  const find = useUI((s) => s.find);
  const compose = useUI((s) => s.compose);
  const toast = useUI((s) => s.toast);
  const main = useRef<HTMLElement>(null);
  const need = m.duties(m.w.me).todo.length;
  const wait = m.widget().agents.waiting;
  useSteadyTaps();
  useEffect(() => {
    document.title = need ? `(${need}) Lines` : "Lines";
  }, [need]);
  useEffect(() => {
    addEventListener("keydown", keys);
    return () => removeEventListener("keydown", keys);
  }, []);
  const V = VIEW[view];
  return (
    <div id="shell" data-panel={!!sel}>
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
        <button
          id="you"
          type="button"
          aria-label={`Your page, ${m.w.me}`}
          aria-current={view === "you" ? "page" : undefined}
          onClick={() => go("you")}
        >
          <Face u={m.w.me} size={34} />
        </button>
      </header>
      <motion.main ref={main} tabIndex={-1} layoutScroll>
        {/* The group: when one thing on a page changes its size, all the others know that they may have to move. */}
        <LayoutGroup>
          {/* Every view starts from the top, but only once the last one is out of sight. */}
          <AnimatePresence mode="wait" initial={false} onExitComplete={() => main.current?.scrollTo(0, 0)}>
            <motion.div
              key={view}
              className="view"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0, transition: { duration: 0.12, ease: "easeInOut" } }}
              transition={{ duration: 0.24, ease: "easeInOut" }}
            >
              <V />
            </motion.div>
          </AnimatePresence>
        </LayoutGroup>
        <Tracks root={main} />
      </motion.main>
      <Panel />
      <AnimatePresence>
        {find && <Finder key="find" />}
        {compose && <Compose key={`${compose.key}${compose.kind}`} c={compose} />}
      </AnimatePresence>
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
            {toast.key ? (
              <button type="button" onClick={() => select(toast.key as string)}>
                {toast.text}
                <Icon n="fwd" />
              </button>
            ) : (
              toast.text
            )}
          </motion.div>
        )}
      </AnimatePresence>
      <Sparks />
    </div>
  );
}

export function App() {
  // An organization can have nothing to show yet. Then its first read is over, all the same.
  const ready = useUI((s) => !!s.model && (s.model.w.items.length > 0 || !!s.model.w.sync.at));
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
          <clipPath id="round" clipPathUnits="objectBoundingBox">
            <circle cx="0.5" cy="0.5" r="0.5" />
          </clipPath>
        </defs>
      </svg>
      <Ambient />
      {link === "door" ? (
        <Setup />
      ) : ready ? (
        <Shell />
      ) : error ? (
        <Setup error={error} />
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
            ) : (
              "Reading GitHub. The first time takes about a minute."
            )}
          </p>
        </div>
      )}
    </MotionConfig>
  );
}
