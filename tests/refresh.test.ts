/** How an open page and the server stay in step. The page's side is the real feed, the server's side is the real app. */
import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { createApp } from "../src/server/app";
import type { Store } from "../src/server/store";
import { connected } from "../src/shared/logic";
import type { World } from "../src/shared/types";
import { createFeed } from "../src/web/feed";
import { issue, signedIn, store } from "./helpers";

afterEach(() => void setSystemTime());
/** What a browser does with the answer before the page sees it. */
const unzip = async (res: Response) => {
  if (res.headers.get("content-encoding") !== "gzip") return res;
  const headers = new Headers(res.headers);
  headers.delete("content-encoding");
  return new Response(Bun.gunzipSync(await res.arrayBuffer()), { status: res.status, headers });
};
const settle = () => new Promise((done) => setTimeout(done, 5));

const serve = (s: Store, o: { pollMs?: number; beatMs?: number } = {}) =>
  createApp({
    store: s,
    auth: signedIn(s, (r) => (r.url.includes("/dispatch/") ? "agent" : "user")),
    poke: () => {},
    look: async () => {},
    dist: "/nonexistent",
    webhookSecret: "",
    pollMs: 1,
    ...o,
  });

const lastSeen = (s: Store) => (s.db.query("SELECT lastSeen AS at FROM users").get() as { at: string }).at;

/** A page. With `hold`, answers of the server wait until the test lets them through, in any order. */
function page(first: Store, beatMs?: number) {
  const p = {
    app: serve(first, { beatMs }),
    visible: true,
    hold: false,
    /** The answers that wait: their number is the order in which the page asked. */
    held: [] as (() => Promise<void>)[],
    asked: [] as Headers[],
    shown: [] as World[],
    saved: null as string | null,
    link: "stale",
    heard: null as string | null,
  };
  const feed = createFeed({
    fetch: async (headers) => {
      const req = new Request("http://x/api/world", { headers });
      p.asked.push(req.headers);
      const res = await unzip(await p.app(req));
      if (p.hold)
        await new Promise<void>((go) =>
          p.held.push(async () => {
            go();
            await settle();
          }),
        );
      return res;
    },
    visible: () => p.visible,
    show: (w) => {
      p.shown.push(w);
      p.link = "live";
    },
    save: (text) => {
      p.saved = text;
    },
    link: (l) => {
      p.link = l;
    },
    heard: (at) => {
      p.heard = at;
    },
  });
  const notes = (w?: World | null) => w && Object.values(w.mine);
  return Object.assign(p, {
    feed,
    /** The user's notes in what the page shows, and in its offline copy. */
    now: () => notes(p.shown.at(-1)),
    copy: () => notes(p.saved ? (JSON.parse(p.saved) as World) : null),
  });
}
/** What the event stream would say now. */
const event = async (app: ReturnType<typeof serve>) => {
  const res = await app(new Request("http://x/api/events"));
  const r = res.body?.getReader();
  const text = new TextDecoder().decode((await r?.read())?.value);
  await r?.cancel();
  return /^data: (.*)$/m.exec(text)?.[1] ?? "";
};

/** Reads the event stream until the test ends it. */
const listen = async (app: ReturnType<typeof serve>, p?: ReturnType<typeof page>) => {
  const r = (await app(new Request("http://x/api/events"))).body?.getReader();
  const got = { beats: [] as string[], news: [] as string[], stop: () => r?.cancel() };
  void (async () => {
    for (let x = await r?.read(); x && !x.done; x = await r?.read())
      for (const e of new TextDecoder().decode(x.value).split("\n\n").filter(Boolean)) {
        const data = /^data: (.*)$/m.exec(e)?.[1] ?? "";
        if (e.startsWith("event: beat")) {
          got.beats.push(data);
          p?.feed.beat(data);
        } else {
          got.news.push(data);
          p?.feed.signal(data);
        }
      }
  })();
  await settle();
  return got;
};

describe("somebody signs out", () => {
  test("while an answer is on its way: it isn't shown or saved, and the next one brings everything", async () => {
    const s = store();
    const p = page(s);
    s.first.note("a", "one");
    await p.feed.load();
    p.hold = true;
    s.first.note("a", "two");
    const before = p.feed.load();
    await settle();
    p.feed.drop();
    p.saved = null;
    await p.held[0]?.();
    await before;
    expect([p.shown.length, p.saved]).toEqual([1, null]);
    p.hold = false;
    await p.feed.refresh();
    expect(p.asked.at(-1)?.get("if-none-match")).toBeNull();
    expect([p.now(), p.copy()]).toEqual([["two"], ["two"]]);
  });
});

describe("an older answer never replaces a newer one", () => {
  test("the answer to a mutation overtakes a refresh that started before it", async () => {
    const s = store();
    const p = page(s);
    p.hold = true;
    s.first.note("a", "one");
    const before = p.feed.refresh();
    await settle();
    s.first.note("a", "two");
    const after = p.feed.load();
    await settle();
    await p.held[1]?.();
    expect(p.now()).toEqual(["two"]);
    await p.held[0]?.();
    await Promise.all([before, after]);
    expect([p.now(), p.copy()]).toEqual([["two"], ["two"]]);

    // The tag belongs to what is shown, so there is nothing new.
    p.hold = false;
    await p.feed.refresh();
    expect(p.shown).toHaveLength(1);
    expect(p.link).toBe("live");
  });
  test("an older answer that arrives first is left out too, and who waits for it gets the newer one", async () => {
    const s = store();
    const p = page(s);
    p.hold = true;
    let done = false;
    const before = p.feed.refresh().then(() => {
      done = true;
    });
    await settle();
    s.first.note("a", "two");
    void p.feed.load();
    await settle();
    await p.held[0]?.();
    expect([p.shown.length, done]).toEqual([0, false]);
    await p.held[1]?.();
    await before;
    expect(p.now()).toEqual(["two"]);
  });
  test("an older request that fails says nothing about the newer one", async () => {
    const s = store();
    const p = page(s);
    let fail = (_: Error) => {};
    const real = p.app;
    p.app = () => new Promise((_, no) => (fail = no));
    const before = p.feed.refresh();
    p.app = real;
    await p.feed.load();
    fail(new Error("offline"));
    await before;
    expect(p.link).toBe("live");
  });
});

describe("a change that is announced during a refresh", () => {
  test("is read after it", async () => {
    const s = store();
    const p = page(s);
    p.hold = true;
    s.first.note("a", "one");
    void p.feed.refresh();
    await settle();
    s.first.note("a", "two");
    p.feed.signal(await event(p.app));
    s.first.note("a", "three");
    p.feed.signal(await event(p.app));
    p.hold = false;
    await p.held[0]?.();
    await settle();
    expect([p.now(), p.copy()]).toEqual([["three"], ["three"]]);
    // Two changes, one more request.
    expect(p.asked).toHaveLength(2);
  });
  test("costs nothing if the answer has it already", async () => {
    const s = store();
    const p = page(s);
    p.hold = true;
    void p.feed.refresh();
    await settle();
    p.feed.signal(await event(p.app));
    await p.held[0]?.();
    p.feed.signal(await event(p.app));
    await settle();
    expect(p.asked).toHaveLength(1);
  });
  test("is tried once more when the refresh fails, and not forever", async () => {
    const s = store();
    const p = page(s);
    const real = p.app;
    let calls = 0;
    p.app = async () => {
      calls++;
      await settle();
      throw new Error("offline");
    };
    void p.feed.refresh();
    p.feed.signal("x");
    await settle();
    await settle();
    await settle();
    expect([calls, p.link]).toEqual([2, "stale"]);
    p.app = real;
    await p.feed.refresh();
    expect(p.link).toBe("live");
  });
  test("survives a failed foreground request that overtook the signalled refresh", async () => {
    const s = store();
    const p = page(s);
    s.first.note("a", "one");
    await p.feed.refresh();
    p.hold = true;
    s.first.note("a", "two");
    const background = p.feed.refresh();
    await settle();
    s.first.note("a", "three");
    p.feed.signal(await event(p.app));
    const real = p.app;
    p.app = async () => {
      p.app = real;
      throw new DOMException("The request timed out", "TimeoutError");
    };
    p.hold = false;
    await p.feed.load();
    await p.held[0]?.();
    await background;
    await settle();
    expect([p.now(), p.copy(), p.link]).toEqual([["three"], ["three"], "live"]);
    expect(p.shown.map((w) => w.mine.a)).toEqual(["one", "three"]);
  });
  test("an announcement of the applied tag still matters while another snapshot is on the way", async () => {
    const s = store();
    s.first.note("a", "first server");
    const p = page(s);
    const first = p.app;
    await p.feed.refresh();
    const other = store();
    other.first.note("a", "other server");
    p.app = serve(other);
    p.hold = true;
    p.feed.signal(await event(p.app));
    await settle();
    p.app = first;
    p.feed.signal(await event(first));
    p.hold = false;
    await p.held[0]?.();
    await settle();
    expect([p.now(), p.copy()]).toEqual([["first server"], ["first server"]]);
  });
});

describe("the tag, what is shown and the offline copy", () => {
  test("stay as they were when an answer breaks off", async () => {
    const s = store();
    const p = page(s);
    s.first.note("a", "one");
    await p.feed.refresh();
    s.first.note("a", "two");
    const real = p.app;
    p.app = async (r) => {
      const res = await real(r);
      return new Response('{"me":"m', { headers: { etag: res.headers.get("etag") as string } });
    };
    await p.feed.refresh();
    expect([p.now(), p.copy(), p.link]).toEqual([["one"], ["one"], "stale"]);
    p.app = real;
    await p.feed.refresh();
    expect([p.now(), p.copy(), p.link]).toEqual([["two"], ["two"], "live"]);
  });
  test("a proxy that marks the tag as weak doesn't cause extra requests", async () => {
    const s = store();
    const p = page(s);
    const real = p.app;
    p.app = async (r) => {
      const res = await real(r);
      const headers = new Headers(res.headers);
      headers.set("etag", `W/${headers.get("etag")}`);
      return new Response(res.body, { status: res.status, headers });
    };
    await p.feed.refresh();
    p.feed.signal(await event(real));
    await settle();
    expect(p.asked).toHaveLength(1);
    await p.feed.refresh();
    expect(p.shown).toHaveLength(1);
  });
});

describe("after a restart of the server", () => {
  test("its data is taken, even if its clock went back or it came up with an older database", async () => {
    const t = Date.now();
    setSystemTime(t);
    const s = store();
    s.first.note("a", "before");
    const p = page(s);
    await p.feed.refresh();
    setSystemTime(t - 36e5);
    const restored = store();
    p.app = serve(restored);
    p.feed.signal(await event(p.app));
    await settle();
    expect([p.now(), p.copy(), p.link]).toEqual([[], [], "live"]);
  });
  test("the same version number doesn't pass for the same data", async () => {
    setSystemTime(Date.now());
    const p = page(store());
    const a = p.app;
    await p.feed.refresh();
    const other = store();
    p.app = serve(other);
    expect(await event(p.app)).not.toBe(await event(a));
    p.feed.signal(await event(p.app));
    await settle();
    expect(p.shown).toHaveLength(2);
  });
});

describe("visits", () => {
  const at = (time: string) => setSystemTime(new Date(`2026-03-02T${time}:00Z`));
  const away = (p: ReturnType<typeof page>) => p.shown.at(-1)?.awaySince.slice(11, 16);
  /** GitHub has something new, and the page hears of it. */
  const news = async (s: Store, p: ReturnType<typeof page>, time: string) => {
    at(time);
    s.first.note("news", time);
    p.feed.signal(await event(p.app));
    await settle();
    expect(p.now()).toEqual([time]);
  };
  const open = async () => {
    const s = store();
    const p = page(s);
    at("08:00");
    s.first.seen();
    at("10:00");
    await p.feed.refresh();
    p.visible = false;
    return { s, p };
  };
  for (const times of [["11:00"], ["10:40", "11:20", "12:00"]])
    test(`updates in the background at ${times.join(", ")} don't count as one`, async () => {
      const { s, p } = await open();
      for (const t of times) await news(s, p, t);
      at(times.length === 1 ? "12:00" : "12:10");
      p.visible = true;
      const before = p.shown.length;
      await p.feed.load();
      expect(p.shown).toHaveLength(before + 1);
      expect(away(p)).toBe("10:00");
    });
  test("the first answer after coming back is right, even if a background one is on its way", async () => {
    const { s, p } = await open();
    p.hold = true;
    at("11:59");
    s.first.note("news", "x");
    p.feed.signal(await event(p.app));
    await settle();
    at("12:00");
    p.visible = true;
    const before = p.shown.length;
    void p.feed.load();
    await settle();
    for (const go of p.held) await go();
    expect(p.shown).toHaveLength(before + 1);
    expect(away(p)).toBe("10:00");
  });
  test("coming back after a short while changes nothing", async () => {
    const { p } = await open();
    expect(away(p)).toBe("08:00");
    at("10:20");
    p.visible = true;
    await p.feed.load();
    expect([away(p), p.shown.length]).toEqual(["08:00", 1]);
  });
  test("what happens while the page is in front counts", async () => {
    const { s, p } = await open();
    p.visible = true;
    for (const t of ["10:40", "11:20", "12:00"]) await news(s, p, t);
    p.visible = false;
    await news(s, p, "13:30");
    at("14:00");
    p.visible = true;
    await p.feed.load();
    expect(away(p)).toBe("12:00");
  });
  test("a hidden tab stays current while the visible tab keeps recording visits", async () => {
    const { s, p } = await open();
    const front = page(s);
    at("10:40");
    await front.feed.load();
    await news(s, p, "11:20");
    at("12:00");
    p.visible = true;
    front.visible = false;
    await p.feed.load();
    expect(away(p)).toBe("10:40");
    expect(lastSeen(s).slice(11, 16)).toBe("12:00");
  });
  test("cross-origin simple requests and preflights cannot record a visit", async () => {
    const { s, p } = await open();
    at("11:00");
    const origin = "https://other.example";
    await p.app(new Request("http://x/api/world", { headers: { origin } }));
    await p.app(new Request("http://x/api/seen", { method: "POST", headers: { origin } }));
    const preflight = await p.app(
      new Request("http://x/api/world", {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "GET", "access-control-request-headers": "x-lines-visit" },
      }),
    );
    expect(preflight.headers.has("access-control-allow-origin")).toBe(false);
    expect(lastSeen(s).slice(11, 16)).toBe("10:00");
  });
  test("a page from before the update still says so once a minute, and hears what came of it", async () => {
    const { s, p } = await open();
    // It asks without the header and sends this while it's in front.
    const ping = () => p.app(new Request("http://x/api/seen", { method: "POST", headers: { "x-lines": "1" } }));
    await news(s, p, "11:00");
    at("12:00");
    const was = await event(p.app);
    await ping();
    p.feed.signal(await event(p.app));
    await settle();
    expect(await event(p.app)).not.toBe(was);
    expect(away(p)).toBe("10:00");
  });
  test("an open event stream hears about a new time away", async () => {
    const { p } = await open();
    const stream = await listen(p.app);
    at("12:00");
    await p.app(new Request("http://x/api/seen", { method: "POST", headers: { "x-lines": "1" } }));
    await settle();
    expect(stream.news).toHaveLength(2);
    await stream.stop();
  });
});

describe("the dispatcher's connection", () => {
  const poll = (app: ReturnType<typeof serve>, v = 3) => app(new Request(`http://x/api/dispatch/poll?v=${v}`)).then((r) => r.json());
  const tagged = async (app: ReturnType<typeof serve>, tag?: string) => {
    const res = await unzip(await app(new Request("http://x/api/world", { headers: tag ? { "if-none-match": tag } : {} })));
    return { status: res.status, tag: res.headers.get("etag") as string, w: res.status === 200 ? ((await res.json()) as World) : null };
  };

  test("a first connection, a new version and a return change the world's tag, a further poll doesn't", async () => {
    const t = Date.now();
    setSystemTime(t);
    const s = store();
    s.db.run("DELETE FROM boxes");
    const app = serve(s);
    const none = await tagged(app);
    expect(none.w?.dispatcher).toMatchObject({ at: null, none: true });
    await poll(app, 1);
    const first = await tagged(app, none.tag);
    expect(first.w?.dispatcher).toMatchObject({ at: new Date(t).toISOString(), none: false, old: true, behind: true });
    setSystemTime(t + 25_000);
    await poll(app, 1);
    expect((await tagged(app, first.tag)).status).toBe(304);
    await poll(app, 2);
    const second = await tagged(app, first.tag);
    expect(second.w?.dispatcher).toMatchObject({ old: false, behind: true });
    await poll(app, 3);
    const third = await tagged(app, second.tag);
    expect(third.w?.dispatcher).toMatchObject({ old: false, behind: false });
    setSystemTime(t + 10 * 60_000);
    expect((await tagged(app, third.tag)).status).toBe(304);
    await poll(app, 3);
    expect((await tagged(app, third.tag)).w?.dispatcher.at).toBe(new Date(t + 10 * 60_000).toISOString());
  });

  test("an open page follows it through a quiet hour, and notices by itself when it's gone", async () => {
    // The page's clock is right, the test moves it. Its connection to the server is the real event stream.
    let t = Date.now();
    setSystemTime(t);
    const s = store();
    const p = page(s, 1);
    const on = () => connected(p.heard, Date.now());
    const stream = await listen(p.app, p);
    expect([on(), p.shown.length]).toEqual([false, 1]);
    await poll(p.app);
    await settle();
    expect([on(), p.shown.length]).toEqual([true, 2]);
    for (let i = 0; i < 144; i++) {
      t += 25_000;
      setSystemTime(t);
      await poll(p.app);
      await settle();
      expect(on()).toBe(true);
    }
    // Nothing was read again for it.
    expect([p.asked.length, stream.news.length]).toEqual([2, 2]);
    setSystemTime(t + 89_000);
    await settle();
    expect(on()).toBe(true);
    setSystemTime(t + 91_000);
    await settle();
    expect([on(), p.asked.length]).toEqual([false, 2]);
    // Even if the page can't hear anything any more.
    await stream.stop();
    setSystemTime(t + 36e5);
    expect(on()).toBe(false);
  });

  test("a page with a wrong clock sees it too", async () => {
    const t = Date.now();
    setSystemTime(t);
    const p = page(store(), 1);
    await poll(p.app);
    const real = p.app;
    p.app = async (r) => {
      const res = await real(r);
      setSystemTime(t + 36e5);
      return res;
    };
    await p.feed.refresh();
    expect(connected(p.heard, Date.now())).toBe(true);
    p.feed.beat("30000");
    expect(p.heard).toBe(new Date(t + 36e5 - 30_000).toISOString());
    p.feed.beat("null");
    expect(p.heard).toBeNull();
  });
  test("a slow world response leaves a more recent beat in place", async () => {
    const t = Date.now();
    setSystemTime(t);
    const p = page(store());
    p.hold = true;
    const loading = p.feed.load();
    await settle();
    setSystemTime(t + 100_000);
    p.feed.beat("0");
    await p.held[0]?.();
    await loading;
    expect(connected(p.heard, Date.now())).toBe(true);
  });
  test("a persisted poll from before a server clock rollback cannot keep it online", async () => {
    const t = Date.now();
    setSystemTime(t);
    const s = store();
    await poll(serve(s));
    setSystemTime(t - 36e5);
    const p = page(s);
    const stream = await listen(p.app, p);
    try {
      expect(p.heard).toBeNull();
      const before = stream.news.length;
      await poll(p.app);
      await settle();
      expect(stream.news).toHaveLength(before + 1);
      expect(connected(p.heard, Date.now())).toBe(true);
    } finally {
      await stream.stop();
    }
  });

  test("a poll that brings news doesn't end itself or another one", async () => {
    const app = serve(store(), { pollMs: 60 });
    const stream = await listen(app);
    const start = performance.now();
    // Two versions at once, as during an update of Naydra. Each one's poll is news.
    const loop = async (v: number) => {
      let n = 0;
      for (; performance.now() - start < 300; n++) await poll(app, v);
      return n;
    };
    const [a, b] = await Promise.all([loop(2), loop(3)]);
    await settle();
    expect(Math.max(a, b)).toBeLessThanOrEqual(6);
    expect(stream.news.length).toBeLessThanOrEqual(1 + a + b);
    await stream.stop();
  });
  test("a waiting poll still ends at once when there is something to do", async () => {
    const s = store();
    const app = serve(s, { pollMs: 5000 });
    const waiting = poll(app);
    await settle();
    s.first.addRun({ kind: "custom", on: null, title: "x", brief: "x" });
    expect(((await waiting) as { jobs: unknown[] }).jobs).toHaveLength(1);
  });
  test("overlapping polls only receive jobs their version supports", async () => {
    const s = store(issue("web#1"));
    const app = serve(s, { pollMs: 200 });
    const older = poll(app, 2);
    await settle();
    const current = poll(app, 3);
    await settle();
    const run = s.first.addRun({ kind: "work", on: "web#1", title: "x", brief: "x" });
    s.first.updateRun(run.id, { state: "working" });
    s.first.assign(run);
    expect(await older).toMatchObject({ jobs: [] });
    expect(await current).toMatchObject({ jobs: [{ type: "assign" }] });
  });
  test("polls remove abort listeners on timeout and on work, and skip waiting when already aborted", async () => {
    const s = store();
    const app = serve(s, { pollMs: 35 });
    const req = () => new Request("http://x/api/dispatch/poll?v=3");
    const idle = req();
    const idleRemove = spyOn(idle.signal, "removeEventListener");
    await app(idle);
    expect(idleRemove).toHaveBeenCalledWith("abort", expect.any(Function));
    const ready = req();
    const readyRemove = spyOn(ready.signal, "removeEventListener");
    const waiting = app(ready);
    await settle();
    s.first.addRun({ kind: "custom", on: null, title: "x", brief: "x" });
    await waiting;
    expect(readyRemove).toHaveBeenCalledWith("abort", expect.any(Function));
    const aborted = new Request(ready.url, { signal: AbortSignal.abort() });
    expect(await (await app(aborted)).json()).toEqual({ org: "Acme", jobs: [], watch: [] });
  });
  test("event stream cancellation detaches the abort handler, and abort closes the stream", async () => {
    const app = serve(store());
    const abort = new AbortController();
    const open = () => new Request("http://x/api/events", { signal: abort.signal });
    const cancelled = open();
    const remove = spyOn(cancelled.signal, "removeEventListener");
    await (await app(cancelled)).body?.cancel();
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    const r = (await app(open())).body?.getReader();
    await r?.read();
    await r?.read();
    abort.abort();
    expect(await r?.read()).toMatchObject({ done: true });
  });
});

describe("the page's recovery", () => {
  class Stream extends EventTarget {
    static CLOSED = 2;
    readyState = 1;
    onopen: (() => void) | null = null;
    close() {
      this.readyState = Stream.CLOSED;
    }
  }
  async function browser(cached: string | null, fail: { read?: boolean; write?: boolean } = {}) {
    const app = serve(store());
    const asked: Request[] = [];
    const streams: Stream[] = [];
    let tick = () => {};
    let online = false;
    let worldDown = false;
    let hang = false;
    const page = new EventTarget();
    const globals = {
      localStorage: {
        getItem: (key: string) => {
          if (fail.read) throw new DOMException("Storage is disabled", "SecurityError");
          return key === "lines-world-4" ? cached : null;
        },
        setItem: (key: string, value: string) => {
          if (fail.write) throw new DOMException("Storage is full", "QuotaExceededError");
          if (key === "lines-world-4") cached = value;
        },
        removeItem: (key: string) => {
          if (fail.read) throw new DOMException("Storage is disabled", "SecurityError");
          if (key === "lines-world-4") cached = null;
        },
      },
      location: { hash: "" },
      document: Object.assign(new EventTarget(), { hidden: true }),
      matchMedia: () => ({ matches: true }),
      addEventListener: page.addEventListener.bind(page),
      removeEventListener: page.removeEventListener.bind(page),
      EventSource: class extends Stream {
        constructor() {
          super();
          streams.push(this);
        }
      },
      setInterval: (f: () => void) => {
        tick = f;
      },
      clearInterval: () => {},
      fetch: async (url: string, init?: RequestInit) => {
        const req = new Request(`http://x${url}`, init);
        asked.push(req);
        if (!online) throw new TypeError("Network unavailable");
        if (hang && url === "/api/world") {
          hang = false;
          return new Promise<Response>((_, reject) => {
            req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
          });
        }
        return worldDown && url === "/api/world" ? new Response(null, { status: 503 }) : unzip(await app(req));
      },
    };
    const previous = Object.entries(globals).map(([key, value]) => {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, value, writable: true });
      return { key, descriptor };
    });
    const state = await import("../src/web/state");
    state.set({ model: null, link: "stale", heard: null });
    let stop: unknown;
    return {
      asked,
      get: state.get,
      send: state.send,
      copy: () => cached,
      start: () => {
        stop = state.start();
      },
      open: () => streams.at(-1)?.onopen?.(),
      online: () => {
        online = true;
        page.dispatchEvent(new Event("online"));
      },
      worldDown: (down: boolean) => {
        worldDown = down;
      },
      hang: () => {
        hang = true;
      },
      show: () => {
        globals.document.hidden = false;
        globals.document.dispatchEvent(new Event("visibilitychange"));
      },
      tick: () => tick(),
      stop: () => {
        if (typeof stop === "function") stop();
        for (const { key, descriptor } of previous)
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else Reflect.deleteProperty(globalThis, key);
      },
    };
  }

  test("a working stream cannot hide a failed world load", async () => {
    const b = await browser(null);
    try {
      b.start();
      await settle();
      b.open();
      await settle();
      expect(b.get().link).toBe("stale");
      b.online();
      b.tick();
      await settle();
      expect([b.get().link, b.get().model?.w.me]).toEqual(["live", "me"]);
    } finally {
      b.stop();
    }
  });
  test("a hung world request times out and refreshes again while the page is hidden", async () => {
    const b = await browser(null);
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const shortened = spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(1));
    try {
      b.online();
      b.hang();
      b.start();
      await settle();
      expect(shortened).toHaveBeenCalledWith(30_000);
      expect(b.asked[0]?.signal.aborted).toBe(true);
      b.tick();
      await settle();
      expect([b.get().link, b.get().model?.w.me]).toEqual(["live", "me"]);
      expect(b.asked.every((r) => !r.headers.has("x-lines-visit"))).toBe(true);
    } finally {
      shortened.mockRestore();
      b.stop();
    }
  });
  test("storage denial does not stop startup or applying a fresh world", async () => {
    const b = await browser(null, { read: true, write: true });
    try {
      b.online();
      b.start();
      await settle();
      expect([b.get().link, b.get().model?.w.me]).toEqual(["live", "me"]);
    } finally {
      b.stop();
    }
  });
  test("a failed save clears the old offline copy and keeps the accepted tag", async () => {
    const b = await browser(JSON.stringify(store().first.world()), { write: true });
    try {
      b.online();
      b.start();
      await settle();
      expect([b.get().link, b.copy()]).toEqual(["live", null]);
      b.show();
      await settle();
      expect(b.asked.at(-1)?.headers.get("if-none-match")).toMatch(/^".+"$/);
    } finally {
      b.stop();
    }
  });
  test("an acknowledged mutation survives a failed refresh and is picked up on reconnect", async () => {
    const b = await browser(null);
    try {
      b.online();
      b.start();
      await settle();
      b.worldDown(true);
      expect(await b.send("mine", { key: "web#1", text: "saved" }, "PUT")).toBe(true);
      expect([b.get().link, b.get().model?.w.mine["web#1"]]).toEqual(["stale", undefined]);
      b.worldDown(false);
      b.online();
      await settle();
      expect([b.get().link, b.get().model?.w.mine["web#1"]]).toEqual(["live", "saved"]);
    } finally {
      b.stop();
    }
  });
  test("a previous saved world stays readable offline, even when its server clock was ahead", async () => {
    const w = store().first.world();
    w.dispatcher = { old: false, at: new Date(Date.now() + 36e5).toISOString() };
    const b = await browser(JSON.stringify(w));
    try {
      b.start();
      await settle();
      expect([b.get().model?.w.me, b.get().link, connected(b.get().heard, Date.now())]).toEqual(["me", "stale", false]);
    } finally {
      b.stop();
    }
  });
  for (const cached of ["{", JSON.stringify({ ...store().first.world(), dispatcher: null })])
    test(`an invalid offline copy is discarded before applying it (${cached.length} bytes)`, async () => {
      const b = await browser(cached);
      try {
        b.start();
        await settle();
        expect([b.get().model, b.get().link, b.copy()]).toEqual([null, "stale", null]);
      } finally {
        b.stop();
      }
    });
});
