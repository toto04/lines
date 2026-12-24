/** Everything Lines remembers: a copy of GitHub, plus what only lives here (to-dos, runs, questions, notes). */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Model } from "../shared/logic";
import type { Key, Note, Question, Run, RunKind, Task, World } from "../shared/types";
import { derive } from "./derive";
import { type Raw, rawKey } from "./raw";

const AWAY_AFTER = 45 * 60_000;
export class NotFound extends Error {}
export class Conflict extends Error {}
const now = () => new Date().toISOString();
const id = (p: string) => p + crypto.randomUUID().replaceAll("-", "").slice(0, 10);

/** A message for a T3 Code thread that is already running. */
export interface Outgoing {
  id: string;
  run: string;
  thread: string;
  type: "say" | "stop";
  text: string;
}

export class Store {
  readonly db: Database;
  private raws = new Map<Key, Raw>();
  private derived: ReturnType<typeof derive> | null = null;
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
      const raw = JSON.parse(r.json) as Raw;
      this.raws.set(rawKey(raw), raw);
    }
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
  /** Saves what changed. Returns the keys that are different from before. */
  saveRaw(list: Raw[]): Key[] {
    const diff: Key[] = [];
    const q = this.db.query("INSERT INTO gh VALUES(?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json");
    this.db.transaction(() => {
      for (const r of list) {
        const k = rawKey(r);
        const old = this.raws.get(k);
        // GitHub answers UNKNOWN while it works out conflicts. The previous answer is better than none.
        if (r.__typename === "PullRequest" && r.mergeable === "UNKNOWN" && old?.__typename === "PullRequest") r.mergeable = old.mergeable;
        const j = JSON.stringify(r);
        if (old && JSON.stringify(old) === j) continue;
        this.raws.set(k, r);
        q.run(k, j);
        diff.push(k);
      }
    })();
    if (diff.length) this.derived = null;
    return diff;
  }
  get size() {
    return this.raws.size;
  }
  openPullIds = () => [...this.raws.values()].filter((r) => r.__typename === "PullRequest" && r.state === "OPEN").map((r) => r.id);

  world(): World {
    const { plans, items } = (this.derived ??= derive([...this.raws.values()]));
    return {
      me: this.me,
      now: now(),
      version: this.version,
      sync: this.sync,
      dispatcher: { at: this.get("dispatcherAt") },
      awaySince: this.get("awaySince") ?? new Date(Date.now() - 864e5).toISOString(),
      plans,
      items,
      tasks: this.all("tasks"),
      runs: this.all("runs", 100),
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
  addRun(r: { kind: RunKind; on: Key | null; title: string; brief: string; notBefore?: string | null; state?: Run["state"] }): Run {
    const active = this.all<Run>("runs", 100).find(
      (x) =>
        x.on === r.on &&
        x.kind === r.kind &&
        r.kind !== "custom" &&
        r.kind !== "work" &&
        ["scheduled", "queued", "working", "question"].includes(x.state),
    );
    if (active) throw new Conflict("An agent is already on this");
    const run: Run = {
      id: id("r"),
      state: "queued",
      notBefore: null,
      thread: null,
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
    this.put("runs", r);
    this.changed();
    return r;
  }
  cancelRun(i: string) {
    const r = this.getRun(i);
    if (["reported", "failed", "cancelled"].includes(r.state)) throw new Conflict("This run is already over");
    if (r.thread) this.send(r, "stop", "");
    for (const q of this.all<Question>("questions", 200))
      if (q.run === i && !q.answer) this.put("questions", { ...q, answer: "(cancelled)" } as Question);
    return this.updateRun(i, { state: "cancelled" });
  }
  activeRuns = () => this.all<Run>("runs", 100).filter((r) => ["scheduled", "queued", "working", "question"].includes(r.state));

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

  private send(r: Run, type: Outgoing["type"], text: string) {
    this.put("outbox", { id: id("o"), run: r.id, thread: r.thread as string, type, text } as Outgoing);
  }
  outbox = () => this.all<Outgoing>("outbox").reverse();
  sent(i: string) {
    this.db.query("DELETE FROM outbox WHERE id=?").run(i);
  }
}
