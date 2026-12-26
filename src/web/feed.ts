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
  link: (l: "live" | "stale" | "signed-out") => void;
  /** When the dispatcher last asked for work, by the page's own clock. */
  heard: (at: string | null) => void;
}
/** From how long ago it was. The server's clock and the page's needn't agree. */
const back = (ms: number | null) => (ms === null ? null : new Date(Date.now() - ms).toISOString());

/**
 * Only the answer to the newest request counts. Version numbers can't decide it: a server that restarts with another clock
 * or an older database may count from a lower one, and what it says is still what is true now.
 */
export function createFeed(o: FeedOptions) {
  /** Always the tag of what is shown and saved. */
  let tag = "";
  let turn = 0;
  let running: Promise<void> | null = null;
  /** A version that was announced after the running request had started. */
  let wanted: string | null = null;

  async function read(mine: number) {
    const late = () => mine !== turn;
    try {
      // In the same request, so that this answer knows already how long the user was away.
      const res = await o.fetch({ ...(tag && { "if-none-match": tag }), ...(o.visible() && { "x-lines-visit": "1" }) });
      if (late()) return;
      // An expired Access session redirects to its sign-in page.
      if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) return o.link("signed-out");
      if (res.status === 304) return o.link("live");
      if (!res.ok) return o.link("stale");
      const text = await res.text();
      if (late()) return;
      const w = JSON.parse(text) as World;
      const { at } = w.dispatcher;
      o.heard(back(at === null ? null : +new Date(w.now) - +new Date(at)));
      o.show(w);
      // A proxy that compresses the answer again marks the tag as weak.
      tag = (res.headers.get("etag") ?? "").replace(/^W\//, "");
      o.save(text);
    } catch {
      if (!late()) o.link("stale");
    }
  }
  /** Asks now. An answer that is still on its way won't count any more, and who waits for it gets this one. */
  function load(): Promise<void> {
    const mine = ++turn;
    wanted = null;
    const p: Promise<void> = read(mine).then(() => {
      if (mine !== turn) return running ?? undefined;
      running = null;
      if (wanted !== null && `"${wanted}"` !== tag) void load();
    });
    running = p;
    return p;
  }
  /** Asks, unless an answer is on its way. */
  const refresh = () => running ?? load();
  /** The server has this version now. */
  function signal(version: string) {
    if (`"${version}"` === tag) return;
    if (running) wanted = version;
    else void load();
  }
  /** Comes every few seconds, with how many milliseconds ago the dispatcher asked for work. */
  const beat = (data: string) => o.heard(back(JSON.parse(data) as number | null));
  return { load, refresh, signal, beat };
}
