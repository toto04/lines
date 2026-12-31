/** One store for the page: the world from the server, and where the user is in it. */
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { Model, refText } from "../shared/logic";
import type { Action, Key, RunKind, World } from "../shared/types";
import { createFeed, parseWorld } from "./feed";

export type View = "now" | "board" | "plans" | "time" | "people" | "agents" | "status" | "you";
/** They open from their own corner. */
const CORNER: readonly string[] = ["status", "you"] satisfies View[];
/** What the bar at the top offers. */
export const VIEWS: { id: View; name: string }[] = [
  { id: "now", name: "Now" },
  { id: "board", name: "Board" },
  { id: "plans", name: "Plans" },
  { id: "time", name: "Time" },
  { id: "people", name: "People" },
  { id: "agents", name: "Agents" },
];
export interface Composer {
  key: Key | null;
  kind: RunKind;
}
export interface State {
  model: Model | null;
  link: "live" | "stale" | "signed-out" | "door";
  /** When the dispatcher last asked for work. Newer than what the model says, which doesn't change for it. */
  heard: string | null;
  view: View;
  sel: Key | null;
  /** The details sheet on small screens. */
  sheet: boolean;
  plan: string | null;
  filter: Action | null;
  by: "plan" | "person" | "repo";
  /** How the board is sorted, and whose work it shows. null: everybody's. */
  board: "phase" | "person";
  whose: string | null;
  days: number;
  showDone: boolean;
  /** The finished plans are unfolded. */
  past: boolean;
  /** The others' pull requests on "Now" are unfolded. */
  elsewhere: boolean;
  trail: Key[];
  at: number;
  find: boolean;
  compose: Composer | null;
  /** `key`: what a tap on it opens. */
  toast: { n: number; text: string; key?: Key } | null;
}

const PREFS = "lines-prefs";
const CACHE = "lines-world-4";
/** Written when somebody signs out, so that the other tabs hear it at once. They may be offline. */
const OUT = "lines-out";
const forgetCache = (name = CACHE) => {
  try {
    localStorage.removeItem(name);
  } catch {
    // The browser may have disabled storage.
  }
};
const stored = <T>(k: string): Partial<T> => {
  try {
    return (JSON.parse(localStorage.getItem(k) ?? "{}") as Partial<T> | null) ?? {};
  } catch {
    return {};
  }
};
let s: State = {
  model: null,
  link: "stale",
  heard: null,
  view: "now",
  sel: null,
  sheet: false,
  plan: null,
  filter: null,
  by: "plan",
  board: "phase",
  whose: null,
  days: 7,
  showDone: false,
  past: false,
  elsewhere: false,
  trail: [],
  at: -1,
  find: false,
  compose: null,
  toast: null,
  ...(({ by, days, plan, board }) => ({ ...(by && { by }), ...(days && { days }), ...(plan && { plan }), ...(board && { board }) }))(
    stored<State>(PREFS),
  ),
};
const subs = new Set<() => void>();
export const get = () => s;
export function set(p: Partial<State>) {
  s = { ...s, ...p };
  if ("by" in p || "days" in p || "plan" in p || "board" in p)
    try {
      localStorage.setItem(PREFS, JSON.stringify({ by: s.by, days: s.days, plan: s.plan, board: s.board }));
    } catch {
      // Preferences can still apply to this page.
    }
  for (const f of subs) f();
}
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};
export const useUI = <T>(pick: (s: State) => T): T => useSyncExternalStore(subscribe, () => pick(s));
/** Views only render once there is a model. */
export const useModel = () => useUI((x) => x.model) as Model;

export const calm = matchMedia("(prefers-reduced-motion: reduce)");
export const wide = () => innerWidth > 1180;

/* moving around */
function hash() {
  const h = s.sel ? `#${s.view}/${encodeURIComponent(s.sel)}` : `#${s.view}`;
  if (location.hash !== h) history.replaceState(null, "", h);
}
const viewOf = (v = "") => (CORNER.includes(v) ? (v as View) : VIEWS.find((x) => x.id === v)?.id);
export function readHash() {
  const [v, k] = location.hash.slice(1).split("/");
  const view = viewOf(v) ?? "now";
  let key: string | null = null;
  try {
    key = k ? decodeURIComponent(k) : null;
  } catch {
    // Half an address is no address.
  }
  if (view !== s.view) turn(view);
  if (key && key !== s.sel) select(key, { quiet: !wide() && !s.model });
}
/** The user picks a view. An address that is still waiting for its data must not bring them back. */
export function go(view: View) {
  asked = null;
  turn(view);
}
function turn(view: View) {
  set({ view, sheet: false, find: false });
  hash();
}

/** Opens something in the panel. `from` is the sign that grows into the panel's banner. */
export function select(key: Key, o: { from?: Element | null; history?: boolean; quiet?: boolean } = {}) {
  const m = s.model;
  if (!m || m.title(key) === undefined) return;
  const trail = o.history || key === s.trail[s.at] ? s.trail : [...s.trail.slice(0, s.at + 1), key];
  const at = o.history ? s.at : trail.length - 1;
  const run = m.run(key);
  if (run && !run.seen && ["reported", "watching", "failed"].includes(run.state)) void send(`runs/${run.id}/seen`);
  const its = s.view === "plans" ? m.planOf(key) : undefined;
  // A roadmap issue without any others names a plan that isn't there.
  const plan = its && m.plans.has(its) ? its : undefined;
  const done = () => {
    set({ sel: key, trail, at, sheet: !o.quiet, find: false, ...(plan ? shown(plan) : {}) });
    hash();
  };
  const sign = o.from?.closest("[data-key]")?.querySelector<HTMLElement>(".sign");
  // Into a panel that has to open first there is nowhere to go.
  if (!sign || !s.sel || calm.matches || !document.startViewTransition || !wide()) return done();
  // The one that is fading out may still be there too.
  for (const b of document.querySelectorAll<HTMLElement>(".banner")) b.style.viewTransitionName = "none";
  sign.style.viewTransitionName = "sign";
  document
    .startViewTransition(() => {
      sign.style.viewTransitionName = "";
      flushSync(done);
    })
    .finished.catch(() => {});
}
export function back(n: -1 | 1) {
  const k = s.trail[s.at + n];
  if (!k) return;
  s = { ...s, at: s.at + n };
  select(k, { history: true });
}
export function close() {
  set({ sheet: false, ...(wide() ? { sel: null } : {}) });
  hash();
}
/** A finished plan is opened together with the place where it's kept. */
const shown = (plan: string): Partial<State> => ({ plan, ...(s.model?.finished(plan) && s.plan !== plan ? { past: true } : {}) });
export function toPlan(id: string, key?: Key) {
  set({ ...shown(id), view: "plans", sheet: false });
  select(key ?? `plan:${id}`, { quiet: true });
}
let toastTimer: ReturnType<typeof setTimeout>;
export function toast(text: string, key?: Key) {
  clearTimeout(toastTimer);
  set({ toast: { n: Date.now(), text, key } });
  // One that leads somewhere has to be read and reached.
  toastTimer = setTimeout(() => set({ toast: null }), key ? 9000 : 3400);
}
/** Merges happen on GitHub, so the page is often in the background when one opens the way to a to-do. */
let news: { tasks: string[]; pulls: Key[] } | null = null;
function remind(was: Model, m: Model) {
  const tasks = m.w.tasks.filter((t) => {
    const old = was.tasks.get(t.id);
    return old && t.assignee === m.w.me && was.order(old).first.length && !m.order(t).first.length;
  });
  const pulls = m.pulls.filter((p) => {
    const old = was.pull(p.key);
    return old && was.turn(old).first.some((o) => m.pull(o.first)?.merged) && !m.turn(p).first.length;
  });
  if (!tasks.length && !pulls.length) return;
  news = {
    tasks: [...(news?.tasks ?? []), ...tasks.map((t) => t.id)],
    pulls: [...(news?.pulls ?? []), ...pulls.map((p) => p.key)],
  };
}
/** Says it when somebody looks. Until then things go on: a to-do can be done from the phone, and the next merge can be over. */
function sayNews() {
  const m = s.model;
  if (!news || !m || document.hidden) return;
  const due = news.tasks
    .flatMap((i) => m.tasks.get(i) ?? [])
    .filter((t) => t.assignee === m.w.me && t.state === "todo" && !m.order(t).first.length);
  const next = news.pulls.flatMap((k) => m.pull(k) ?? []).find((p) => p.state === "open" && !m.turn(p).first.length);
  news = null;
  const t = due[0];
  // What is left by hand comes first. Without that, it's the turn of the next pull request.
  if (t) toast(`${m.when(t)}. Now by hand: ${due.length === 1 ? t.title : `${due.length} things`}`, `task:${t.id}`);
  else if (next) toast(`Merged. Next in line: ${refText(next.key)}, ${next.title}`, next.key);
}
export const github = (k: Key) => s.model?.org.url(k) ?? null;

/** The address the page was opened with, until it has been followed. */
let asked: string | null = null;
/**
 * Goes to what the address asks for as soon as there is something to show, so that nothing moves afterwards. What the saved
 * copy doesn't have may be in the one from the server.
 */
function arrive(last: boolean) {
  const m = s.model;
  const to = asked;
  if (to === null || !m?.w.items.length) return;
  const inside = to.includes("/");
  if (!s.sel) {
    history.replaceState(null, "", to || location.pathname);
    readHash();
    const top = m.duties(m.w.me).todo[0];
    // First look: open the most useful thing, so the panel is never empty on a big screen.
    if (top && wide() && !inside) select(s.view === "plans" && s.plan ? `plan:${s.plan}` : top.key, { quiet: true });
  }
  if (last || s.sel || !inside) asked = null;
}

/* server */
/** Shows a world: the saved copy first, then what the server sends. */
function take(w: World, saved = false) {
  // Somebody else has signed in with this browser, in another tab. Nothing that is open here is theirs.
  if (s.model && s.model.w.me !== w.me) {
    forgetCache();
    location.reload();
    return;
  }
  const model = new Model({ ...w, now: new Date().toISOString() });
  if (s.model) remind(s.model, model);
  // A plan that finishes while it's open stays open. The next visit starts with one that is under way.
  const keep = s.plan && model.plans.has(s.plan) && (s.model || !model.finished(s.plan));
  const { going, over } = model.roads();
  set({ model, link: saved ? "stale" : "live", plan: keep ? s.plan : ((going[0] ?? over[0]?.plan ?? w.plans[0])?.id ?? null) });
  arrive(!saved);
  sayNews();
}
function shut() {
  feed.drop();
  forgetCache();
  set({ link: "door", model: null, sel: null, find: false, compose: null, toast: null });
}
const feed = createFeed({
  // One that hangs, for example after the Mac slept, would hold up all the others.
  fetch: (headers) => fetch("/api/world", { headers, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(30_000) }),
  visible: () => !document.hidden,
  show: (w) => take(w),
  save: (text) => {
    try {
      localStorage.setItem(CACHE, text);
    } catch {
      forgetCache();
    }
  },
  link: (link) => {
    // Nobody is signed in any more, and whoever is next may be somebody else.
    if (link === "door") shut();
    else set({ link });
  },
  heard: (heard) => set({ heard }),
});
/** null: it didn't work, and the user knows. */
async function call(path: string, body: unknown, method: string): Promise<Response | null> {
  try {
    const res = await fetch(`/api/${path}`, {
      method,
      headers: { "x-lines": "1", "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      redirect: "manual",
    });
    if (res.type === "opaqueredirect") {
      set({ link: "signed-out" });
      return null;
    }
    if (!res.ok) {
      const e = (await res.json().catch(() => null)) as { error?: string; door?: boolean } | null;
      if (e?.door) {
        shut();
        return null;
      }
      toast(e?.error ?? "That didn’t work. Try again.");
      return null;
    }
    return res;
  } catch {
    toast("No connection to Lines. Nothing was sent.");
    return null;
  }
}
/** `again`: read the world after it, to see what it did. */
export async function send(path: string, body?: unknown, method = "POST", again = true): Promise<boolean> {
  const ok = !!(await call(path, body, method));
  if (ok && again) await feed.load();
  return ok;
}
/** For when the answer matters. null: there is none, and the user knows. */
export async function ask<T extends object>(path: string, body: unknown): Promise<T | null> {
  const res = await call(path, body, "POST");
  if (!res) return null;
  try {
    return (await res.json()) as T;
  } catch {
    toast("The answer got lost on the way. Look if it worked before you try again.");
    return null;
  }
}

const WAY = "lines-way";
/** Leaves for GitHub, and comes back to where the user wanted to go. Returns what went wrong, if it did. */
export async function signIn(): Promise<string | undefined> {
  try {
    const res = await fetch("/api/sign-in", { method: "POST", headers: { "x-lines": "1" }, redirect: "manual" });
    const data = (await res.json().catch(() => null)) as { url?: string; error?: string } | null;
    if (!res.ok || !data?.url) return data?.error ?? "That didn’t work. Try again.";
    try {
      sessionStorage.setItem(WAY, location.hash);
    } catch {
      // It starts at "Now" then.
    }
    location.assign(data.url);
  } catch {
    return "No connection to Lines. Try again.";
  }
}
export async function signOut(everywhere = false) {
  if (!(await send("account/sign-out", { everywhere }, "POST", false))) return;
  shut();
  try {
    localStorage.setItem(OUT, new Date().toISOString());
  } catch {
    // The other tabs hear it from the server.
  }
  location.replace("/");
}
/** The address from before the way to GitHub. */
function wayBack() {
  try {
    const to = sessionStorage.getItem(WAY);
    sessionStorage.removeItem(WAY);
    if (to && !location.hash) history.replaceState(null, "", to);
  } catch {
    // The browser may have disabled storage.
  }
}

export function start() {
  wayBack();
  asked = location.hash;
  const view = viewOf(location.hash.slice(1).split("/")[0]);
  if (view) set({ view });
  // It doesn't say who ignores an order.
  forgetCache("lines-world-3");
  try {
    const old = localStorage.getItem(CACHE);
    if (old) take(parseWorld(old), true);
  } catch {
    forgetCache();
  }
  void feed.refresh();
  let es: EventSource | null = null;
  let alive = 0;
  const connect = () => {
    es?.close();
    alive = Date.now();
    es = new EventSource("/api/events");
    es.onmessage = (e) => feed.signal(e.data);
    es.addEventListener("beat", (e) => {
      alive = Date.now();
      feed.beat(e.data);
    });
    es.onerror = () => {
      set({ link: s.link === "signed-out" || s.link === "door" ? s.link : "stale" });
      // The server refused. Asking says why: nobody may be signed in here any more.
      if (es?.readyState === EventSource.CLOSED && s.link === "stale") void feed.refresh();
    };
    es.onopen = () => {
      if (s.link !== "live") void feed.refresh();
    };
  };
  connect();
  /**
   * The browser gives up when something else answers for a server that restarts, and it doesn't notice a connection that
   * died in its sleep. Three beats without a sound are enough.
   */
  const listen = () => {
    if (es?.readyState === EventSource.CLOSED || Date.now() - alive > 60_000) connect();
  };
  const returnToPage = () => {
    if (document.hidden) return;
    // Not `refresh`: an answer that is on its way was asked for in the background and doesn't know about this visit.
    void feed.load().then(sayNews);
    listen();
  };
  const reconnect = () => {
    void feed.load();
    listen();
  };
  document.addEventListener("visibilitychange", returnToPage);
  addEventListener("online", reconnect);
  const signedOut = (e: StorageEvent) => e.key === OUT && e.newValue && shut();
  addEventListener("storage", signedOut);
  // Keeps "seen" fresh and moves every "3h ago" along.
  const timer = setInterval(() => {
    listen();
    if (s.link === "stale") void feed.refresh();
    if (document.hidden) return;
    void fetch("/api/seen", { method: "POST", headers: { "x-lines": "1" }, redirect: "manual" }).catch(() => {});
    if (s.model) set({ model: new Model({ ...s.model.w, now: new Date().toISOString() }) });
  }, 60_000);
  addEventListener("hashchange", readHash);
  return () => {
    es?.close();
    clearInterval(timer);
    document.removeEventListener("visibilitychange", returnToPage);
    removeEventListener("online", reconnect);
    removeEventListener("storage", signedOut);
    removeEventListener("hashchange", readHash);
  };
}
