/**
 * The small documents that always load together: one table for each kind, stored as JSON. Some are everybody's. The others
 * belong to one person, and `Docs` only reaches them in that person's name.
 */
import type { Database } from "bun:sqlite";
import { ACTIVE } from "../shared/logic";
import { NotFound } from "./errors";

export const SHARED = ["tasks", "plans", "orders"] as const;
export const OWNED = ["runs", "questions", "notes", "outbox"] as const;
export type Shared = (typeof SHARED)[number];
export type Owned = (typeof OWNED)[number];

export const now = () => new Date().toISOString();
export const newId = (p: string) => p + crypto.randomUUID().replaceAll("-", "").slice(0, 10);

/** A field of a stored document, for SQL. */
export const field = (name: string) => `json_extract(json,'$.${name}')`;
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
export const isOpen = (table: Shared | Owned) => `NOT coalesce(${OVER[table] ?? "FALSE"},0)`;
/** Runs whose thread may have to be settled one day: they are about something on GitHub, not about a to-do or nothing. */
export const THREAD_TARGET = `coalesce(${field("pr")},${field("on")})`;
export const UNSETTLED = `${field("thread")} <> '' AND coalesce(${field("settled")},'') = '' AND ${THREAD_TARGET} LIKE '%#%'`;
/** Runs that the box is asked about each time: did the thread start, did the command go out. */
export const NO_THREAD = `${field("thread")} IS NULL`;
export const UNSURE = `${field("state")} = 'failed' AND ${field("unsure")} = 1`;
/**
 * They let SQLite find the few documents that matter without reading the others. An index helps only while its condition is
 * the one in the query, so give it a new name if that changes. `owner` comes first only where all that somebody has is read
 * in order. An issue, a pull request or a thread says more than that.
 */
const INDEXES = {
  tasks_open: `tasks(created) WHERE ${isOpen("tasks")}`,
  tasks_over: `tasks(created) WHERE ${OVER.tasks}`,
  runs_active: `runs(owner, created) WHERE ${isOpen("runs")}`,
  runs_inactive: `runs(owner, created) WHERE ${OVER.runs}`,
  questions_answered: `questions(owner, created) WHERE ${OVER.questions}`,
  notes_created: "notes(owner, created)",
  notes_on: `notes(${field("on")})`,
  notes_run: `notes(${field("run")})`,
  questions_unanswered_run: `questions(${field("run")}) WHERE ${isOpen("questions")}`,
  runs_on: `runs(${field("on")})`,
  runs_pr: `runs(${field("pr")})`,
  runs_no_thread: `runs(owner, created) WHERE ${NO_THREAD}`,
  runs_unsure: `runs(owner, created) WHERE ${UNSURE}`,
  outbox_created: "outbox(owner, created)",
  runs_thread: `runs(${field("thread")})`,
  runs_unsettled_target: `runs(${THREAD_TARGET}, ${field("thread")}) WHERE ${UNSETTLED}`,
};

/** Creates what is missing. A table from an earlier Lines stays as it is, until upgrade.ts brings it up to date. */
export function createTables(db: Database) {
  db.run("CREATE TABLE IF NOT EXISTS gh(key TEXT PRIMARY KEY, json TEXT NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  // `github`: the number of their account there, once they have signed in. `out`: why they can't use Lines any more.
  db.run(
    "CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, login TEXT NOT NULL UNIQUE COLLATE NOCASE, admin INTEGER NOT NULL, created TEXT NOT NULL, lastSeen TEXT, awaySince TEXT, github INTEGER, out TEXT)",
  );
  db.run("CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, owner TEXT NOT NULL, created TEXT NOT NULL, until TEXT NOT NULL)");
  // `used`: when it last opened something, give or take a minute.
  db.run(
    "CREATE TABLE IF NOT EXISTS tokens(id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, created TEXT NOT NULL, used TEXT)",
  );
  // One for each person. `at`: when it last asked for work.
  db.run("CREATE TABLE IF NOT EXISTS boxes(owner TEXT PRIMARY KEY, name TEXT, version TEXT, at TEXT)");
  // Which repos it said it has: a list of names. It isn't in here before it has said that, or if it's too old to.
  db.run("CREATE TABLE IF NOT EXISTS box_repos(owner TEXT PRIMARY KEY, json TEXT NOT NULL)");
  // What its owner calls it, if that isn't what it calls itself.
  db.run("CREATE TABLE IF NOT EXISTS box_names(owner TEXT PRIMARY KEY, name TEXT NOT NULL)");
  // One that uses the token in the settings isn't in here.
  db.run("CREATE TABLE IF NOT EXISTS box_tokens(owner TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, created TEXT NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS mine(owner TEXT NOT NULL, key TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(owner, key))");
  // What somebody has chosen on their own page. Without a row, it's as it was before there was a choice.
  db.run("CREATE TABLE IF NOT EXISTS settings(owner TEXT NOT NULL, name TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY(owner, name))");
  for (const t of SHARED) db.run(`CREATE TABLE IF NOT EXISTS ${t}(id TEXT PRIMARY KEY, created TEXT NOT NULL, json TEXT NOT NULL)`);
  for (const t of OWNED)
    db.run(`CREATE TABLE IF NOT EXISTS ${t}(id TEXT PRIMARY KEY, owner TEXT NOT NULL, created TEXT NOT NULL, json TEXT NOT NULL)`);
}
/** Only once the tables are up to date: they name columns that an older one doesn't have. */
export function createIndexes(db: Database) {
  for (const [name, on] of Object.entries(INDEXES)) db.run(`CREATE INDEX IF NOT EXISTS ${name} ON ${on}`);
  // One person on GitHub never gets two accounts.
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS users_github ON users(github)");
}

interface Doc {
  id: string;
  created?: string;
}
export class Docs<T extends Shared | Owned> {
  /** `owner`: whose they are. null for what everybody shares. */
  constructor(
    private db: Database,
    private owner: T extends Owned ? string : null,
  ) {}
  /** Ends every condition. `n`: the number of its value, which comes last. */
  private own = (n: number, column = "owner") => (this.owner === null ? "" : ` AND ${column} = ?${n}`);
  private get who(): string[] {
    return this.owner === null ? [] : [this.owner];
  }

  put(table: T, o: Doc) {
    const row = [o.id, o.created ?? now(), JSON.stringify(o)];
    if (this.owner === null)
      this.db
        .query(`INSERT INTO ${table}(id,created,json) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json`)
        .run(...(row as [string, string, string]));
    else
      this.db
        .query(
          `INSERT INTO ${table}(id,created,json,owner) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json WHERE owner=excluded.owner`,
        )
        .run(...(row as [string, string, string]), this.owner);
  }
  /** Newest first. */
  where<D>(table: T, where: string, ...values: (string | number)[]): D[] {
    return this.read(table, `(${where})${this.own(values.length + 1)}`, values);
  }
  /**
   * Everything that isn't over, the newest `limit` of what is, and what `also` asks for. Its values start at ?2.
   * UNION ALL, because SQLite sorts for a plain UNION, and then it reads the whole table instead of the index. The plus keeps
   * it from going through all that somebody has to find what `also` names.
   */
  all<D>(table: T, limit = 500, also?: string, ...values: string[]): D[] {
    const over = OVER[table] ?? "FALSE";
    const n = values.length + 2;
    return this.read(
      table,
      `rowid IN (
        SELECT rowid FROM ${table} WHERE ${isOpen(table)}${this.own(n)}
        UNION ALL SELECT * FROM (SELECT rowid FROM ${table} WHERE ${over}${this.own(n)} ORDER BY created DESC, rowid DESC LIMIT ?1)
        ${also ? `UNION ALL SELECT rowid FROM ${table} WHERE (${also})${this.own(n, "+owner")}` : ""})`,
      [limit, ...values],
    );
  }
  private read<D>(table: T, where: string, values: (string | number)[]): D[] {
    const rows = this.db.query(`SELECT json FROM ${table} WHERE ${where} ORDER BY created DESC, rowid DESC`).all(...values, ...this.who);
    return (rows as { json: string }[]).map((r) => JSON.parse(r.json) as D);
  }
  /** Which of these there are. */
  among(table: T, ids: string[]): Set<string> {
    const sql = `SELECT id FROM ${table} WHERE id IN (SELECT value FROM json_each(?1))${this.own(2, "+owner")}`;
    return new Set((this.db.query(sql).all(JSON.stringify(ids), ...this.who) as { id: string }[]).map((r) => r.id));
  }
  maybe<D>(table: T, id: string): D | undefined {
    const r = this.db.query(`SELECT json FROM ${table} WHERE id=?1${this.own(2)}`).get(id, ...this.who) as { json: string } | null;
    return r ? (JSON.parse(r.json) as D) : undefined;
  }
  /** Somebody else's answers like one that never existed. */
  one<D>(table: T, id: string): D {
    const d = this.maybe<D>(table, id);
    if (!d) throw new NotFound(`There is no "${id}" in ${table}`);
    return d;
  }
  delete(table: T, where: string, ...values: string[]) {
    this.db.query(`DELETE FROM ${table} WHERE (${where})${this.own(values.length + 1)}`).run(...values, ...this.who);
  }
}
