/** Everything Lines remembers: a copy of GitHub, plus what only lives here (to-dos, runs, questions, notes, how plans look). */
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { Observation } from "../dispatcher/dispatch";
import { ACTIVE, connected, isActive, Model, pushedBy } from "../shared/logic";
import { atStart, finder, MACHINE, type Org, orgOf } from "../shared/org";
import type { Follow, Key, MergeOrder, Note, PlanSetup, Question, Run, RunKind, Task, World } from "../shared/types";
import { afterIn, derive, reviewers } from "./derive";
import { type Layout, NO_LAYOUT } from "./layout";
import { links, type Raw, rawKey, tidy } from "./raw";
import { upgrade } from "./upgrade";

/** The first dispatcher that can wake agents and ask for reviews says 2. */
export const DISPATCHER = 2;
/** The first one that can assign issues and settle threads says 3. Both wait for it, everything else goes on. */
export const DISPATCHER_TIDY = 3;
/** Reads the PR head at the start of an author round and before sending an automatic review request. */
export const DISPATCHER_REVIEW_EVIDENCE = 4;
/**
 * The first one that says when it begins something, and can look if it happened, says 5. Older ones have a command for
 * GitHub as soon as they are given it, so for them Lines has to assume that every one they got was begun.
 */
export const DISPATCHER_ATTEMPTS = 5;
/** A dispatcher that can't check a recorded message may hold it for this long. */
export const DELIVERY_WAIT = 6 * 36e5;
const BUSY_WAIT = 5 * 60_000;
const LONGEST_WAIT = 6 * 36e5;
/** An attempt whose outcome isn't known yet is worth another look after this. */
const LOOK_AGAIN = 30_000;
/** So many looks for the thread of an agent that has a message to get, over a quarter of an hour. */
const FINDS = 5;
/** An assignment is worth a day of trying: GitHub can be down, or out of points for this hour. */
const TRIES = 8;
const AWAY_AFTER = 45 * 60_000;
export class NotFound extends Error {}
export class Conflict extends Error {}
/** A name fit for a sentence. */
const BOX = /^[\p{L}\d][\p{L}\d ._’'-]{0,39}$/u;
const now = () => new Date().toISOString();
/** What the dispatcher does on GitHub by itself, where other people see it. */
export const isCommand = (r: Pick<Run, "kind">) => r.kind === "ask-review" || r.kind === "rabbit-trigger";
const id = (p: string) => p + crypto.randomUUID().replaceAll("-", "").slice(0, 10);

/** A field of a stored document, for SQL. */
const field = (name: string) => `json_extract(json,'$.${name}')`;
/**
 * What is over, for each table. Only that is ever limited: what still needs somebody has to stay, however old it is.
 * A table that isn't here has nothing that is over. Notes are never open, so all of them count.
 */
const OVER: Record<string, string> = {
  tasks: `${field("state")} = 'done'`,
  runs: `coalesce(${field("state")},'') NOT IN (${ACTIVE.map((s) => `'${s}'`).join(",")})`,
  questions: `coalesce(${field("answer")},'') <> ''`,
  notes: "TRUE",
};
/** Use the same condition in queries and partial indexes. A to-do with no state still needs attention. */
const isOpen = (table: string) => `NOT coalesce(${OVER[table] ?? "FALSE"},0)`;
/** Runs whose thread may have to be settled one day: they are about something on GitHub, not about a to-do or nothing. */
const THREAD_TARGET = `coalesce(${field("pr")},${field("on")})`;
const UNSETTLED = `${field("thread")} <> '' AND coalesce(${field("settled")},'') = '' AND ${THREAD_TARGET} LIKE '%#%'`;
/**
 * They let SQLite find the few documents that matter without reading the others. An index helps only while its condition is
 * the one in the query, so give it a new name if that changes.
 */
const INDEXES = {
  tasks_open: `tasks(created) WHERE ${isOpen("tasks")}`,
  tasks_over: `tasks(created) WHERE ${OVER.tasks}`,
  runs_active: `runs(created) WHERE ${isOpen("runs")}`,
  runs_inactive: `runs(created) WHERE ${OVER.runs}`,
  questions_answered: `questions(created) WHERE ${OVER.questions}`,
  notes_created: "notes(created)",
  notes_on: `notes(${field("on")})`,
  notes_run: `notes(${field("run")})`,
  questions_unanswered_run: `questions(${field("run")}) WHERE ${isOpen("questions")}`,
  runs_on: `runs(${field("on")})`,
  runs_pr: `runs(${field("pr")})`,
  runs_thread: `runs(${field("thread")})`,
  runs_unsettled_target: `runs(${THREAD_TARGET}, ${field("thread")}) WHERE ${UNSETTLED}`,
};
interface SyncWrite {
  at: string;
  /** `given`: the repos that the GitHub App may read, as `givenTo` in sync.ts writes them. */
  full?: { shape: string; listed: number; repos: Record<string, string>; team: string[]; given: string };
}

/** The small facts that aren't about a single record: settings, keys, times. */
export interface Kv {
  get(k: string): string | null;
  set(k: string, v: string): void;
}
const kvOf = (db: Database): Kv => ({
  get: (k) => (db.query("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | null)?.v ?? null,
  set: (k, v) => void db.query("INSERT INTO kv VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, v),
});
function createTables(db: Database) {
  db.run("CREATE TABLE IF NOT EXISTS gh(key TEXT PRIMARY KEY, json TEXT NOT NULL)");
  // Small documents that always load together: one table each, stored as JSON.
  for (const t of ["tasks", "runs", "questions", "notes", "outbox", "plans", "orders"])
    db.run(`CREATE TABLE IF NOT EXISTS ${t}(id TEXT PRIMARY KEY, created TEXT NOT NULL, json TEXT NOT NULL)`);
  for (const [name, on] of Object.entries(INDEXES)) db.run(`CREATE INDEX IF NOT EXISTS ${name} ON ${on}`);
  db.run("CREATE TABLE IF NOT EXISTS mine(key TEXT PRIMARY KEY, text TEXT NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL)");
}
function openFile(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  // `bun run code` writes from a second process.
  db.run("PRAGMA busy_timeout=5000");
  // The keys of the GitHub App are in there. A file from before them can still be open to everybody.
  for (const f of path === ":memory:" ? [] : [path, `${path}-wal`, `${path}-shm`])
    try {
      if (statSync(f).mode & 0o077) chmodSync(f, 0o600);
    } catch {
      // It isn't there, or the file system has other ideas about permissions.
    }
  return db;
}
/** A database that nobody has set up yet: it doesn't say whose it is. One from before version 1 always knows, see upgrade.ts. */
export function isBlank(path: string, settings: { org: string; me: string }): boolean {
  if (!existsSync(path)) return !(settings.org && settings.me);
  const db = openFile(path);
  try {
    const has = !!db.query("SELECT 1 FROM sqlite_master WHERE name='kv'").get();
    const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
    if (has && !user_version) return false;
    const { get } = has ? kvOf(db) : { get: () => null };
    return !((settings.org || get("org")) && (settings.me || get("me")));
  } finally {
    db.close();
  }
}
/** Only the small facts, for a database that isn't about an organization yet. */
export function openKv(path: string): { kv: Kv; close: () => void } {
  const db = openFile(path);
  upgrade(db, path, { org: "" }, { tables: () => createTables(db), settle: () => {} });
  return { kv: kvOf(db), close: () => db.close() };
}

/** A message for a T3 Code thread that is already running. */
export interface Outgoing {
  id: string;
  run: string;
  /** Empty for `assign`. null: the agent runs, but Lines doesn't know its thread yet. The message waits until it does. */
  thread: string | null;
  /**
   * wake: only if the agent isn't doing something else. The user may be talking to it. settle: the same, when its work is
   * over. assign: gives the user the issue on GitHub, and needs no thread.
   */
  type: "say" | "stop" | "wake" | "assign" | "settle";
  text: string;
  /** When the dispatcher last began a `say` or a `wake`, how often it did, and if the thread showed a question of T3 Code then. */
  tried?: string;
  tries?: number;
  asks?: boolean;
  threadRun?: string | null;
  /** For `assign` and `settle`, which are tried again later and later, and for messages that may have arrived. */
  notBefore?: string;
  waits?: number;
  errors?: number;
  /** For a wake: how things were before, in case the agent is busy and it has to be tried again. */
  was?: Follow | null;
}

export class Store {
  readonly db: Database;
  private kv: Kv;
  private raws = new Map<Key, Raw>();
  private stamps = new Map<string, string>();
  private linked = new Map<string, string>();
  private people: string[] = [];
  private derived: (ReturnType<typeof derive> & ReturnType<typeof reviewers> & { tied: Set<Key> }) | null = null;
  private listeners = new Set<() => void>();
  private pages = new Set<() => void>();
  version = Date.now();
  /** After a restart the clock can be behind, so the same version could come up again with other data. */
  private boot = crypto.randomUUID();
  sync: World["sync"] = { at: null, error: null, busy: false };

  readonly org: Org;
  readonly me: string;

  /** The settings only have to be there the first time. After that the database knows. */
  constructor(path: string, settings: { org?: string; me?: string } = {}) {
    this.db = openFile(path);
    this.kv = kvOf(this.db);
    // All of it or nothing: a start with a wrong setting must not leave that setting in the file.
    const { org, me } = upgrade(
      this.db,
      path,
      { org: settings.org ?? "" },
      {
        tables: () => createTables(this.db),
        settle: () => ({ org: this.about(settings.org), me: this.whose(settings.me) }),
      },
    );
    // Only now, because this changes the file too, and one from a newer Lines has to stay as it is.
    this.db.run("PRAGMA journal_mode=WAL");
    this.org = orgOf(org);
    this.me = me;
    for (const r of this.db.query("SELECT json FROM gh").all() as { json: string }[]) {
      const raw = tidy(JSON.parse(r.json) as Raw);
      this.keepRaw(raw);
    }
    this.people = JSON.parse(this.get("team") ?? "[]");
    this.sync.at = this.get("syncAt");
  }
  /** One database is about one organization: its keys don't say which one, so two would get mixed up. */
  private about(asked = ""): string {
    const saved = this.get("org");
    if (!asked && !saved) throw new Error("LINES_ORG is not set. It's the name of the organization on GitHub, as in github.com/<name>.");
    if (asked && !/^[\w-]+$/.test(asked))
      throw new Error(`LINES_ORG is "${asked}", but it should only be the name, as in github.com/<name>.`);
    if (asked && saved && asked.toLowerCase() !== saved.toLowerCase())
      throw new Error(
        `This database is about ${saved}, and LINES_ORG says ${asked}. Give each organization a database of its own (LINES_DB).`,
      );
    if (asked && asked !== saved) this.set("org", asked);
    return asked || (saved as string);
  }
  private whose(asked = ""): string {
    const me = asked || this.get("me");
    if (!me) throw new Error("LINES_ME is not set. It's your GitHub login: Lines shows what waits for that person.");
    this.set("me", me);
    return me;
  }
  /** What people call the machine with the agents. */
  get box() {
    return this.get("box") ?? MACHINE;
  }

  get = (k: string) => this.kv.get(k);
  set = (k: string, v: string) => this.kv.set(k, v);
  private put(table: "tasks" | "runs" | "questions" | "notes" | "outbox" | "plans" | "orders", o: { id: string; created?: string }) {
    this.db
      .query(`INSERT INTO ${table} VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json`)
      .run(o.id, o.created ?? now(), JSON.stringify(o));
  }
  /** Newest first. */
  private where<T>(table: string, where: string, ...values: (string | number)[]): T[] {
    const rows = this.db.query(`SELECT json FROM ${table} WHERE ${where} ORDER BY created DESC, rowid DESC`).all(...values);
    return (rows as { json: string }[]).map((r) => JSON.parse(r.json) as T);
  }
  /**
   * Everything that isn't over, the newest `limit` of what is, and what `also` asks for. Its values start at ?2.
   * UNION ALL, because SQLite sorts for a plain UNION, and then it reads the whole table instead of the index.
   */
  private all<T>(table: string, limit = 500, also?: string, ...values: string[]): T[] {
    const over = OVER[table] ?? "FALSE";
    return this.where(
      table,
      `rowid IN (
        SELECT rowid FROM ${table} WHERE ${isOpen(table)}
        UNION ALL SELECT * FROM (SELECT rowid FROM ${table} WHERE ${over} ORDER BY created DESC, rowid DESC LIMIT ?1)
        ${also ? `UNION ALL SELECT rowid FROM ${table} WHERE ${also}` : ""})`,
      limit,
      ...values,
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
  /** Everything an open page should read, also what isn't worth waking the dispatcher for. */
  onNews(f: () => void) {
    this.pages.add(f);
    return () => this.pages.delete(f);
  }
  /** Names what `world()` returns now. */
  get tag() {
    return `${this.boot}-${this.version}`;
  }
  private tell() {
    this.version++;
    for (const f of this.pages) f();
  }
  changed() {
    this.tell();
    for (const f of this.listeners) f();
  }

  /* GitHub's copy */
  private keepRaw(r: Raw) {
    this.raws.set(rawKey(r), r);
    this.indexRaw(r);
  }
  private indexRaw(r: Raw) {
    this.stamps.set(r.id, r.updatedAt);
    if (r.__typename === "Issue") this.linked.set(r.id, links(r.parent, r.subIssues.totalCount, r.blockedBy.nodes.length));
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
        this.set("fullGiven", full.given);
      }
      if (sync) this.set("syncAt", sync.at);
    })();
    const replaced = [...fresh].some(([k, r]) => this.raws.has(k) && this.raws.get(k)?.id !== r.id);
    for (const r of fresh.values()) this.keepRaw(r);
    for (const k of drop) this.raws.delete(k);
    if (drop.size || replaced) {
      this.stamps.clear();
      this.linked.clear();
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
  raw = (k: Key) => this.raws.get(k);
  /** Finds the key of a stored record, however somebody wrote its repo. */
  finder = () => finder(this.raws);
  links = (id: string) => this.linked.get(id);
  /** The ids of an issue's direct sub-issues. */
  below = (k: Key) =>
    [...this.raws.values()].filter((r) => r.__typename === "Issue" && r.parent && rawKey(r.parent) === k).map((r) => r.id);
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
  githubState = (key: Key) => this.raws.get(key)?.state;

  /** What an order or an open to-do is about. GitHub's side of it has to stay in view, however long nobody touches it. */
  private tied(tasks: Task[]): Set<Key> {
    const known = finder(this.raws);
    const l = tasks.flatMap((t) => (t.state === "done" ? [] : [...t.gates, ...(t.after ?? afterIn(this.org, t, known))]));
    for (const o of this.orders()) l.push(o.first, o.next);
    return new Set(l.filter((k) => this.githubState(k) === "OPEN"));
  }

  world(): World {
    const saved = this.all<Task>("tasks");
    const tied = this.tied(saved);
    if (!this.derived || [...tied].some((k) => !this.derived?.tied.has(k))) {
      const raws = [...this.raws.values()];
      const { org, people: team, layout } = this;
      this.derived = { ...derive(raws, { org, team, layout, saved: this.setups(), tied }), ...reviewers(raws, team), tied };
    }
    const { plans, items, team, reviewers: usual } = this.derived;
    const planOf = new Map(items.map((i) => [i.key, i.plan]));
    const shown = finder(planOf);
    // A to-do moves along when the issue it comes from gets a plan.
    const tasks = saved.map((t) => ({
      ...t,
      plan: planOf.get(t.from ?? "") ?? t.plan,
      after: t.after ?? afterIn(this.org, t, shown),
    }));
    const questions = this.all<Question>("questions", 200);
    const open = new Set(items.filter((i) => (i.type === "issue" ? i.open : i.state === "open")).map((i) => i.key));
    for (const t of tasks) if (t.state !== "done") open.add(`task:${t.id}`);
    const unanswered = new Set(questions.filter((q) => !q.answer).map((q) => q.run));
    const about = JSON.stringify([...open]);
    const among = (name: string, n: number) => `${field(name)} IN (SELECT value FROM json_each(?${n}))`;
    const runs = this.all<Run>(
      "runs",
      100,
      `${among("on", 2)} OR ${among("pr", 2)} OR (id IN (SELECT value FROM json_each(?3)) AND ${field("state")} IS NOT 'cancelled')`,
      about,
      JSON.stringify([...unanswered]),
    );
    const needed = runs.filter(
      (r) => isActive(r) || (r.on && open.has(r.on)) || (r.pr && open.has(r.pr)) || (r.state !== "cancelled" && unanswered.has(r.id)),
    );
    return {
      org: this.org.name,
      box: this.box,
      me: this.me,
      now: now(),
      version: this.version,
      sync: this.sync,
      dispatcher: {
        at: this.dispatcherAt(),
        old: Number(this.get("dispatcherV") ?? 1) < DISPATCHER,
        behind: Number(this.get("dispatcherV") ?? 1) < DISPATCHER_TIDY,
        reviewEvidence: Number(this.get("dispatcherV") ?? 1) >= DISPATCHER_REVIEW_EVIDENCE,
      },
      awaySince: this.get("awaySince") ?? new Date(Date.now() - 864e5).toISOString(),
      plans,
      items,
      openRoots: this.derived.openRoots,
      team,
      reviewers: usual,
      tasks,
      orders: this.orders().filter((o) => open.has(o.first) || open.has(o.next)),
      // What is still open needs its history: who gave an issue back, and who was asked for a review already.
      runs,
      questions,
      notes: this.all("notes", 300, `${among("on", 2)} OR ${among("run", 3)}`, about, JSON.stringify(needed.map((r) => r.id))),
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
      this.tell();
    }
    this.set("lastSeen", new Date(at).toISOString());
  }
  /**
   * The dispatcher asks for work. Pages read the world again when it's back or runs another version. Its own poll waits for
   * `onChange`, which stays silent here: the poll would end itself, and the next one would do the same.
   *
   * `name` is what the user calls the machine. Its hostname only fills in for that.
   */
  heard(version: string, at = Date.now(), { name = "", host = "" } = {}) {
    const said = [name, this.get("box") ? "" : host].find((s) => BOX.test(s));
    const renamed = !!said && said !== this.get("box");
    if (renamed) this.set("box", said);
    const news = renamed || !connected(this.dispatcherAt(at), at) || this.get("dispatcherV") !== version;
    this.set("dispatcherAt", new Date(at).toISOString());
    this.set("dispatcherV", version);
    if (news) this.tell();
  }
  private dispatcherAt(at = Date.now()) {
    const last = this.get("dispatcherAt");
    // A saved poll can be in the future after the server clock is set back.
    return last && Date.parse(last) <= at ? last : null;
  }
  /** Milliseconds since then, or null if it never did. */
  silence(at = Date.now()): number | null {
    const last = this.dispatcherAt(at);
    return last ? at - Date.parse(last) : null;
  }
  note(key: Key, text: string) {
    if (text.trim()) this.db.query("INSERT INTO mine VALUES(?,?) ON CONFLICT(key) DO UPDATE SET text=excluded.text").run(key, text);
    else this.db.query("DELETE FROM mine WHERE key=?").run(key);
    this.changed();
  }

  /* How plans look */
  private get layout(): Layout {
    return JSON.parse(this.get("layout") ?? "null") ?? NO_LAYOUT;
  }
  setups = () => this.all<PlanSetup>("plans").reverse();
  setPlan(i: string, root: Key | null, p: Partial<Pick<PlanSetup, "name" | "code" | "color" | "scopes" | "also">>) {
    const old = this.setups().find((s) => s.id === i);
    this.put("plans", { created: now(), ...old, ...p, id: i, root, updated: now() } as PlanSetup);
    this.derived = null;
    this.changed();
  }
  /** Back to what GitHub and the layout say. */
  resetPlan(i: string) {
    this.db.query("DELETE FROM plans WHERE id=?").run(i);
    this.derived = null;
    this.changed();
  }

  /* To-dos outside GitHub */
  addTask(
    t: Pick<Task, "title" | "why" | "detail" | "who" | "kind" | "plan" | "from" | "gates" | "after" | "message" | "origin" | "run">,
  ): Task {
    const full: Task = { ...t, id: id("t"), state: "todo", created: now(), updated: now() };
    this.put("tasks", full);
    this.changed();
    return full;
  }
  getTask = (i: string) => this.one<Task>("tasks", i);
  updateTask(i: string, p: Partial<Pick<Task, "title" | "why" | "detail" | "message" | "state" | "gates" | "after">>): Task {
    const t = { ...this.one<Task>("tasks", i), ...p, updated: now() };
    this.put("tasks", t);
    this.changed();
    return t;
  }

  /* Which pull request goes first */
  private allOrders = () => this.all<MergeOrder>("orders");
  orders = () => this.allOrders().filter((o) => !o.withdrawn);
  /**
   * An agent says in which order pull requests go in, one pair after the other. All of it is saved or nothing. The agents on
   * both usually say it. When one of them says that it has to be so, the other can't make it a suggestion by not knowing why.
   */
  putOrders(pairs: (readonly [first: Key, next: Key])[], why: string, must: boolean, run: string | null): MergeOrder[] {
    const all = this.allOrders();
    const saved = pairs.map(([first, next]): MergeOrder => {
      const old = all.find((o) => o.first === first && o.next === next);
      const runs = old?.withdrawn ? [] : (old?.runs ?? []);
      const known = old?.must && !must && runs.some((r) => r !== run);
      return {
        id: id("m"),
        created: now(),
        ...old,
        ...(known ? { why: old.why, must: true } : { why, must }),
        first,
        next,
        runs: [...new Set([...runs, ...(run ? [run] : [])])],
        withdrawn: undefined,
        updated: now(),
      };
    });
    this.db.transaction(() => {
      for (const o of saved) this.put("orders", o);
    })();
    this.changed();
    return saved;
  }
  /** The user goes their own way, or follows it again. */
  ignoreOrder(i: string, ignored: boolean): MergeOrder {
    const old = this.one<MergeOrder>("orders", i);
    if (!ignored && this.model().leads(old.next, old.first))
      throw new Conflict(`${old.next} is meant to go before ${old.first} now, so both can’t count. Ignore that order first.`);
    const o = { ...old, ignored, updated: now() };
    this.put("orders", o);
    this.changed();
    return o;
  }
  /** An agent takes orders back. What the user said about them stays. */
  dropOrders(list: MergeOrder[]) {
    this.db.transaction(() => {
      for (const o of list)
        if (o.ignored) this.put("orders", { ...o, withdrawn: true, updated: now() } as MergeOrder);
        else this.db.query("DELETE FROM orders WHERE id=?").run(o.id);
    })();
    this.changed();
  }

  /* Runs */
  getRun = (i: string) => this.one<Run>("runs", i);
  private maybeRun(i: string): Run | undefined {
    const r = this.db.query("SELECT json FROM runs WHERE id=?").get(i) as { json: string } | null;
    return r ? (JSON.parse(r.json) as Run) : undefined;
  }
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
    const was = this.getRun(i);
    // The looks for its thread are over, and so is what they waited for.
    const found = p.thread && !was.thread ? { tried: null, tries: 0, notBefore: null, was: undefined } : {};
    const r = { ...was, ...found, ...p, updated: now() };
    if (r.state !== "working") r.waiting = false;
    this.db.transaction(() => {
      if (p.thread) for (const x of this.waitingFor(i)) this.put("outbox", { ...x, thread: p.thread } as Outgoing);
      this.put("runs", r);
    })();
    this.changed();
    return r;
  }
  /** Changes what Lines keeps for itself about a run. Nothing happened to the work, so it doesn't count as an update. */
  private mark(i: string, p: Partial<Run>) {
    this.put("runs", { ...this.getRun(i), ...p });
    this.changed();
  }
  /**
   * The dispatcher begins a message or a command for GitHub now. From here on it counts as possibly done, until somebody knows
   * better. False: nobody wants it any more.
   */
  attempt(i: string, asks?: boolean, previous?: string, observed: Observation = {}): boolean {
    // The user can ignore an order after a poll has handed out what it led to.
    if (!previous) this.withdrawWakes();
    // Another poll may have handed out the same job. Only the dispatcher that advances its attempt can send it.
    const tried = new Date(Math.max(Date.now(), previous ? Date.parse(previous) + 1 : 0)).toISOString();
    const x = this.outbox().find((o) => o.id === i);
    if (x) {
      if (x.tried !== previous) return false;
      const { notBefore: _, ...rest } = x;
      // Sent again, because it hadn't arrived. So a report since then was about something else, and the round is still to come.
      if (previous && x.type === "wake") {
        this.uncheck(x);
        if (this.getRun(x.run).state === "watching") this.updateRun(x.run, { state: "working" });
      }
      this.put("outbox", { ...rest, tried, tries: (x.tries ?? 0) + 1, asks, threadRun: observed.threadRun } as Outgoing);
      return true;
    }
    const r = this.maybeRun(i);
    if (!r) return false;
    if (!isCommand(r)) {
      if (r.state !== "queued" || r.thread || (r.tried ?? undefined) !== previous) return false;
      this.mark(i, { tried, tries: (r.tries ?? 0) + 1, notBefore: null });
      return true;
    }
    if (r.state !== "queued" && r.state !== "working") return false;
    const last = r.state === "working" ? (r.tried ?? r.updated) : undefined;
    if (r.posted || last !== previous) return false;
    if (r.on && this.model().pull(r.on)?.state !== "open") {
      this.updateRun(i, { state: "reported", summary: "The pull request was closed in the meantime." });
      return false;
    }
    const prior = r.kind === "rabbit-trigger" && r.state === "queued" ? { priorComments: observed.priorComments } : {};
    this.updateRun(i, { state: "working", tried, tries: (r.tries ?? 0) + 1, notBefore: null, ...prior });
    return true;
  }
  /** The dispatcher can't tell yet if it worked. It gets the job again in a moment, to look. */
  lookLater(i: string) {
    const notBefore = new Date(Date.now() + LOOK_AGAIN).toISOString();
    const x = this.outbox().find((o) => o.id === i);
    if (x) return this.put("outbox", { ...x, notBefore } as Outgoing);
    const r = this.maybeRun(i);
    // Nothing happened, so the time it may take keeps running.
    if (r && (r.state === "queued" || isCommand(r) || this.lostThread(r))) {
      const next = r.state === "failed" && r.unsure ? new Date(Date.now() + BUSY_WAIT).toISOString() : notBefore;
      this.mark(i, { notBefore: next });
    }
  }
  /** Nobody will find out any more if this message arrived. A second one could do harm, so the user has to look. */
  lost(i: string) {
    const x = this.outbox().find((o) => o.id === i);
    if (!x) return this.notFound(i);
    const what = x.type === "say" ? "your answer" : "the last message";
    this.db.transaction(() => {
      this.sent(i);
      this.uncheck(x);
      this.addNote({
        run: x.run,
        on: this.getRun(x.run).on,
        kind: "warning",
        text: `${atStart(this.box)} couldn't tell if ${what} reached the agent, so it wasn't sent again. Look in its thread in T3 Code.`,
      });
    })();
  }
  /** A confirmed refusal and the removal of its message take effect together. */
  refusedMessage(i: string, error: string) {
    const x = this.outbox().find((o) => o.id === i);
    if (!x || (x.type !== "say" && x.type !== "wake" && x.type !== "stop")) return;
    const r = this.getRun(x.run);
    this.db.transaction(() => {
      this.sent(i);
      this.uncheck(x);
      if (r.state === "working" || r.state === "question") this.updateRun(r.id, { state: "failed", error, seen: false });
      else this.addNote({ run: r.id, on: r.on, kind: "warning", text: error });
    })();
  }
  /** Messages for an agent whose thread Lines doesn't know yet. */
  private waitingFor = (run: string) => this.outbox().filter((x) => x.run === run && !x.thread && (x.type === "say" || x.type === "wake"));
  /**
   * An agent has started, because it has asked or reported, but the dispatcher could never tell Lines in which thread. Only what
   * still needs the thread counts: a run that may go on, or a message that waits for it.
   */
  lostThread(r: Run): boolean {
    if (r.thread || isCommand(r) || r.state === "queued") return false;
    if (r.tried) return true;
    if (r.state === "cancelled") return false;
    return r.state === "working" || r.state === "question" || (r.state === "watching" && !!r.ended) || this.waitingFor(r.id).length > 0;
  }
  withoutThread(): Run[] {
    const waiting = JSON.stringify(this.outbox().flatMap((x) => (!x.thread ? x.run : [])));
    const lost = `${field("thread")} IS NULL AND (${isOpen("runs")} OR ${field("tried")} IS NOT NULL OR id IN (SELECT value FROM json_each(?)))`;
    return this.where<Run>("runs", lost, waiting).filter((r) => this.lostThread(r));
  }
  /** T3 Code has no thread for this run. It's worth another look, but not forever if a message waits. */
  private notFound(i: string) {
    const r = this.getRun(i);
    if (!this.lostThread(r)) return;
    const tries = (r.tries ?? 0) + 1;
    const waiting = this.waitingFor(i);
    if (tries < FINDS || (!waiting.length && !r.tried))
      return this.mark(i, { tries, notBefore: new Date(Date.now() + Math.min(36e5, LOOK_AGAIN * 2 ** (tries - 1))).toISOString() });
    if (!waiting.length) {
      const error = `${atStart(this.box)} couldn't find this agent's thread in T3 Code.`;
      if (r.state === "working") this.updateRun(i, { tried: null, state: "failed", error, seen: false, notBefore: null });
      else this.mark(i, { tried: null, tries, notBefore: new Date(Date.now() + 36e5).toISOString() });
      return;
    }
    this.drop(i);
    const what = waiting.some((x) => x.type === "say") ? "your answer" : "the last message";
    const text = `${atStart(this.box)} can't find this agent's thread in T3 Code, so ${what} didn't reach it.`;
    if (r.state === "working") this.updateRun(i, { tried: null, state: "failed", error: text, seen: false, notBefore: null });
    else {
      this.mark(i, { tried: null, tries: 0, notBefore: null });
      this.addNote({ run: i, on: r.on, kind: "warning", text });
    }
  }
  /** CodeRabbit's command is on the pull request. */
  posted(i: string) {
    const r = this.maybeRun(i);
    if (r?.kind !== "rabbit-trigger") return;
    if (r.state === "working") this.updateRun(i, { posted: now() });
    if (r.state === "failed" && r.unsure)
      this.updateRun(i, { posted: now(), unsure: false, error: "CodeRabbit didn't answer the comment within 20 minutes." });
  }
  uncertainCommands = () =>
    this.where<Run>(
      "runs",
      `${field("state")} = 'failed' AND ${field("unsure")} = 1 AND ${field("kind")} IN ('ask-review', 'rabbit-trigger') AND ${field("tried")} > ?`,
      new Date(Date.now() - DELIVERY_WAIT).toISOString(),
    );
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
  settle(runs: Run[]) {
    const newest = runs[0];
    if (!newest) return;
    // Older versions could mark the newest run but miss its older siblings outside the history limit.
    const settled = newest.settled || now();
    this.db.transaction(() => {
      if (!newest.settled) this.send(newest, "settle", "");
      for (const r of runs) if (r.settled !== settled) this.mark(r.id, { settled });
    })();
  }
  /** Reopened before the dispatcher could settle it. Allow a new job on its next closure. */
  withdrawSettlement(x: Outgoing, runs: Run[]) {
    this.db.transaction(() => {
      this.sent(x.id);
      for (const r of runs) if (r.settled) this.mark(r.id, { settled: null });
    })();
  }
  /** It was cancelled or became pointless while the dispatcher started it, so nobody has told the agent. */
  tooLate(i: string, thread: string, link: string | null) {
    return this.db.transaction(() => {
      this.drop(i);
      const r = this.updateRun(i, { thread, link });
      this.send(r, "stop", "");
      return r;
    })();
  }
  cancelRun(i: string) {
    const r = this.getRun(i);
    if (!isActive(r)) throw new Conflict("This run is already over");
    return this.db.transaction(() => {
      this.drop(i);
      if (r.thread && r.state !== "watching") this.send(r, "stop", "");
      for (const q of this.unanswered(i)) this.put("questions", { ...q, answer: "(cancelled)" } as Question);
      return this.updateRun(i, { state: "cancelled" });
    })();
  }
  /** Nothing in the queue for this run is wanted any more, except what ends it. */
  private drop(i: string) {
    this.db
      .query("DELETE FROM outbox WHERE json_extract(json, '$.run') = ? AND json_extract(json, '$.type') IN ('say', 'wake', 'assign')")
      .run(i);
  }
  runs = () => this.all<Run>("runs");
  activeRuns = () => this.where<Run>("runs", isOpen("runs"));
  onThread = (thread: string) => this.where<Run>("runs", `${field("thread")} = ?`, thread);
  /** Those of these runs that have no pull request yet. The plus keeps SQLite from going through all that have none. */
  withoutPull = (ids: string[]) =>
    this.where<Run>("runs", `id IN (SELECT value FROM json_each(?)) AND +${field("pr")} IS NULL`, JSON.stringify(ids));
  /** All runs on threads with unsettled work whose closure we know about. */
  unsettled() {
    const targets = this.db.query(`SELECT DISTINCT ${THREAD_TARGET} AS key FROM runs WHERE ${UNSETTLED}`).all() as { key: Key }[];
    const closed = targets
      .map((t) => t.key)
      .filter((key) => {
        const state = this.githubState(key);
        return state === "CLOSED" || state === "MERGED";
      });
    if (!closed.length) return [];
    return this.where<Run>(
      "runs",
      `${field("thread")} IN (SELECT ${field("thread")} FROM runs WHERE ${UNSETTLED} AND ${THREAD_TARGET} IN (SELECT value FROM json_each(?)))`,
      JSON.stringify(closed),
    );
  }

  /** An agent has finished, for good or for now: with a pull request to follow, Lines keeps watching. */
  report(
    i: string,
    p: { summary: string; links?: Run["links"]; failed?: boolean; finished?: boolean; pr?: Key | null; pushed?: string },
  ): Run {
    const r = this.getRun(i);
    const on = !!r.follow && !p.failed && !p.finished;
    const ended = now();
    // A round that the dispatcher hasn't begun to send is still to come, so this report is about something else.
    const ahead = this.outbox().some((x) => x.run === i && x.type === "wake" && !x.tried);
    // It was woken because these went in first, and now it's done with that.
    const landed = p.failed || ahead ? [] : (r.follow?.landed ?? []);
    if (landed.length)
      for (const o of this.orders())
        if (o.next === r.pr && landed.includes(o.first) && !o.checked) this.put("orders", { ...o, checked: ended } as MergeOrder);
    const done = this.updateRun(i, {
      state: p.failed ? "failed" : !on ? "reported" : ahead ? "working" : "watching",
      summary: p.summary,
      error: p.failed ? p.summary : null,
      links: p.links ?? r.links,
      pr: r.pr ?? p.pr ?? null,
      seen: false,
      ended,
      reviewRound: undefined,
      pushed: p.failed ? r.pushed : pushedBy(r, ended, p.pushed),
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
    // One that has reported has a thread, also if Lines doesn't know it. A second agent would start from nothing.
    const started = !!r.thread || !!r.ended;
    this.db.transaction(() => {
      if (started) this.send(r, "wake", text, r.follow);
      this.updateRun(i, {
        notBefore: null,
        ...(r.thread ? {} : { tries: 0 }),
        follow,
        woken: now(),
        reviewRound: undefined,
        ...(started ? { state: "working" as const } : { state: "queued" as const, brief: text, was: { brief: r.brief, follow: r.follow } }),
      });
    })();
  }
  /** What a wake says went in first, and the agent didn't know before. */
  private told = (r: Run, was?: Follow | null) => (r.follow?.landed ?? []).filter((k) => !was?.landed?.includes(k));
  /**
   * The user can ignore an order, and an agent can take it back, before the dispatcher begins to send what it led to. Then nothing
   * went in "first". The agent goes back to how it was, and whatever else is new makes another round.
   */
  withdrawWakes() {
    const wakes = this.outbox().flatMap((x) =>
      x.type === "wake" && !x.tried && x.was ? [{ r: this.getRun(x.run), was: { follow: x.was }, x }] : [],
    );
    const launches = this.activeRuns().flatMap((r) =>
      r.state === "queued" && !r.thread && !r.tried && r.was ? [{ r, was: r.was, x: undefined }] : [],
    );
    const list = [...wakes, ...launches].filter(
      ({ r, was }) => ["queued", "working", "watching"].includes(r.state) && this.told(r, was.follow).length,
    );
    if (!list.length) return;
    const m = this.model();
    for (const { r, was, x } of list) {
      const p = r.pr ? m.pull(r.pr) : undefined;
      const landed = p && m.turn(p).landed.map((q) => q.key);
      if (!landed || this.told(r, was.follow).every((k) => landed.includes(k))) continue;
      this.db.transaction(() => {
        if (x) this.sent(x.id);
        const follow = was.follow && { ...was.follow, nudge: r.follow?.nudge ?? was.follow.nudge };
        this.updateRun(r.id, { ...was, state: "watching", follow, was: undefined });
      })();
    }
  }
  /** This wake never arrived, so a report since then can't have been about what it says went in first. */
  private uncheck(x: Outgoing) {
    if (x.type !== "wake" || !x.tried) return;
    const r = this.getRun(x.run);
    const told = this.told(r, x.was);
    for (const o of this.orders())
      if (o.next === r.pr && told.includes(o.first) && o.checked && o.checked >= x.tried)
        this.put("orders", { ...o, checked: undefined } as MergeOrder);
  }
  /** The agent was busy with something else, or it didn't work and is worth another try. */
  notNow(o: string, at = Date.now(), error?: string) {
    const x = this.outbox().find((e) => e.id === o);
    // Dropped while the dispatcher had it. The jobs behind it still have to be done.
    if (!x) return;
    this.sent(o);
    this.uncheck(x);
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
  private unanswered = (run: string) => this.where<Question>("questions", `${isOpen("questions")} AND ${field("run")} = ?`, run);
  hasQuestion = (run: string) =>
    !!this.db.query(`SELECT 1 FROM questions WHERE ${isOpen("questions")} AND ${field("run")} = ? LIMIT 1`).get(run);
  answer(i: string, text: string): Question {
    const q = this.getQuestion(i);
    if (q.answer) throw new Conflict("This question already has an answer");
    const done = { ...q, answer: text };
    const r = this.getRun(q.run);
    this.db.transaction(() => {
      this.put("questions", done);
      if (r.state !== "cancelled")
        this.send(r, "say", `Answer to your question in Lines.\n\nYou asked: ${q.text}\nAnswer: ${text}\n\nCarry on with the task.`);
      // Somebody waits for the thread now, so the dispatcher looks for it again at once.
      if (!r.thread) this.mark(r.id, { tries: 0, notBefore: null });
      if (r.state === "question" && !this.hasQuestion(r.id)) this.updateRun(r.id, { state: "working" });
      else this.changed();
    })();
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
    if (r.thread && (type === "say" || type === "wake")) {
      for (const x of this.outbox()) if (x.type === "settle" && x.thread === r.thread) this.sent(x.id);
      for (const x of this.onThread(r.thread)) if (x.settled) this.mark(x.id, { settled: null });
    }
    this.put("outbox", { id: id("o"), run: r.id, thread: r.thread, type, text, was } as Outgoing);
  }
  outbox = () => this.all<Outgoing>("outbox").reverse();
  sent(i: string) {
    this.db.query("DELETE FROM outbox WHERE id=?").run(i);
  }
}
