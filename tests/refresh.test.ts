/** How an open page and the server stay in step. The page's side is the real feed, the server's side is the real app. */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createApp } from "../src/server/app";
import type { Store } from "../src/server/store";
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

const serve = (s: Store) =>
  createApp({
    store: s,
    auth: async (r) => (r.url.includes("/dispatch/") ? "agent" : "user"),
    poke: () => {},
    dist: "/nonexistent",
    webhookSecret: "",
    pollMs: 20,
  });

/** A page. With `hold`, answers of the server wait until the test lets them through, in any order. */
function page(first: Store) {
  const p = {
    app: serve(first),
    visible: true,
    hold: false,
    /** The answers that wait: their number is the order in which the page asked. */
    held: [] as (() => Promise<void>)[],
    asked: [] as Headers[],
    shown: [] as World[],
    saved: null as string | null,
    link: "stale",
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
    const r = (await p.app(new Request("http://x/api/events"))).body?.getReader();
    await r?.read();
    at("12:00");
    await p.app(new Request("http://x/api/seen", { method: "POST", headers: { "x-lines": "1" } }));
    const text = await Promise.race([r?.read().then((x) => new TextDecoder().decode(x.value)), settle().then(() => "nothing")]);
    await r?.cancel();
    expect(text).toStartWith("data: ");
  });
});
