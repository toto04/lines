/** One store for the page: the world from the server, and where the user is in it. */
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { keyUrl, Model } from "../shared/logic";
import type { Action, Key, RunKind, World } from "../shared/types";

export type View = "now" | "plans" | "time" | "people" | "agents";
export const VIEWS: { id: View; name: string }[] = [
  { id: "now", name: "Now" },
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
  link: "live" | "stale" | "signed-out";
  view: View;
  sel: Key | null;
  /** The details sheet on small screens. */
  sheet: boolean;
  plan: string | null;
  filter: Action | null;
  by: "plan" | "person" | "repo";
  days: number;
  showDone: boolean;
  /** The finished plans are unfolded. */
  past: boolean;
  trail: Key[];
  at: number;
  find: boolean;
  compose: Composer | null;
  toast: { n: number; text: string } | null;
}

const PREFS = "lines-prefs";
const CACHE = "lines-world-2";
const stored = <T>(k: string): Partial<T> => {
  try {
    return JSON.parse(localStorage.getItem(k) ?? "{}") as Partial<T>;
  } catch {
    return {};
  }
};
let s: State = {
  model: null,
  link: "stale",
  view: "now",
  sel: null,
  sheet: false,
  plan: null,
  filter: null,
  by: "plan",
  days: 7,
  showDone: false,
  past: false,
  trail: [],
  at: -1,
  find: false,
  compose: null,
  toast: null,
  ...(({ by, days, plan }) => ({ ...(by && { by }), ...(days && { days }), ...(plan && { plan }) }))(stored<State>(PREFS)),
};
const subs = new Set<() => void>();
export const get = () => s;
export function set(p: Partial<State>) {
  s = { ...s, ...p };
  if ("by" in p || "days" in p || "plan" in p) localStorage.setItem(PREFS, JSON.stringify({ by: s.by, days: s.days, plan: s.plan }));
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
export function readHash() {
  const [v, k] = location.hash.slice(1).split("/");
  const view = VIEWS.find((x) => x.id === v)?.id ?? "now";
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
  const plan = s.view === "plans" ? m.planOf(key) : undefined;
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
export function toast(text: string) {
  clearTimeout(toastTimer);
  set({ toast: { n: Date.now(), text } });
  toastTimer = setTimeout(() => set({ toast: null }), 3400);
}
export const github = (k: Key) => keyUrl(k);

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
let tag = "";
function take(w: World) {
  const model = new Model({ ...w, now: new Date().toISOString() });
  // A plan that finishes while it's open stays open. The next visit starts with one that is under way.
  const keep = s.plan && model.plans.has(s.plan) && (s.model || !model.finished(s.plan));
  const { going, over } = model.roads();
  set({ model, link: "live", plan: keep ? s.plan : ((going[0] ?? over[0]?.plan ?? w.plans[0])?.id ?? null) });
  arrive(!!tag);
}
async function load() {
  try {
    const res = await fetch("/api/world", { headers: tag ? { "if-none-match": tag } : {}, redirect: "manual", cache: "no-store" });
    // An expired Access session redirects to its sign-in page.
    if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) return set({ link: "signed-out" });
    if (res.status === 304) return set({ link: "live" });
    if (!res.ok) return set({ link: "stale" });
    tag = res.headers.get("etag") ?? "";
    const text = await res.text();
    take(JSON.parse(text) as World);
    try {
      localStorage.setItem(CACHE, text);
    } catch {
      localStorage.removeItem(CACHE);
    }
  } catch {
    set({ link: "stale" });
  }
}
let queued: Promise<void> | null = null;
const refresh = () => {
  queued ??= load().finally(() => {
    queued = null;
  });
  return queued;
};
export async function send(path: string, body?: unknown, method = "POST"): Promise<boolean> {
  try {
    const res = await fetch(`/api/${path}`, {
      method,
      headers: { "x-lines": "1", "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      redirect: "manual",
    });
    if (res.type === "opaqueredirect") {
      set({ link: "signed-out" });
      return false;
    }
    if (!res.ok) {
      const e = (await res.json().catch(() => null)) as { error?: string } | null;
      toast(e?.error ?? "That didn’t work. Try again.");
      return false;
    }
    await load();
    return true;
  } catch {
    toast("No connection to Lines. Nothing was sent.");
    return false;
  }
}

export function start() {
  asked = location.hash;
  const old = localStorage.getItem(CACHE);
  const first = VIEWS.find((v) => v.id === location.hash.slice(1).split("/")[0]);
  if (first) set({ view: first.id });
  if (old)
    try {
      take(JSON.parse(old) as World);
      set({ link: "stale" });
    } catch {
      localStorage.removeItem(CACHE);
    }
  void refresh();
  let es: EventSource | null = null;
  const connect = () => {
    es?.close();
    es = new EventSource("/api/events");
    es.onmessage = (e) => {
      if (`"${e.data}"` !== tag) void refresh();
    };
    es.onerror = () => set({ link: s.link === "signed-out" ? "signed-out" : "stale" });
    es.onopen = () => set({ link: "live" });
  };
  connect();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    void refresh();
    if (es?.readyState === EventSource.CLOSED) connect();
  });
  // Keeps "seen" fresh and moves every "3h ago" along.
  setInterval(() => {
    if (document.hidden) return;
    void fetch("/api/seen", { method: "POST", headers: { "x-lines": "1" }, redirect: "manual" }).catch(() => {});
    if (s.model) set({ model: new Model({ ...s.model.w, now: new Date().toISOString() }) });
  }, 60_000);
  addEventListener("hashchange", readHash);
}
