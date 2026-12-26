/** How an open page and the server stay in step. The page's side is the real feed, the server's side is the real app. */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createApp } from "../src/server/app";
import type { Store } from "../src/server/store";
import { connected } from "../src/shared/logic";
import type { World } from "../src/shared/types";
import { createFeed } from "../src/web/feed";
import { store } from "./helpers";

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
    auth: async (r) => (r.url.includes("/dispatch/") ? "agent" : "user"),
    poke: () => {},
    dist: "/nonexistent",
    webhookSecret: "",
    pollMs: 1,
    ...o,
  });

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

describe("an older answer never replaces a newer one", () => {
  test("the answer to a mutation overtakes a refresh that started before it", async () => {
    const s = store();
    const p = page(s);
    p.hold = true;
    s.note("a", "one");
    const before = p.feed.refresh();
    await settle();
    s.note("a", "two");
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
    s.note("a", "two");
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
    s.note("a", "one");
    void p.feed.refresh();
    await settle();
    s.note("a", "two");
    p.feed.signal(await event(p.app));
    s.note("a", "three");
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
});

describe("the tag, what is shown and the offline copy", () => {
  test("stay as they were when an answer breaks off", async () => {
    const s = store();
    const p = page(s);
    s.note("a", "one");
    await p.feed.refresh();
    s.note("a", "two");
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
    s.note("a", "before");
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
    s.note("news", time);
    p.feed.signal(await event(p.app));
    await settle();
    expect(p.now()).toEqual([time]);
  };
  const open = async () => {
    const s = store();
    const p = page(s);
    at("08:00");
    s.seen();
    at("10:00");
    await p.feed.refresh();
    p.visible = false;
    return { s, p };
  };
  for (const times of [["11:00"], ["10:40", "11:20", "12:00"]])
    test(`updates in the background at ${times.join(", ")} don't count as one`, async () => {
      const { s, p } = await open();
      for (const t of times) await news(s, p, t);
      at("12:10");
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
    s.note("news", "x");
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
    const app = serve(store());
    const none = await tagged(app);
    expect(none.w?.dispatcher.at).toBeNull();
    await poll(app, 1);
    const first = await tagged(app, none.tag);
    expect(first.w?.dispatcher).toMatchObject({ at: new Date(t).toISOString(), old: true, behind: true });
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
    s.addRun({ kind: "custom", on: null, title: "x", brief: "x" });
    expect(((await waiting) as { jobs: unknown[] }).jobs).toHaveLength(1);
  });
});
