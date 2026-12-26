/** Everything Lines remembers: a copy of GitHub, plus what only lives here (to-dos, runs, questions, notes). */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { isActive, Model } from "../shared/logic";
import type { Follow, Key, Note, Question, Run, RunKind, Task, World } from "../shared/types";
import { derive, reviewers } from "./derive";
import { type Raw, rawKey, tidy } from "./raw";

/** The first dispatcher that can wake agents and ask for reviews says 2. */
export const DISPATCHER = 2;
/** The first one that can assign issues and settle threads says 3. Both wait for it, everything else goes on. */
export const DISPATCHER_TIDY = 3;
const BUSY_WAIT = 5 * 60_000;
const LONGEST_WAIT = 6 * 36e5;
/** An assignment is worth a day of trying: GitHub can be down, or out of points for this hour. */
const TRIES = 8;
const AWAY_AFTER = 45 * 60_000;
export class NotFound extends Error {}
export class Conflict extends Error {}
const now = () => new Date().toISOString();
const id = (p: string) => p + crypto.randomUUID().replaceAll("-", "").slice(0, 10);

interface SyncWrite {
  at: string;
  full?: { shape: string; listed: number; repos: Record<string, string>; team: string[] };
}

/** A message for a T3 Code thread that is already running. */
export interface Outgoing {
  id: string;
  run: string;
  thread: string;
  /**
   * wake: only if the agent isn't doing something else. The user may be talking to it. settle: the same, when its work is
   * over. assign: gives the user the issue on GitHub, and needs no thread.
   */
  type: "say" | "stop" | "wake" | "assign" | "settle";
  text: string;
  /** For `assign` and `settle`, which are tried again later and later. */
  notBefore?: string;
  waits?: number;
  errors?: number;
  /** For a wake: how things were before, in case the agent is busy and it has to be tried again. */
  was?: Follow | null;
}

export class Store {
  readonly db: Database;
  private raws = new Map<Key, Raw>();
  private stamps = new Map<string, string>();
  private people: string[] = [];
  private derived: (ReturnType<typeof derive> & ReturnType<typeof reviewers>) | null = null;
  private listeners = new Set<() => void>();
  version = Date.now();
  sync: World["sync"] = { at: null, error: null, busy: false };

  constructor(
    path: string,
    readonly me: string,
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true, strict: true });
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("CREATE TABLE IF NOT EXISTS gh(key TEXT PRIMARY KEY, json TEXT NOT NULL)");
    // Small documents that always load together: one table each, stored as JSON.
    for (const t of ["tasks", "runs", "questions", "notes", "outbox"])
      this.db.run(`CREATE TABLE IF NOT EXISTS ${t}(id TEXT PRIMARY KEY, created TEXT NOT NULL, json TEXT NOT NULL)`);
    this.db.run("CREATE TABLE IF NOT EXISTS mine(key TEXT PRIMARY KEY, text TEXT NOT NULL)");
    this.db.run("CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    for (const r of this.db.query("SELECT json FROM gh").all() as { json: string }[]) {
      const raw = tidy(JSON.parse(r.json) as Raw);
      this.keepRaw(raw);
    }
    this.people = JSON.parse(this.get("team") ?? "[]");
    this.sync.at = this.get("syncAt");
  }

  get(k: string): string | null {
    return (this.db.query("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | null)?.v ?? null;
  }
  set(k: string, v: string) {
    this.db.query("INSERT INTO kv VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, v);
  }
  private put(table: "tasks" | "runs" | "questions" | "notes" | "outbox", o: { id: string; created?: string }) {
    this.db
      .query(`INSERT INTO ${table} VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json`)
      .run(o.id, o.created ?? now(), JSON.stringify(o));
  }
  private all<T>(table: string, limit = 500): T[] {
    return (this.db.query(`SELECT json FROM ${table} ORDER BY created DESC LIMIT ?`).all(limit) as { json: string }[]).map(
      (r) => JSON.parse(r.json) as T,
    );
  }
  private one<T>(table: string, i: string): T {
    const r = this.db.query(`SELECT json FROM ${table} WHERE id=?`).get(i) as { json: string } | null;
    if (!r) throw new NotFound(`There is no "${i}" in ${table}`);
    return JSON.parse(r.json) as T;
  }

  onChange(f: () => void) {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }
  changed() {
    this.version++;
    for (const f of this.listeners) f();
  }

  /* GitHub's copy */
  private keepRaw(r: Raw) {
    this.raws.set(rawKey(r), r);
    this.indexRaw(r);
  }
  private indexRaw(r: Raw) {
    this.stamps.set(r.id, r.updatedAt);
  }
  /** Saves what changed, and forgets the records in `gone` that aren't in the list. Returns the keys that are different from before. */
  saveRaw(list: Raw[], gone: Key[] = [], sync?: SyncWrite): Key[] {
    // Memory changes only after SQLite has it all. If SQLite takes it back, the next read has to see these as new again.
    const fresh = new Map<Key, Raw>();
    const q = this.db.query("INSERT INTO gh VALUES(?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json");
    const del = this.db.query("DELETE FROM gh WHERE key=?");
    const listed = new Map(list.map((r) => [rawKey(r), r.id]));
    const addresses = new Map<string, Key>();
    for (const r of list) {
      const k = rawKey(r);
      if (listed.get(k) === r.id) addresses.set(r.id, k);
    }
    const drop = new Set(gone.filter((k) => this.raws.has(k) && !listed.has(k)));
    const newAddress = [...listed].some(([k, id]) => this.raws.get(k)?.id !== id);
    if (newAddress) {
      for (const [k, r] of this.raws) {
        const moved = addresses.get(r.id);
        if (moved && moved !== k && (!listed.has(k) || listed.get(k) === r.id)) drop.add(k);
      }
    }
    const full = sync?.full;
    const nextTeam = full?.team.length ? [...new Set([...full.team, this.me])] : this.people;
    const teamChanged = JSON.stringify(nextTeam) !== JSON.stringify(this.people);
    this.db.transaction(() => {
      for (const x of list) {
        const k = rawKey(x);
        if (addresses.get(x.id) !== k) continue;
        const old = fresh.get(k) ?? this.raws.get(k);
        // GitHub answers UNKNOWN while it works out conflicts. The previous answer is better than none.
        const wait = x.__typename === "PullRequest" && x.mergeable === "UNKNOWN" && old?.__typename === "PullRequest" && old.id === x.id;
        const r = wait ? { ...x, mergeable: old.mergeable } : x;
        const j = JSON.stringify(r);
        if (old && JSON.stringify(old) === j) continue;
        q.run(k, j);
        fresh.set(k, r);
      }
      for (const k of drop) del.run(k);
      if (full && sync) {
        if (full.team.length) this.set("team", JSON.stringify(nextTeam));
        this.set("shape", full.shape);
        this.set("fullAt", sync.at);
        this.set("fullListed", String(full.listed));
        this.set("fullRepos", JSON.stringify(full.repos));
      }
      if (sync) this.set("syncAt", sync.at);
    })();
    const replaced = [...fresh].some(([k, r]) => this.raws.has(k) && this.raws.get(k)?.id !== r.id);
    for (const r of fresh.values()) this.keepRaw(r);
    for (const k of drop) this.raws.delete(k);
    if (drop.size || replaced) {
      this.stamps.clear();
      for (const r of this.raws.values()) this.indexRaw(r);
    }
    const diff = [...fresh.keys(), ...drop];
    if (teamChanged) this.people = nextTeam;
    if (diff.length || teamChanged) this.derived = null;
    return diff;
  }
  /** Stored records that aren't in the list, although `expected` says that they should be. */
  missing(list: Raw[], expected: (r: Raw) => boolean): Raw[] {
    const listed = new Map(list.map((r) => [rawKey(r), r.id]));
    return [...this.raws].filter(([k, r]) => listed.get(k) !== r.id && expected(r)).map(([, r]) => r);
  }
  /** When the stored copy of an issue or PR was last updated on GitHub. */
  stamp = (id: string) => this.stamps.get(id);
  setTeam(team: string[]) {
    const people = [...new Set([...team, this.me])];
    this.set("team", JSON.stringify(people));
    this.people = people;
    this.derived = null;
  }
  get team() {
    return this.people;
  }
  get size() {
    return this.raws.size;
  }
  openPullIds = () => [...this.raws.values()].filter((r) => r.__typename === "PullRequest" && r.state === "OPEN").map((r) => r.id);

  world(): World {
    if (!this.derived) {
      const raws = [...this.raws.values()];
      this.derived = { ...derive(raws, this.people), ...reviewers(raws, this.people) };
    }
    const { plans, items, team, reviewers: usual } = this.derived;
    const open = new Set<Key | null>(items.filter((i) => (i.type === "issue" ? i.open : i.state === "open")).map((i) => i.key));
    return {
      me: this.me,
      now: now(),
      version: this.version,
      sync: this.sync,
      dispatcher: {
        at: this.get("dispatcherAt"),
        old: Number(this.get("dispatcherV") ?? 1) < DISPATCHER,
        behind: Number(this.get("dispatcherV") ?? 1) < DISPATCHER_TIDY,
      },
      awaySince: this.get("awaySince") ?? new Date(Date.now() - 864e5).toISOString(),
      plans,
      items,
      team,
      reviewers: usual,
      tasks: this.all("tasks"),
      // What is still open needs its history: who gave an issue back, and who was asked for a review already.
      runs: this.runs().filter((r, i) => i < 100 || isActive(r) || open.has(r.on) || open.has(r.pr)),
      questions: this.all("questions", 200),
      notes: this.all("notes", 300),
      mine: Object.fromEntries(
        (this.db.query("SELECT key,text FROM mine").all() as { key: string; text: string }[]).map((r) => [r.key, r.text]),
      ),
    };
  }
  model = () => new Model(this.world());

  /** The page says it is in front of you. After a long silence, everything since then counts as "while you were away". */
  seen(at = Date.now()) {
    const last = this.get("lastSeen");
    if (last && at - +new Date(last) > AWAY_AFTER) {
      this.set("awaySince", last);
      this.version++;
    }
    this.set("lastSeen", new Date(at).toISOString());
  }
  note(key: Key, text: string) {
    if (text.trim()) this.db.query("INSERT INTO mine VALUES(?,?) ON CONFLICT(key) DO UPDATE SET text=excluded.text").run(key, text);
    else this.db.query("DELETE FROM mine WHERE key=?").run(key);
    this.changed();
  }

  /* To-dos outside GitHub */
  addTask(t: Pick<Task, "title" | "why" | "detail" | "who" | "kind" | "plan" | "from" | "gates" | "message" | "origin" | "run">): Task {
    const full: Task = { ...t, id: id("t"), state: "todo", created: now(), updated: now() };
    this.put("tasks", full);
    this.changed();
    return full;
  }
  updateTask(i: string, p: Partial<Pick<Task, "title" | "why" | "detail" | "message" | "state" | "gates">>): Task {
    const t = { ...this.one<Task>("tasks", i), ...p, updated: now() };
    this.put("tasks", t);
    this.changed();
    return t;
  }

  /* Runs */
  getRun = (i: string) => this.one<Run>("runs", i);
  addRun(r: { kind: RunKind; on: Key | null; title: string; brief: string } & Partial<Run>): Run {
    // "Something else" on a pull request can be asked for twice. Two agents on one issue would open two pull requests.
    const free = r.kind === "custom" || (r.kind === "work" && !!r.pr);
    const twin = (x: Run) => x.on === r.on && x.kind === r.kind && !free && (r.kind !== "ask-review" || x.brief === r.brief);
    // Two agents that push to the same branch, or review the same commits, would only get in each other's way.
    const same = (x: Run) => !!r.follow && !!r.pr && x.pr === r.pr && x.follow?.as === r.follow.as;
    if (this.activeRuns().some((x) => twin(x) || same(x))) throw new Conflict("An agent is already on this");
    const run: Run = {
      id: id("r"),
      state: "queued",
      notBefore: null,
      thread: null,
      link: null,
      waiting: false,
      pr: null,
      follow: null,
      summary: null,
      links: [],
      error: null,
      seen: false,
      created: now(),
      updated: now(),
      ...r,
    };
    this.put("runs", run);
    this.changed();
    return run;
  }
  updateRun(i: string, p: Partial<Run>): Run {
    const r = { ...this.getRun(i), ...p, updated: now() };
    if (r.state !== "working") r.waiting = false;
    this.put("runs", r);
    this.changed();
    return r;
  }
  /** Changes what Lines keeps for itself about a run. Nothing happened to the work, so it doesn't count as an update. */
  private mark(i: string, p: Partial<Run>) {
    this.put("runs", { ...this.getRun(i), ...p });
    this.changed();
  }
  /** What the reviewer knows about being asked again. */
  markAsked = (r: Run, asked: boolean) => r.follow && this.mark(r.id, { follow: { ...r.follow, asked } });
  /** The user goes on with an issue that this run gave back. Lines asks again later if nothing comes of it. */
  keep(i: string) {
    if (isActive(this.getRun(i))) throw new Conflict("Its agent is still on it");
    this.mark(i, { kept: now() });
    return this.getRun(i);
  }
  /** An agent has started on an issue, so the others on GitHub should see whose it is. */
  assign = (r: Run) => this.send({ ...r, thread: "" }, "assign", "");
  /** Puts a thread away in T3 Code, once. Several runs can share one. */
  settle(thread: string) {
    const runs = this.runs().filter((r) => r.thread === thread);
    if (!runs[0]) return;
    this.send(runs[0], "settle", "");
    for (const r of runs) this.mark(r.id, { settled: now() });
  }
  /** It was cancelled while Naydra started it, so nobody has told the agent. */
  tooLate(i: string, thread: string, link: string | null) {
    const r = this.updateRun(i, { thread, link });
    this.send(r, "stop", "");
    return r;
  }
  cancelRun(i: string) {
    const r = this.getRun(i);
    if (!isActive(r)) throw new Conflict("This run is already over");
    for (const x of this.outbox()) if (x.run === i && (x.type === "wake" || x.type === "assign")) this.sent(x.id);
    if (r.thread && r.state !== "watching") this.send(r, "stop", "");
    for (const q of this.all<Question>("questions", 200))
      if (q.run === i && !q.answer) this.put("questions", { ...q, answer: "(cancelled)" } as Question);
    return this.updateRun(i, { state: "cancelled" });
  }
  runs = () => this.all<Run>("runs");
  activeRuns = () => this.runs().filter(isActive);

  /** An agent has finished, for good or for now: with a pull request to follow, Lines keeps watching. */
  report(i: string, p: { summary: string; links?: Run["links"]; failed?: boolean; finished?: boolean; pr?: Key | null }): Run {
    const r = this.getRun(i);
    const on = !!r.follow && !p.failed && !p.finished;
    const done = this.updateRun(i, {
      state: p.failed ? "failed" : on ? "watching" : "reported",
      summary: p.summary,
      error: p.failed ? p.summary : null,
      links: p.links ?? r.links,
      pr: r.pr ?? p.pr ?? null,
      seen: false,
      ended: now(),
    });
    // Agents write with the user's name. Without this, the one that fixes wouldn't notice what the one that reviews wrote.
    if (on && done.pr)
      for (const x of this.activeRuns())
        if (x.id !== i && x.pr === done.pr && x.follow && x.follow.as !== r.follow?.as)
          this.updateRun(x.id, { follow: { ...x.follow, nudge: i } });
    return done;
  }
  /** Gives an agent its next round. */
  wake(i: string, follow: Follow, text: string) {
    const r = this.getRun(i);
    if (r.thread) this.send(r, "wake", text, r.follow);
    this.updateRun(i, {
      notBefore: null,
      follow,
      woken: now(),
      ...(r.thread ? { state: "working" as const } : { state: "queued" as const, brief: text }),
    });
  }
  /** The agent was busy with something else, or it didn't work and is worth another try. */
  notNow(o: string, at = Date.now(), error?: string) {
    const x = this.outbox().find((e) => e.id === o);
    // Dropped while Naydra had it. The jobs behind it still have to be done.
    if (!x) return;
    this.sent(o);
    if (x.type === "assign" || x.type === "settle") {
      if (error && x.type === "settle") console.warn("settle:", error);
      // Settling can wait for as long as T3 Code is down: a thread that is gone doesn't come back here.
      const errors = (x.errors ?? 0) + Number(!!error && x.type === "assign");
      const waits = x.waits ?? 0;
      if (errors < TRIES) {
        const notBefore = new Date(at + Math.min(LONGEST_WAIT, BUSY_WAIT * 2 ** waits)).toISOString();
        this.put("outbox", { ...x, errors, waits: waits + 1, notBefore } as Outgoing);
      } else {
        const r = this.getRun(x.run);
        this.addNote({ run: r.id, on: r.on, kind: "warning", text: `Lines couldn't assign this to you on GitHub. ${error}`.slice(0, 600) });
      }
      return;
    }
    const r = this.getRun(x.run);
    // It can have reported in the meantime, or been told to stop.
    if (r.follow && x.was && isActive(r))
      this.updateRun(r.id, {
        state: "watching",
        follow: { ...x.was, nudge: r.follow.nudge ?? x.was.nudge },
        notBefore: new Date(at + BUSY_WAIT).toISOString(),
      });
  }

  ask(run: Run, text: string, options: string[]): Question {
    const q: Question = { id: id("q"), run: run.id, on: run.on, text, options, answer: null, created: now() };
    this.put("questions", q);
    this.updateRun(run.id, { state: "question", seen: false });
    return q;
  }
  getQuestion = (i: string) => this.one<Question>("questions", i);
  answer(i: string, text: string): Question {
    const q = this.getQuestion(i);
    if (q.answer) throw new Conflict("This question already has an answer");
    const done = { ...q, answer: text };
    this.put("questions", done);
    const r = this.getRun(q.run);
    if (r.thread)
      this.send(r, "say", `Answer to your question in Lines.\n\nYou asked: ${q.text}\nAnswer: ${text}\n\nCarry on with the task.`);
    const more = this.all<Question>("questions", 200).some((x) => x.run === r.id && !x.answer);
    if (r.state === "question" && !more) this.updateRun(r.id, { state: "working" });
    else this.changed();
    return done;
  }
  addNote(n: Pick<Note, "run" | "on" | "kind" | "text">): Note {
    const full = { ...n, id: id("n"), created: now() };
    this.put("notes", full);
    this.changed();
    return full;
  }

  private send(r: Run, type: Outgoing["type"], text: string, was?: Follow | null) {
    // A new message brings a settled thread back, so it has to be settled again when its work is over.
    if (type === "say" || type === "wake") {
      for (const x of this.outbox()) if (x.type === "settle" && x.thread === r.thread) this.sent(x.id);
      for (const x of this.runs()) if (x.thread === r.thread && x.settled) this.mark(x.id, { settled: null });
    }
    this.put("outbox", { id: id("o"), run: r.id, thread: r.thread as string, type, text, was } as Outgoing);
  }
  outbox = () => this.all<Outgoing>("outbox").reverse();
  sent(i: string) {
    this.db.query("DELETE FROM outbox WHERE id=?").run(i);
  }
}
