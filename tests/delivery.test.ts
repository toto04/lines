/** What happens to a delivery when something breaks between Lines, the dispatcher, T3 Code and GitHub. */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { Dispatcher, type Lines } from "../src/dispatcher/dispatch";
import { GitHub, type Owner } from "../src/dispatcher/github";
import { Refused } from "../src/dispatcher/outcome";
import { T3, type Threads } from "../src/dispatcher/t3";
import { createApp, type Job } from "../src/server/app";
import { followTick } from "../src/server/follow";
import type { Run } from "../src/shared/types";
import { dispatcher, pull, signedIn, store } from "./helpers";

const now = () => new Date().toISOString();

/** The real server and dispatcher, with a GitHub and a T3 Code that can fail before or after they do something. */
class Rig {
  s = store(pull("web#1", { author: "me" }), pull("web#2", { author: "me" }));
  version = 5;
  asked: { what: string; at: string }[] = [];
  comments: { what: string; at: string }[] = [];
  heard: string[] = [];
  /** What the thread is doing, and if it shows the messages: not the ones in its queue, or that answered its own question. */
  thread = { running: false, waiting: false, shows: true };
  /** Throws before or after the thing itself happens. */
  before: Record<string, Error | undefined> = {};
  after: Record<string, Error | undefined> = {};
  /** The next requests to these routes: Lines does what they say, and the answer gets lost. */
  lost: string[] = [];
  /** The same, but they never reach Lines. */
  missed: string[] = [];
  d: Dispatcher;
  lines: Lines;
  time = Date.now();
  private app = createApp({
    store: this.s,
    auth: signedIn(this.s, (r) => (r.url.includes("dispatch") ? "agent" : "user")),
    poke: () => {},
    look: async () => {},
    dist: "/no",
    webhookSecret: "",
    pollMs: 0,
  });
  constructor() {
    setSystemTime(this.time);
    this.s.setTeam(["me", "anna", "bruno"]);
    dispatcher(this.s, "5");
    this.lines = {
      poll: () => this.call("GET", `poll?v=${this.version}`) as never,
      update: async (u) => void (await this.call("POST", "update", u)),
      sent: async (id, busy, error) => void (await this.call("POST", "sent", { id, busy, error })),
      attempt: async (id, asks, previous, observed) =>
        ((await this.call("POST", "attempt", { id, asks, previous, ...observed })) as { go: boolean }).go,
      unclear: async (id, how) => void (await this.call("POST", "sent", { id, unclear: how })),
    };
    this.d = this.restart();
  }
  async call(method: string, path: string, body?: unknown) {
    const name = path.split("?")[0] as string;
    if (this.missed[0] === name) {
      this.missed.shift();
      throw new Error("Lines answered 502");
    }
    const res = await this.app(new Request(`http://x/api/dispatch/${path}`, { method, body: body ? JSON.stringify(body) : undefined }));
    if (this.lost[0] === name) {
      this.lost.shift();
      throw new Error("Lines answered 502");
    }
    if (!res.ok) throw new Error(`Lines answered ${res.status}`);
    return res.json();
  }
  async order(kind: string, on: string | null, o = {}) {
    const res = await this.app(
      new Request("http://x/api/runs", { method: "POST", headers: { "x-lines": "1" }, body: JSON.stringify({ kind, on, ...o }) }),
    );
    expect(res.status).toBe(201);
    return ((await res.json()) as Run).id;
  }
  private async act(name: string, f: () => void) {
    if (this.before[name]) throw this.before[name];
    f();
    if (this.after[name]) throw this.after[name];
  }
  /** The dispatcher starts again and has forgotten everything. */
  restart() {
    const t3 = {
      launch: async () => "th",
      find: async () => null,
      say: (_: string, text: string) => this.act("say", () => void this.heard.push(text)),
      status: async () => ({
        waiting: this.thread.waiting,
        running: this.thread.running || this.thread.waiting,
        link: null,
        failed: false,
        last: "Bye.",
      }),
      heard: async (_: string, mark: string) => {
        await this.act("look", () => {});
        if (this.thread.shows && this.heard.some((h) => h.includes(mark))) return "yes";
        return this.thread.running || this.thread.waiting ? "later" : "no";
      },
      settle: async () => true,
    } as unknown as Threads;
    this.d = new Dispatcher(
      this.lines,
      t3,
      (repo, n, body) => this.act("comment", () => void this.comments.push({ what: `${repo}#${n} ${body}`, at: now() })),
      async () => "main",
      (repo, n, login) => this.act("ask", () => void this.asked.push({ what: `${repo}#${n} ${login}`, at: now() })),
      undefined,
      undefined,
      {
        priorComments: async (repo, n, body, since) =>
          this.comments.flatMap((c, i) =>
            c.what === `${repo}#${n} ${body}` && Date.parse(c.at) >= Date.parse(since) - 30_000 ? [String(i)] : [],
          ),
        commented: async (repo, n, body, since, prior = []) => {
          await this.act("look", () => {});
          return this.comments.some((c, i) => c.what === `${repo}#${n} ${body}` && c.at >= since && !prior.includes(String(i)));
        },
        asked: async (repo, n, login, since) => {
          await this.act("look", () => {});
          return this.asked.some((c) => c.what === `${repo}#${n} ${login}` && c.at >= since);
        },
      },
    );
    return this.d;
  }
  /** One turn of the dispatcher's loop, some seconds after the last one. */
  async turn(seconds = 40) {
    this.time += seconds * 1000;
    setSystemTime(this.time);
    try {
      const { jobs } = await this.lines.poll();
      await this.d.batch(jobs);
    } catch {
      // The loop waits and asks again.
    }
  }
  run = (id: string) => this.s.first.getRun(id);
  /** An agent that has started, and an answer on its way to it. */
  async answer() {
    const id = await this.order("custom", null, { brief: "Do a small task" });
    await this.turn();
    const q = this.s.first.ask(this.run(id), "Which colour?", []);
    this.s.first.answer(q.id, "Blue");
    return id;
  }
}
afterEach(() => void setSystemTime());

/** The two commands other people see on GitHub, with everything the tests need to know about them. */
const COMMANDS = [
  { type: "ask-review", say: "anna", route: "ask", done: "update", out: (x: Rig) => x.asked, end: { state: "reported", error: null } },
  { type: "rabbit-trigger", route: "comment", done: "sent", out: (x: Rig) => x.comments, end: { state: "working", error: null } },
] as const;
const order = (x: Rig, c: (typeof COMMANDS)[number], on = "web#1") => x.order(c.type, on, "say" in c ? { brief: c.say } : {});

describe("a command for GitHub", () => {
  test("behind a job that fails still goes out in the same turn", async () => {
    const x = new Rig();
    await x.answer();
    const ask = await x.order("ask-review", "web#1", { brief: "anna" });
    const rabbit = await x.order("rabbit-trigger", "web#2");
    x.before.say = new Refused("No running T3 Code server uses this folder.");
    await x.turn();
    expect(x.asked).toMatchObject([{ what: "web#1 anna" }]);
    expect(x.comments).toMatchObject([{ what: "web#2 @coderabbitai review" }]);
    expect(x.run(ask).state).toBe("reported");
    expect(x.run(rabbit)).toMatchObject({ state: "working", posted: expect.any(String) });
    x.before = {};
    for (let i = 0; i < 4; i++) await x.turn();
    expect([x.heard.length, x.asked.length, x.comments.length]).toEqual([1, 1, 1]);
  });
  test("that Naydra got but never began stays in the queue", async () => {
    const x = new Rig();
    const ids = [await order(x, COMMANDS[0]), await order(x, COMMANDS[1], "web#2")];
    await x.lines.poll();
    // It stops right there. Much later, another one takes over.
    x.restart();
    for (const id of ids) expect(x.run(id)).toMatchObject({ state: "queued" });
    await x.turn(3600);
    expect([x.asked.length, x.comments.length]).toEqual([1, 1]);
  });
  test("two polls can't authorize the same delivery twice", async () => {
    const x = new Rig();
    await x.answer();
    await order(x, COMMANDS[0]);
    await order(x, COMMANDS[1], "web#2");
    const first = await x.lines.poll();
    const second = await x.lines.poll();
    const { sent, update } = x.lines;
    x.lines.sent = x.lines.update = async () => {
      throw new Error("Lines answered 502");
    };
    await expect(x.d.batch(first.jobs)).rejects.toThrow("502");
    Object.assign(x.lines, { sent, update });
    await x.restart().batch(second.jobs);
    expect([x.heard.length, x.asked.length, x.comments.length]).toEqual([1, 1, 1]);
  });
  test("an identical CodeRabbit comment already on the pull request can't confirm a new attempt", async () => {
    const x = new Rig();
    const id = await order(x, COMMANDS[1]);
    x.comments.push({ what: "web#1 @coderabbitai review", at: now() });
    x.before.comment = new Error("HTTP 502: Bad Gateway");
    await x.turn(0);
    x.before = {};
    x.restart();
    await x.turn(70);
    expect(x.comments).toHaveLength(2);
    expect(x.run(id).posted).toBeString();
  });
  describe.each(COMMANDS)("$type", (c) => {
    test("is only acknowledged again when that is what failed", async () => {
      const x = new Rig();
      const id = await order(x, c);
      x.missed = [c.done];
      await x.turn();
      expect(x.run(id)).toMatchObject({ state: "working", error: null });
      await x.turn(5);
      expect(x.run(id)).toMatchObject(c.end);
      for (let i = 0; i < 4; i++) await x.turn();
      expect(c.out(x)).toHaveLength(1);
    });
    test("is looked up on GitHub when Naydra restarts before the acknowledgement", async () => {
      const x = new Rig();
      const id = await order(x, c);
      x.missed = [c.done];
      await x.turn();
      x.restart();
      await x.turn(5);
      expect(x.run(id)).toMatchObject(c.end);
      expect(c.out(x)).toHaveLength(1);
    });
    test("is looked up when GitHub's answer got lost", async () => {
      const x = new Rig();
      const id = await order(x, c);
      x.after[c.route] = new Error("HTTP 502: Bad Gateway");
      await x.turn();
      expect(x.run(id)).toMatchObject({ state: "working", error: null });
      x.after = {};
      await x.turn();
      expect(x.run(id)).toMatchObject(c.end);
      expect(c.out(x)).toHaveLength(1);
    });
    test("goes out again only after GitHub had time to show it, and didn't", async () => {
      const x = new Rig();
      const id = await order(x, c);
      x.before[c.route] = new Error("HTTP 502: Bad Gateway");
      await x.turn();
      x.before = {};
      await x.turn(35);
      expect(c.out(x)).toHaveLength(0);
      expect(x.run(id)).toMatchObject({ state: "working", error: null });
      await x.turn(35);
      expect(c.out(x)).toHaveLength(1);
      expect(x.run(id)).toMatchObject(c.end);
    });
    test("that GitHub refuses has failed, and says so", async () => {
      const x = new Rig();
      const id = await order(x, c);
      x.before[c.route] = new Refused("gh: Validation Failed (HTTP 422)");
      await x.turn();
      expect(x.run(id)).toMatchObject({ state: "failed", error: expect.stringContaining("HTTP 422") });
      expect(x.run(id).unsure).toBeFalsy();
    });
    test("isn't lost when Lines' answer to the attempt is", async () => {
      const x = new Rig();
      const id = await order(x, c);
      x.lost = ["attempt"];
      await x.turn();
      expect(c.out(x)).toHaveLength(0);
      expect(x.run(id).tried).toBeString();
      // The dispatcher knows that it did nothing, so it doesn't have to look.
      x.before.look = new Error("Don't look");
      await x.turn(5);
      expect(c.out(x)).toHaveLength(1);
      expect(x.run(id)).toMatchObject(c.end);
    });
    test("ends as unknown, not as failed, when nobody can find out", async () => {
      const x = new Rig();
      const id = await order(x, c);
      x.after[c.route] = x.after.look = new Error("error connecting to api.github.com");
      for (let i = 0; i < 24; i++) await x.turn(60);
      expect(x.run(id)).toMatchObject({ state: "failed", unsure: true, error: expect.stringContaining("couldn't tell") });
      x.after = {};
      for (let i = 0; i < 5; i++) await x.turn();
      expect(c.out(x)).toHaveLength(1);
    });
    test("isn't repeated once the user has cancelled it", async () => {
      const x = new Rig();
      const id = await order(x, c);
      x.before[c.route] = new Error("HTTP 502: Bad Gateway");
      await x.turn();
      x.s.first.cancelRun(id);
      x.before = {};
      for (let i = 0; i < 4; i++) await x.turn();
      expect(c.out(x)).toHaveLength(0);
    });
    test("isn't repeated when the pull request was closed in the meantime", async () => {
      const x = new Rig();
      const id = await order(x, c);
      x.before[c.route] = new Error("HTTP 502: Bad Gateway");
      await x.turn();
      x.before = {};
      x.s.saveRaw([pull("web#1", { author: "me", state: "MERGED" })]);
      await x.turn(70);
      expect(c.out(x)).toHaveLength(0);
      expect(x.run(id)).toMatchObject({ state: "reported", summary: "The pull request was closed in the meantime." });
    });
    test("isn't tried forever", async () => {
      const x = new Rig();
      const id = await order(x, c);
      let tried = 0;
      x.before[c.route] = new Error("HTTP 502: Bad Gateway");
      const attempt = x.lines.attempt;
      x.lines.attempt = (...a) => (tried++, attempt(...a));
      for (let i = 0; i < 12; i++) await x.turn(70);
      expect(tried).toBe(5);
      expect(x.run(id)).toMatchObject({ state: "failed", error: expect.stringContaining("5 attempts") });
      expect(x.run(id).unsure).toBeFalsy();
    });
  });
  test("whose outcome was unknown is settled by what GitHub shows, also when Naydra stays away", async () => {
    const x = new Rig();
    const id = await x.order("ask-review", "web#1", { brief: "anna" });
    x.missed = ["update"];
    await x.turn();
    x.time += 6 * 60_000;
    setSystemTime(x.time);
    followTick(x.s.first);
    expect(x.run(id)).toMatchObject({ state: "failed", unsure: true });
    x.s.saveRaw([pull("web#1", { author: "me", requested: ["anna"] })]);
    followTick(x.s.first);
    expect(x.run(id)).toMatchObject({ state: "reported", error: null, unsure: false });
  });
  test.each(COMMANDS)("$type can still be confirmed after Naydra was away past the timeout", async (c) => {
    const x = new Rig();
    const id = await order(x, c);
    x.missed = [c.done];
    await x.turn();
    x.version = 4;
    await x.turn(21 * 60);
    expect(x.run(id)).toMatchObject({ state: "failed", unsure: true });
    x.version = 5;
    x.restart();
    await x.turn();
    expect(c.out(x)).toHaveLength(1);
    expect(x.run(id).unsure).toBe(false);
    if (c.type === "ask-review") expect(x.run(id)).toMatchObject(c.end);
    else expect(x.run(id)).toMatchObject({ state: "failed", posted: expect.any(String), error: expect.stringContaining("didn't answer") });
  });
});

describe("a message for a thread", () => {
  /** An agent whose pull request has failing checks, so Lines wakes it. */
  async function woken(x: Rig) {
    const id = await x.order("look-after", "web#1");
    x.s.first.updateRun(id, { thread: "th" });
    x.s.saveRaw([pull("web#1", { author: "me", checks: "FAILURE" })]);
    followTick(x.s.first);
    expect(x.s.first.outbox()).toMatchObject([{ type: "wake", run: id }]);
    return id;
  }
  const KINDS = [
    { type: "say", make: (x: Rig) => x.answer() },
    { type: "wake", make: woken },
  ];
  describe.each(KINDS)("$type", ({ make }) => {
    test.each([3, 4])("an acknowledgement lost on version 5 is recovered after a downgrade to version %i", async (version) => {
      const x = new Rig();
      await make(x);
      x.missed = ["sent"];
      await x.turn();
      x.version = version;
      expect((await x.lines.poll()).jobs).toEqual([]);
      x.version = 5;
      x.restart();
      await x.turn();
      expect([x.heard.length, x.s.first.outbox().length]).toEqual([1, 0]);
    });
    test("is only acknowledged again when that is what failed", async () => {
      const x = new Rig();
      const id = await make(x);
      x.missed = ["sent"];
      await x.turn();
      expect([x.heard.length, x.s.first.outbox().length]).toEqual([1, 1]);
      // The agent is quick, and its turn is over already.
      await x.turn(5);
      expect([x.heard.length, x.s.first.outbox().length]).toEqual([1, 0]);
      expect(x.run(id).state).toBe("working");
    });
    test("is found in the thread when Naydra restarts before the acknowledgement", async () => {
      const x = new Rig();
      await make(x);
      x.missed = ["sent"];
      await x.turn();
      x.restart();
      await x.turn(5);
      expect([x.heard.length, x.s.first.outbox().length]).toEqual([1, 0]);
    });
    test("that may still be in T3 Code's queue waits until the thread is free", async () => {
      const x = new Rig();
      await make(x);
      x.missed = ["sent"];
      await x.turn();
      x.restart();
      x.thread = { running: true, waiting: false, shows: false };
      for (let i = 0; i < 20; i++) await x.turn(120);
      expect([x.heard.length, x.s.first.outbox().length]).toEqual([1, 1]);
      x.thread = { running: false, waiting: false, shows: true };
      await x.turn();
      expect([x.heard.length, x.s.first.outbox().length]).toEqual([1, 0]);
    });
    test("is found when T3 Code's answer got lost", async () => {
      const x = new Rig();
      await make(x);
      x.after.say = new Error("Could not reach the T3 Code server at http://127.0.0.1:3773.");
      await x.turn();
      x.after = {};
      for (let i = 0; i < 3; i++) await x.turn();
      expect([x.heard.length, x.s.first.outbox().length]).toEqual([1, 0]);
    });
    test("goes out again once it's certain that it didn't arrive", async () => {
      const x = new Rig();
      const id = await make(x);
      x.before.say = new Error("t3 stopped with null");
      await x.turn();
      x.before = {};
      await x.turn(35);
      expect([x.heard.length, x.s.first.outbox().length]).toEqual([0, 1]);
      // Until then the agent isn't taken for one that ended without a report.
      for (let i = 0; i < 3; i++) await x.d.watch([{ run: id, thread: "th", waiting: false, link: true }]);
      expect(x.run(id).state).toBe("working");
      await x.turn(35);
      expect([x.heard.length, x.s.first.outbox().length]).toEqual([1, 0]);
    });
    test("that T3 Code certainly doesn't take is tried again at once, then the run has failed", async () => {
      const x = new Rig();
      const id = await make(x);
      x.before.say = new Refused("The thread was not found.");
      for (let i = 0; i < 4; i++) await x.turn(1);
      expect(x.run(id).state).toBe("working");
      await x.turn(1);
      expect(x.run(id)).toMatchObject({ state: "failed", error: expect.stringContaining("was not found") });
      expect([x.heard.length, x.s.first.outbox().length]).toEqual([0, 0]);
    });
    test("that was sent has never failed, however long Lines can't be told", async () => {
      const x = new Rig();
      const id = await make(x);
      x.missed = Array(9).fill("sent");
      for (let i = 0; i < 9; i++) await x.turn();
      expect(x.run(id)).toMatchObject({ state: "working", error: null });
      await x.turn();
      expect([x.heard.length, x.s.first.outbox().length]).toEqual([1, 0]);
    });
    test("from a dispatcher before attempts is looked up by its successor", async () => {
      const x = new Rig();
      await make(x);
      x.version = 3;
      const [job] = (await x.lines.poll()).jobs;
      x.heard.push(job?.text as string);
      x.version = 5;
      await x.turn();
      expect([x.heard.length, x.s.first.outbox().length]).toEqual([1, 0]);
    });
  });
  test("a message being checked holds the next answer to that thread but leaves other threads free", async () => {
    const x = new Rig();
    const id = await x.answer();
    const second = x.s.first.ask(x.run(id), "Which shape?", []);
    x.s.first.answer(second.id, "Round");
    const other = x.s.first.addRun({
      kind: "custom",
      on: null,
      title: "Other",
      brief: "Do another task",
      thread: "other",
      state: "working",
    });
    const there = x.s.first.ask(other, "Which size?", []);
    x.s.first.answer(there.id, "Small");
    x.before.say = new Error("Could not reach the T3 Code server");
    const { jobs } = await x.lines.poll();
    expect(jobs.map((j) => j.run)).toEqual([id, other.id]);
    await x.d.run(jobs[0] as Job);
    x.before = {};
    x.restart();
    const next = await x.lines.poll();
    expect(next.jobs.map((j) => j.run)).toEqual([other.id]);
    expect(next.watch).toContainEqual(expect.objectContaining({ run: id, delivering: true }));
    for (let i = 0; i < 3; i++) await x.d.watch(next.watch.filter((r) => r.run === id));
    expect(x.run(id).state).toBe("working");
    await x.d.batch(next.jobs);
    for (let i = 0; i < 4; i++) await x.turn();
    expect(x.heard.map((h) => /Answer: (\w+)/.exec(h)?.[1])).toEqual(["Small", "Blue", "Round"]);
  });
  test("a downgraded dispatcher can move on after six hours without replaying a message", async () => {
    const x = new Rig();
    const id = await x.answer();
    x.missed = ["sent"];
    await x.turn();
    x.version = 4;
    await x.turn(6 * 3600 + 1);
    expect(x.heard).toHaveLength(1);
    expect(x.s.first.outbox()).toEqual([]);
    expect(x.s.first.world().notes).toMatchObject([{ run: id, kind: "warning" }]);
  });
  test("an old dispatcher might have answered a hidden T3 Code question before upgrading", async () => {
    const x = new Rig();
    const id = await x.answer();
    x.version = 3;
    const [job] = (await x.lines.poll()).jobs;
    x.heard.push(job?.text as string);
    x.thread.shows = false;
    x.version = 5;
    await x.turn(70);
    expect(x.heard).toHaveLength(1);
    expect(x.s.first.outbox()).toEqual([]);
    expect(x.s.first.world().notes).toMatchObject([{ run: id, kind: "warning" }]);
  });
  test("that answered a question of T3 Code can't be found after a restart: it isn't repeated, and the user is told", async () => {
    const x = new Rig();
    const id = await x.answer();
    x.thread = { running: false, waiting: true, shows: false };
    x.missed = ["sent"];
    await x.turn();
    x.restart();
    x.thread.waiting = false;
    for (let i = 0; i < 4; i++) await x.turn();
    expect([x.heard.length, x.s.first.outbox().length]).toEqual([1, 0]);
    expect(x.s.first.world().notes).toMatchObject([{ run: id, kind: "warning", text: expect.stringContaining("your answer") }]);
    expect(x.run(id).state).toBe("working");
  });
  test("an answer may have satisfied a T3 Code question that appeared after the status check", async () => {
    const x = new Rig();
    const id = await x.answer();
    x.thread = { running: true, waiting: false, shows: false };
    x.missed = ["sent"];
    await x.turn();
    x.restart();
    x.thread.running = false;
    for (let i = 0; i < 4; i++) await x.turn();
    expect([x.heard.length, x.s.first.outbox().length]).toEqual([1, 0]);
    expect(x.s.first.world().notes).toMatchObject([{ run: id, kind: "warning", text: expect.stringContaining("your answer") }]);
  });
  test("a thread deleted after a possible delivery leaves the message outcome unknown", async () => {
    const x = new Rig();
    const id = await x.answer();
    x.missed = ["sent"];
    await x.turn();
    x.restart();
    x.before.look = new Error("Thread th is no longer available");
    for (let i = 0; i < 6; i++) await x.turn();
    expect(x.heard).toHaveLength(1);
    expect(x.s.first.outbox()).toEqual([]);
    expect(x.s.first.world().notes).toMatchObject([{ run: id, kind: "warning", text: expect.stringContaining("couldn't tell") }]);
  });
  test("a confirmed refusal is recorded even if the acknowledgement's reply is lost", async () => {
    const x = new Rig();
    const id = await x.answer();
    x.before.say = new Refused("The thread was not found.");
    for (let i = 0; i < 4; i++) await x.turn();
    x.lost = ["sent"];
    await x.turn();
    x.restart();
    await x.turn();
    expect(x.s.first.outbox()).toEqual([]);
    expect(x.run(id)).toMatchObject({ state: "failed", error: expect.stringContaining("was not found") });
  });
  test("isn't sent any more when the user cancels while nobody knows", async () => {
    const x = new Rig();
    const id = await x.answer();
    x.before.say = new Error("t3 stopped with null");
    await x.turn();
    x.s.first.cancelRun(id);
    x.before = {};
    for (let i = 0; i < 4; i++) await x.turn();
    expect(x.heard).toEqual([]);
    expect(x.s.first.outbox()).toEqual([]);
  });
  test("holds back only what comes after it for the same agent", async () => {
    const x = new Rig();
    const did: string[] = [];
    x.d.run = async (j) => {
      if (j.id === "1") throw new Error("No");
      did.push(j.id);
    };
    const job = (id: string, run: string, thread?: string): Job => ({ type: "say", id, run, thread });
    await expect(x.d.batch([job("1", "a", "t"), job("2", "a"), job("3", "b", "t"), job("4", "c", "u")])).rejects.toThrow("No");
    expect(did).toEqual(["4"]);
  });
});

test("a wake passes on the first commit of its round only if it's from right before that message", async () => {
  const wake = { type: "wake", id: "o1", run: "r", thread: "th", text: "News", repo: "web", number: 1, reviewRound: true } as const;
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  /** The first attempt fails without a word, and the message shows up in the thread by the time of the second or third look. */
  async function confirmed(shows: (sends: number) => boolean) {
    setSystemTime(Date.now());
    const bases: unknown[] = [];
    let sends = 0;
    const lines = { attempt: async () => true, unclear: async () => {}, sent: async (...x: unknown[]) => void bases.push(x[3]) };
    const t3 = {
      status: async () => ({ running: false, waiting: false }),
      say: async () => {
        sends++;
        throw new Error("t3 stopped with null");
      },
      heard: async () => (shows(sends) ? "yes" : "no"),
    };
    const d = new Dispatcher(lines as never, t3 as never, undefined as never, undefined, undefined, undefined, async () => ({
      head: sends ? b : a,
      open: true,
      draft: false,
      updated: "",
    }));
    await d.run(wake);
    for (let i = 0; i < 3 && !bases.length; i++) {
      setSystemTime(Date.now() + 61_000);
      await d.run({ ...wake, tried: now(), tries: sends });
    }
    return { sends, bases };
  }
  expect(await confirmed((n) => n === 1)).toEqual({ sends: 1, bases: [a] });
  // The first one may have arrived after all, so nobody can say which commit this round started from.
  expect(await confirmed((n) => n === 2)).toEqual({ sends: 2, bases: [undefined] });
});

describe("the T3 Code commands", () => {
  const t3 = (o: { status?: string; run?: string; messages?: { role: string; text: string }[]; error?: string }) =>
    new T3({
      org: "Acme",
      exec: async () => {
        if (o.error) throw new Error(o.error);
        const thread = { status: o.status ?? "completed", activeRunId: null, latestRunId: o.run, pendingRequestCount: 0 };
        return JSON.stringify({ thread, messages: o.messages ?? [] });
      },
    });
  test("know when a message certainly wasn't sent", async () => {
    const error = (text: string) =>
      t3({ error: text })
        .say("th", "Hi")
        .catch((e) => e);
    for (const text of ["No running T3 Code server uses /x.", "Thread th is no longer available.", "spawn t3 ENOENT"])
      expect(await error(text)).toBeInstanceOf(Refused);
    for (const text of ["Could not reach the T3 Code server at http://x.", "t3 stopped with null", "The server sent an unexpected result."])
      expect(await error(text)).not.toBeInstanceOf(Refused);
  });
  test("find a message, but only trust its absence in a thread that is free", async () => {
    const mine = { role: "user", text: "Answer: Blue\n\nMessage id: o1" };
    expect(await t3({ messages: [mine], status: "running" }).heard("th", "o1")).toBe("yes");
    expect(await t3({ messages: [{ ...mine, role: "assistant" }] }).heard("th", "o1")).toBe("no");
    expect(await t3({ messages: [{ role: "user", text: "Did you get o1?\n\nMessage id: o123" }] }).heard("th", "o1")).toBe("no");
    expect(await t3({ status: "running" }).heard("th", "o1")).toBe("later");
    // Longer than what was read.
    expect(await t3({ messages: Array(500).fill({ role: "assistant", text: "Hm." }) }).heard("th", "o1")).toBe("never");
  });
  test("a newer run can have had a hidden question, even when the thread is free again", async () => {
    expect(await t3({ run: "second" }).heard("th", "o1", "first")).toBe("never");
  });
});

describe("a dispatcher from before attempts", () => {
  /** What versions 1 to 4 do with a batch: one after the other, and nothing after the first error. */
  async function old(x: Rig, work: (j: Job) => Promise<void>) {
    try {
      for (const j of (await x.lines.poll()).jobs) await work(j);
    } catch {}
  }
  test("gets commands before everything else, one at a time, and each of them once", async () => {
    const x = new Rig();
    await x.answer();
    x.version = 3;
    for (const brief of ["anna", "bruno"]) await x.order("ask-review", "web#1", { brief });
    await x.order("rabbit-trigger", "web#2");
    const got: string[][] = [];
    for (let i = 0; i < 4; i++) got.push((await x.lines.poll()).jobs.map((j) => j.type));
    expect(got.map((g) => g[0]).sort()).toEqual(["ask-review", "ask-review", "comment", "say"]);
    expect(got.map((g) => g.length)).toEqual([2, 2, 2, 1]);
  });
  test("that couldn't tell Lines about a success doesn't make it a failure", async () => {
    const x = new Rig();
    x.version = 3;
    const id = await x.order("ask-review", "web#1", { brief: "anna" });
    x.missed = ["update"];
    await old(x, async (j) => {
      try {
        await x.lines.update({ run: j.run, state: "reported", summary: "Asked anna for a review." });
      } catch (e) {
        await x.lines.update({ run: j.run, state: "failed", error: `anna wasn't asked. ${(e as Error).message}` });
      }
    });
    expect(x.run(id)).toMatchObject({ state: "working", error: null });
    x.s.saveRaw([pull("web#1", { author: "me", requested: ["anna"] })]);
    followTick(x.s.first);
    expect(x.run(id)).toMatchObject({ state: "reported", error: null });
  });
  test("still reports what GitHub refused", async () => {
    const x = new Rig();
    x.version = 3;
    const id = await x.order("ask-review", "web#1", { brief: "anna" });
    await old(x, (j) => x.lines.update({ run: j.run, state: "failed", error: "anna wasn't asked. gh: Validation Failed (HTTP 422)" }));
    expect(x.run(id).state).toBe("failed");
  });
  test("leaves what it had for its successor to look up", async () => {
    const x = new Rig();
    x.version = 3;
    const id = await x.order("ask-review", "web#1", { brief: "anna" });
    expect((await x.lines.poll()).jobs).toHaveLength(1);
    x.asked.push({ what: "web#1 anna", at: now() });
    x.version = 5;
    await x.turn();
    expect(x.run(id).state).toBe("reported");
    expect(x.asked).toHaveLength(1);
  });
});

describe("a machine has the last word", () => {
  /** What it does and says when Lines sends it any job at all. `isOwner`: whether `gh` is the user's. */
  const box = (isOwner = async () => {}) => {
    const did: string[] = [];
    const told: unknown[] = [];
    const lines: Lines = {
      poll: async () => ({ jobs: [], watch: [] }),
      update: async (u) => void told.push(u),
      sent: async (id, busy, error) => void told.push({ id, busy: !!busy, error }),
      attempt: async () => true,
      unclear: async (id, how) => void told.push({ id, unclear: how }),
    };
    const t3 = {
      launch: async () => (did.push("launch"), "th"),
      find: async () => null,
      say: async (_: string, text: string) => void did.push(text),
      status: async () => ({ running: false, waiting: false, link: null, failed: false, last: null }),
      heard: async () => "no",
      settle: async () => (did.push("settle"), true),
    } as unknown as Threads;
    const github = (what: string) => async () => void did.push(what);
    const d = new Dispatcher(
      lines,
      t3,
      github("comment"),
      async () => (did.push("base"), "main"),
      github("ask"),
      github("assign"),
      undefined,
      undefined,
      isOwner,
    );
    return { d, did, told };
  };
  const job = (o: object) => ({ id: "j1", run: "r1", text: "Go", ...o }) as Job;

  test("and does nothing that it doesn't know, or that names something odd", async () => {
    const error = (e: string) => ({ id: "j1", busy: false, error: expect.stringContaining(e) });
    for (const [j, says] of [
      // A message with another name would have been sent as one.
      [{ type: "shell", thread: "th" }, error('doesn\'t know the job "shell"')],
      [{ type: "constructor", thread: "th" }, error("doesn't know the job")],
      [{ type: "shell" }, { run: "r1", state: "failed", error: expect.stringContaining("doesn't know the job") }],
      [{ type: "say", thread: "--help" }, error("isn't a thread")],
      [
        { type: "comment", repo: "../other", number: 1 },
        { run: "r1", state: "failed", error: expect.stringContaining("name of a repo") },
      ],
      [
        { type: "launch", repo: "web/../../x" },
        { run: "r1", state: "failed", error: expect.stringContaining("name of a repo") },
      ],
      [
        { type: "launch", repo: ".." },
        { run: "r1", state: "failed", error: expect.stringContaining("name of a repo") },
      ],
      [
        { type: "find", repo: "a b" },
        { id: "j1", unclear: "never" },
      ],
      [
        { type: "assign", repo: "web", number: "1/../2" },
        { id: "j1", busy: true, error: expect.stringContaining("isn't an issue") },
      ],
      [
        { type: "settle", thread: "-x" },
        { id: "j1", busy: true, error: expect.stringContaining("isn't a thread") },
      ],
    ] as [object, object][]) {
      const x = box();
      await x.d.batch([job(j)]);
      expect([j, x.did, x.told]).toEqual([j, [], [says]]);
    }
  });
  test("and slows down when Lines sends the same again, but does the rest", async () => {
    const x = box();
    const odd = job({ type: "shell", thread: "th1" });
    await x.d.batch([odd]);
    const say = job({ type: "say", id: "j2", run: "r2", thread: "th2" });
    expect(x.d.batch([odd, say])).rejects.toThrow("doesn't know the job");
    await Promise.resolve();
    expect(x.told).toHaveLength(2);
    expect(x.did).toEqual(["Go"]);
  });
  test("and answers the same each time about what Lines asks again by itself", async () => {
    for (const [j, says] of [
      [{ type: "find", repo: "a b" }, { unclear: "never" }],
      [{ type: "settle", thread: "-x" }, { busy: true }],
      [{ type: "assign", repo: "..", number: 1 }, { busy: true }],
    ] as [object, object][]) {
      const x = box();
      for (let i = 0; i < 3; i++) await x.d.batch([job(j)]);
      expect(x.told).toMatchObject([says, says, says]);
    }
  });
  test("and looks at no thread with an odd name", async () => {
    const x = box();
    const w = { waiting: false, link: true };
    for (let i = 0; i < 2; i++)
      await x.d.watch([
        { ...w, run: "r1", thread: "--help" },
        { ...w, run: "r2", thread: "th" },
      ]);
    expect(x.told).toMatchObject([{ run: "r2", state: "reported" }]);
  });
  test("and doesn't say that a comment is missing while it can't see it", async () => {
    let mine = false;
    const x = box(async () => {
      if (!mine) throw new Refused("gh is signed in as bot on this machine");
    });
    const tried = new Date(Date.now() - 2 * 60_000).toISOString();
    const j = job({ type: "comment", repo: "web", number: 1, text: "@coderabbitai review", tried, tries: 1 });
    await x.d.batch([j]);
    expect([x.did, x.told]).toEqual([[], [{ id: "j1", unclear: "later" }]]);
    mine = true;
    await x.d.batch([j]);
    expect(x.did).toEqual(["comment"]);
  });
  test("and does nothing in the name of another account", async () => {
    const other = async () => {
      throw new Refused("gh is signed in as bot on this machine");
    };
    for (const [j, says] of [
      [
        { type: "launch", repo: "web" },
        { run: "r1", state: "failed", error: expect.stringContaining("signed in as bot") },
      ],
      [{ type: "launch" }, { run: "r1", state: "failed", error: expect.stringContaining("signed in as bot") }],
      [
        { type: "comment", repo: "web", number: 1, text: "@coderabbitai review" },
        { run: "r1", state: "failed", error: expect.stringContaining("signed in as bot") },
      ],
      [
        { type: "ask-review", repo: "web", number: 1, text: "anna" },
        { run: "r1", state: "failed", error: expect.stringContaining("bot") },
      ],
      // The next round can wait.
      [
        { type: "wake", thread: "th" },
        { id: "j1", busy: true, error: expect.stringContaining("signed in as bot") },
      ],
    ] as [object, object][]) {
      const x = box(other);
      await x.d.batch([job(j)]);
      expect([j, x.did, x.told]).toEqual([j, [], [says]]);
    }
    // The user's own words, and a stop, still arrive.
    const x = box(other);
    await x.d.batch([job({ type: "say", thread: "th" })]);
    expect(x.did).toEqual(["Go"]);
  });
  test("but doesn't stop agents because GitHub can't say whose account it is", async () => {
    const down = async () => {
      throw new Error("gh: Bad Gateway (HTTP 502)");
    };
    const x = box(down);
    await x.d.batch([job({ type: "launch" }), job({ type: "wake", id: "j2", run: "r2", thread: "th2" })]);
    expect(x.did).toEqual(["launch", "Go"]);
    // With a repo it needs GitHub anyway, so it's tried again.
    const y = box(down);
    await y.d.batch([job({ type: "launch", repo: "web" })]);
    expect([y.did, y.told]).toEqual([[], [{ id: "j1", unclear: "later" }]]);
  });
});

describe("the GitHub commands", () => {
  const gh = (answer: (cmd: string) => string) => {
    const calls: string[] = [];
    const run = async (cmd: string[]) => {
      calls.push(cmd.join(" "));
      return answer(cmd.join(" "));
    };
    return { calls, gh: new GitHub("Org", run) };
  };
  const fails = (text: string) =>
    gh(() => {
      throw new Error(text);
    }).gh.askReview("web", 1, "anna");
  test("know what certainly didn't happen", async () => {
    for (const text of ["gh: Not Found (HTTP 404)", "spawn gh ENOENT", "GraphQL: Could not resolve to a PullRequest"])
      expect(await fails(text).catch((e) => e)).toBeInstanceOf(Refused);
    for (const text of [
      "gh: Bad Gateway (HTTP 502)",
      "gh stopped with null",
      "HTTP 408: Timeout",
      "GraphQL: Something went wrong while executing",
    ])
      expect(await fails(text).catch((e) => e)).not.toBeInstanceOf(Refused);
  });
  test("find a request in the list, or among the events since then", async () => {
    const since = "2026-01-01T10:00:30.000Z";
    const now = gh((c) => (c.includes("requested_reviewers") ? "bruno\nAnna\n" : ""));
    expect(await now.gh.asked("web", 1, "anna", since)).toBe(true);
    const then = gh((c) => (c.includes("/events") ? "anna\n" : ""));
    expect(await then.gh.asked("web", 1, "anna", since)).toBe(true);
    expect(then.calls[1]).toContain('.created_at >= "2026-01-01T10:00:00Z"');
    expect(await gh(() => "").gh.asked("web", 1, "anna", since)).toBe(false);
  });
  test("read pull request evidence without asking GraphQL for team review requests", async () => {
    const updatedAt = "2026-01-01T10:00:30.000Z";
    const pullRequest = { headRefOid: "a".repeat(40), updatedAt, state: "OPEN", isDraft: false, mergeable: "MERGEABLE" };
    const client = gh((c) => (c.includes("requested_reviewers") ? "Anna\n" : JSON.stringify({ data: { repository: { pullRequest } } })));
    expect(await client.gh.readReviewPull("web", 1, "anna")).toMatchObject({ open: true, requested: true, head: pullRequest.headRefOid });
    expect(client.calls[0]).not.toContain("requestedReviewer");
    expect(client.calls[1]).toContain("requested_reviewers");
  });
  test("tell whether anybody was asked or has reviewed, a team too, but no bot and not the author", async () => {
    const taken = async (requested: string, reviews: [login: string, type?: string][] = []) => {
      const nodes = reviews.map(([login, __typename = "User"]) => ({ author: { login, __typename }, submittedAt: now() }));
      const pullRequest = { headRefOid: "a".repeat(40), updatedAt: now(), state: "OPEN", isDraft: false, author: { login: "me" } };
      const data = { repository: { pullRequest: { ...pullRequest, mergeable: "MERGEABLE", latestReviews: { nodes } } } };
      const client = gh((c) => (c.includes("requested_reviewers") ? requested : JSON.stringify({ data })));
      const { taken, requested: asked } = await client.gh.readReviewPull("web", 1, "anna");
      return [taken, asked];
    };
    expect(await taken("")).toEqual([false, false]);
    expect(await taken("Anna\n")).toEqual([true, true]);
    expect(await taken("bruno\n")).toEqual([true, false]);
    // A team can have anybody's name.
    expect(await taken("@anna\n")).toEqual([true, false]);
    expect(await taken("", [["bruno"]])).toEqual([true, false]);
    expect(await taken("", [["me"], ["coderabbitai", "Bot"]])).toEqual([false, false]);
  });
  test("are only for the account that the machine works for, as it is right now", async () => {
    let signedInAs = "Marco 7";
    let owner: Owner = {};
    const calls: string[] = [];
    const client = new GitHub(
      "Org",
      async (cmd) => (calls.push(cmd.join(" ")), `${signedInAs}\n`),
      () => owner,
    );
    const says = () =>
      client.isOwner().then(
        () => "yes",
        (e) => (e instanceof Refused ? e.message : "?"),
      );
    // An older Lines doesn't say who that is.
    expect([await says(), calls]).toEqual(["yes", []]);
    owner = { login: "marco" };
    expect(await says()).toBe("yes");
    signedInAs = "bot 9";
    expect(await says()).toBe(
      "gh is signed in as bot on this machine, but in Lines you are marco. Run there: gh auth switch (or gh auth login, if it doesn't know marco yet).",
    );
    signedInAs = "marco 7";
    expect(await says()).toBe("yes");
    // A login can change, and somebody else can take it. The number stays.
    owner = { login: "marco", github: 7 };
    signedInAs = "marco-rossi 7";
    expect(await says()).toBe("yes");
    signedInAs = "marco 8";
    expect(await says()).toContain("gh is signed in as marco");
  });
  test("find a comment only if the user's account wrote it", async () => {
    const by = (login: string) =>
      gh((c) => (c.includes("api user") ? "me\n" : `${JSON.stringify(["1", login, "@coderabbitai review"])}\n`)).gh.commented(
        "web",
        1,
        "@coderabbitai review",
        now(),
      );
    expect([await by("me"), await by("mallory")]).toEqual([true, false]);
  });
});
