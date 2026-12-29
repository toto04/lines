/** Keeps the page's copy of the world in step with the server. No React and no DOM, so tests can hold answers back. */
import type { World } from "../shared/types";

export interface FeedOptions {
  fetch: (headers: Record<string, string>) => Promise<Response>;
  /** The page is in front of the user, so what it asks for counts as a visit. */
  visible: () => boolean;
  /** Shows a world that is newer than what is there. */
  show: (w: World) => void;
  /** Keeps it for the next time the page opens without a connection. */
  save: (text: string) => void;
  /** `door`: Lines itself asks this browser to sign in, or to be set up. */
  link: (l: "live" | "stale" | "signed-out" | "door") => void;
  /** When the dispatcher last asked for work, by the page's own clock. */
  heard: (at: string | null) => void;
}
/** From how long ago it was. The server's clock and the page's needn't agree. */
const back = (ms: number | null) => (ms === null ? null : new Date(Date.now() - Math.max(0, ms)).toISOString());

/** Both the server and the offline copy use this format. Reject incomplete snapshots before showing them. */
export function parseWorld(text: string): World {
  const w = JSON.parse(text) as World | null;
  const record = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (
    !w ||
    ![w.org, w.box, w.me].every((x) => typeof x === "string") ||
    !Number.isFinite(Date.parse(w.now)) ||
    !Number.isFinite(Date.parse(w.awaySince)) ||
    !Number.isFinite(w.version) ||
    !record(w.sync) ||
    !w.dispatcher ||
    typeof w.dispatcher.old !== "boolean" ||
    (w.dispatcher.at !== null && !Number.isFinite(Date.parse(w.dispatcher.at))) ||
    !record(w.reviewers) ||
    !record(w.mine) ||
    ![w.plans, w.items, w.team, w.tasks, w.runs, w.questions, w.notes].every(Array.isArray)
  )
    throw new Error("Incomplete world");
  return w;
}

/**
 * Only the answer to the newest request counts. Version numbers can't decide it: a server that restarts with another clock
 * or an older database may count from a lower one, and what it says is still what is true now.
 */
export function createFeed(o: FeedOptions) {
  /** Always the tag of what is shown and saved. */
  let tag = "";
  let turn = 0;
  let beats = 0;
  let running: Promise<void> | null = null;
  /** The latest announcement, until a successful request has caught up with it. */
  let wanted: { tag: string; retry: boolean } | null = null;

  async function read(mine: number) {
    const late = () => mine !== turn;
    const before = beats;
    try {
      // In the same request, so that this answer knows already how long the user was away.
      const res = await o.fetch({ ...(tag && { "if-none-match": tag }), ...(o.visible() && { "x-lines-visit": "1" }) });
      if (late()) return false;
      // An expired Access session redirects to its sign-in page.
      if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) {
        const said = res.type === "opaqueredirect" ? null : ((await res.json().catch(() => null)) as { door?: boolean } | null);
        if (!late()) o.link(said?.door ? "door" : "signed-out");
        return false;
      }
      if (res.status === 304) {
        o.link("live");
        return true;
      }
      if (!res.ok) throw new Error("World request failed");
      const text = await res.text();
      if (late()) return false;
      const w = parseWorld(text);
      o.show(w);
      const { at } = w.dispatcher;
      // The stream may have delivered a fresher heartbeat while the response was on its way.
      if (before === beats) o.heard(back(at === null ? null : Date.parse(w.now) - Date.parse(at)));
      // A proxy that compresses the answer again marks the tag as weak.
      tag = (res.headers.get("etag") ?? "").replace(/^W\//, "");
      o.save(text);
      return true;
    } catch {
      if (!late()) o.link("stale");
      return false;
    }
  }
  /** Asks now. An answer that is still on its way won't count any more, and who waits for it gets this one. */
  function load(): Promise<void> {
    const mine = ++turn;
    const before = wanted;
    const p: Promise<void> = read(mine).then((ok) => {
      if (mine !== turn) return running ?? undefined;
      running = null;
      if (!wanted) return;
      if (ok && (wanted === before || wanted.tag === tag)) wanted = null;
      else if (wanted.retry) {
        wanted.retry = false;
        void load();
      }
    });
    running = p;
    return p;
  }
  /** Asks, unless an answer is on its way. */
  const refresh = () => running ?? load();
  /** The server has this version now. */
  function signal(version: string) {
    const announced = `"${version}"`;
    if (!running && announced === tag && !wanted) return;
    wanted = { tag: announced, retry: true };
    if (!running) void load();
  }
  /** Comes every few seconds, with how many milliseconds ago the dispatcher asked for work. */
  function beat(data: string) {
    const age = JSON.parse(data) as number | null;
    beats++;
    o.heard(back(age));
  }
  /** What is shown is gone. An answer that is still on its way doesn't count, and the next one has to bring everything. */
  function drop() {
    turn++;
    tag = "";
    running = null;
    wanted = null;
  }
  return { load, refresh, signal, beat, drop };
}
