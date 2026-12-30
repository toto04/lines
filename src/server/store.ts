/**
 * Everything Lines remembers: a copy of GitHub, plus what only lives here. The store itself only gives out what everybody may
 * see. What belongs to somebody is behind `as()`, see person.ts.
 */
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { finder, type Org, orgOf } from "../shared/org";
import type { Key, Member, MergeOrder, PlanSetup, Task, World } from "../shared/types";
import { afterIn, derive, reviewers } from "./derive";
import { createIndexes, createTables, Docs, newId, now, type Shared } from "./docs";
import { Sessions } from "./door";
import { Conflict, NotFound } from "./errors";
import { type Layout, NO_LAYOUT } from "./layout";
import { LinkCodes } from "./link-codes";
import { BOX_TABLES, Person } from "./person";
import { links, type Raw, rawKey, tidy } from "./raw";
import { Tokens } from "./tokens";
import { upgrade } from "./upgrade";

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
  upgrade(db, path, { org: "", me: "" }, { tables: () => createTables(db), settle: () => createIndexes(db) });
  return { kv: kvOf(db), close: () => db.close() };
}

/** `left`: they aren't in the organization any more. `removed`: an admin did it. */
export type Out = "left" | "removed";
export interface Account {
  id: string;
  login: string;
  /** 0 or 1. */
  admin: number;
  created: string;
  /** Their number on GitHub, which stays when the login changes. null: GitHub hasn't said it yet. */
  github: number | null;
  /** Why they can't use Lines any more. */
  out: Out | null;
}
/** Somebody on GitHub, as GitHub itself says. */
export interface Someone {
  id: number;
  login: string;
}
const ACCOUNTS = "SELECT id, login, admin, created, github, out FROM users ORDER BY created, rowid";
const sameLogin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export class Store {
  readonly db: Database;
  private kv: Kv;
  private raws = new Map<Key, Raw>();
  private stamps = new Map<string, string>();
  private linked = new Map<string, string>();
  private shared: Docs<Shared>;
  private accounts = new Map<string, Account>();
  private persons = new Map<string, Person>();
  readonly sessions: Sessions;
  readonly tokens: Tokens;
  readonly linkCodes = new LinkCodes();
  /** Who may set agents in motion, and can be asked for a review: see `Talk`. */
  private people: string[] = [];
  private derived: (ReturnType<typeof derive> & ReturnType<typeof reviewers> & { tied: Set<Key> }) | null = null;
  /** Goes up with every change to what everybody shares. */
  version = Date.now();
  /** After a restart the clock can be behind, so the same version could come up again with other data. */
  readonly boot = crypto.randomUUID();
  sync: World["sync"] = { at: null, error: null, busy: false };

  readonly org: Org;
  /** Whose Lines this was first. The tokens in the settings are theirs, until every box and widget has its own. */
  readonly first: Person;

  /** The settings only have to be there the first time. After that the database knows. */
  constructor(path: string, settings: { org?: string; me?: string } = {}) {
    this.db = openFile(path);
    this.kv = kvOf(this.db);
    this.shared = new Docs<Shared>(this.db, null);
    this.sessions = new Sessions(this.db);
    this.tokens = new Tokens(this.db);
    // All of it or nothing: a start with a wrong setting must not leave that setting in the file.
    const { org, me } = upgrade(
      this.db,
      path,
      { org: settings.org ?? "", me: settings.me ?? "" },
      {
        tables: () => createTables(this.db),
        settle: () => {
          createIndexes(this.db);
          return { org: this.about(settings.org), me: this.whose(settings.me) };
        },
      },
    );
    // Only now, because this changes the file too, and one from a newer Lines has to stay as it is.
    this.db.run("PRAGMA journal_mode=WAL");
    this.org = orgOf(org);
    for (const u of this.db.query(ACCOUNTS).all() as Account[]) this.add(u);
    this.first = this.as(me);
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
  /**
   * The id of the first person. Another login in the settings is still the same person: people can change it on GitHub. Once
   * their number is known, GitHub is the one that says so, and the settings can't make somebody else out of them.
   */
  private whose(asked = ""): string {
    const all = this.db.query(ACCOUNTS).all() as Account[];
    const known = all.find((x) => x.id === this.get("first"));
    if (known?.github) return known.id;
    const login = asked || this.get("me");
    if (!login) throw new Error("LINES_ME is not set. It's your GitHub login: Lines shows what waits for that person.");
    const u = all.find((x) => sameLogin(x.login, login)) ?? all[0] ?? this.insert(login, true);
    this.set("first", u.id);
    this.set("me", login);
    if (u.login !== login) this.rename(u, login);
    return u.id;
  }
  /** To-dos, orders and the team name people by their login, as GitHub does. */
  private rename(u: Account, login: string) {
    // Somebody else had this login before and has another one now, which Lines doesn't know yet.
    const before = (this.db.query(ACCOUNTS).all() as Account[]).find((x) => x.id !== u.id && sameLogin(x.login, login));
    if (before) this.rename(this.accounts.get(before.id) ?? before, `${before.login}-${before.github ?? before.id}`);
    const was = u.login;
    const now = (x: string) => (x === was ? login : x);
    this.db.query("UPDATE users SET login=? WHERE id=?").run(login, u.id);
    u.login = login;
    if (this.get("first") === u.id) this.set("me", login);
    const team = this.get("team");
    if (team) this.setTeam((JSON.parse(team) as string[]).map(now));
    for (const t of this.shared.where<Task>("tasks", "TRUE"))
      this.shared.put("tasks", {
        ...t,
        by: now(t.by),
        assignee: t.assignee && now(t.assignee),
        ...(t.also ? { also: t.also.map(now) } : {}),
      } as Task);
    for (const o of this.shared.where<MergeOrder>("orders", "TRUE"))
      if (o.ignored) this.shared.put("orders", { ...o, ignored: now(o.ignored) } as MergeOrder);
    this.db
      .query("UPDATE settings SET json=json_set(json,'$.login',?1) WHERE name='reviewer' AND json_extract(json,'$.login')=?2")
      .run(login, was);
  }

  /* People */
  private insert(login: string, admin: boolean): Account {
    const u: Account = { id: newId("u"), login, admin: Number(admin), created: now(), github: null, out: null };
    this.db.query("INSERT INTO users(id,login,admin,created) VALUES(?,?,?,?)").run(u.id, u.login, u.admin, u.created);
    return u;
  }
  private add(u: Account): Person {
    const p = new Person(this, this.db, u);
    this.accounts.set(u.id, u);
    this.persons.set(u.id, p);
    return p;
  }
  /** All of it is changed or nothing, also what is kept in memory. */
  private together<T>(work: () => T): T {
    const before = new Map([...this.accounts.values()].map((u) => [u, { ...u }]));
    const people = this.people;
    try {
      return this.db.transaction(work)();
    } catch (e) {
      for (const u of this.accounts.values()) {
        const was = before.get(u);
        if (was) Object.assign(u, was);
        else {
          this.accounts.delete(u.id);
          this.persons.delete(u.id);
        }
      }
      this.people = people;
      this.derived = null;
      throw e;
    }
  }
  /** Gives somebody an account. */
  addUser(login: string, admin = false): Person {
    const p = this.add(this.insert(login, admin));
    this.changed();
    return p;
  }
  /**
   * Somebody has signed in. `trusted`: they also have a code from the server, so they run it, and nothing can keep them out.
   * null: an admin has removed them.
   */
  arrive({ id, login }: Someone, trusted: boolean): Person | null {
    const all = [...this.accounts.values()];
    // Only the first person can be here without a number, until GitHub has been asked for it: see `checkMembers`.
    const known = all.find((x) => x.github === id) ?? all.find((x) => x.github === null && sameLogin(x.login, login));
    if (known?.out === "removed" && !trusted) return null;
    this.together(() => {
      let u = known;
      if (!u) {
        // Under a name that nobody else can have, because somebody may still have this one here.
        u = this.insert(`new-${id}`, false);
        this.add(u);
      }
      if (u.login !== login) this.rename(u, login);
      if (u.out) this.tokens.revokeAll(u.id);
      const now = { github: id, out: null, admin: trusted ? 1 : u.admin };
      this.db.query("UPDATE users SET github=?, out=NULL, admin=? WHERE id=?").run(now.github, now.admin, u.id);
      Object.assign(u, now);
    });
    this.changed();
    return this.persons.get([...this.accounts.values()].find((x) => x.github === id)?.id ?? "") ?? null;
  }
  /** GitHub has another login for them now. */
  renamed(id: string, login: string) {
    const u = this.accounts.get(id);
    if (!u || u.login === login) return;
    this.together(() => this.rename(u, login));
    this.changed();
  }
  /**
   * They can't use Lines any more: nobody is signed in as them, their tokens open nothing, their box gets nothing, and
   * what their agents were on is free.
   * Whom an admin removes isn't one any more either, also if they get back in.
   */
  leave(id: string, out: Out) {
    const u = this.accounts.get(id);
    // Whom an admin has removed stays removed, also after they leave.
    if (!u || u.out === "removed" || u.out === out) return;
    const admin = out === "removed" ? 0 : u.admin;
    this.together(() => {
      Object.assign(u, { out, admin });
      this.db.query("UPDATE users SET out=?, admin=? WHERE id=?").run(out, admin, id);
      this.sessions.endAll(id);
      this.tokens.revokeAll(id);
      this.linkCodes.end(id);
      this.persons.get(id)?.stopAll();
      // Nothing may start by itself if they come back one day, so the settings go too.
      for (const t of [...BOX_TABLES, "settings"]) this.db.query(`DELETE FROM ${t} WHERE owner=?`).run(id);
    });
    this.changed();
  }
  /** What an admin may change about somebody else. Never about themselves, so there is always one left. */
  change(by: Person, id: string, p: { admin?: boolean; out?: boolean }) {
    const u = this.accounts.get(id);
    if (!u) throw new NotFound("There is no such account");
    if (!by.admin || by.out) throw new Conflict("Only an admin can do that");
    if (id === by.id) throw new Conflict("Another admin has to do that for you");
    if (p.admin && (p.out ?? !!u.out)) throw new Conflict(`${u.login} can't use Lines`);
    if (p.out) this.leave(id, "removed");
    else if (p.out === false && u.out) {
      this.together(() => {
        // One can be left: made while they were leaving, or from when an older Lines ran that doesn't know tokens.
        this.tokens.revokeAll(id);
        this.db.query("UPDATE users SET out=NULL WHERE id=?").run(id);
        u.out = null;
      });
    }
    if (p.admin !== undefined) {
      this.db.query("UPDATE users SET admin=? WHERE id=?").run(Number(p.admin), id);
      u.admin = Number(p.admin);
    }
    this.changed();
  }
  /** Who has an account, for admins. When somebody was here last is nobody else's business. */
  members = (): Member[] =>
    [...this.accounts.values()].map(({ id, login, admin, created, out }) => ({ id, login, admin: !!admin, created, out }));
  /** Whose number GitHub hasn't said yet. */
  unknown = () => [...this.accounts.values()].filter((u) => u.github === null && !u.out).map(({ id, login }) => ({ id, login }));
  /** GitHub says that this is their number. */
  known(id: string, github: number) {
    const all = [...this.accounts.values()];
    const u = all.find((x) => x.id === id);
    if (!u || u.github !== null || all.some((x) => x.github === github)) return;
    this.db.query("UPDATE users SET github=? WHERE id=?").run(github, id);
    u.github = github;
  }
  /** Those that GitHub can be asked about. */
  signedUp = () => [...this.accounts.values()].flatMap((u) => (u.github && !u.out ? [{ id: u.id, login: u.login, github: u.github }] : []));
  /** All that somebody may see and do. There is one for each person, by the id of their account. */
  as(id: string): Person {
    const p = this.persons.get(id);
    if (!p) throw new NotFound("There is no such account");
    return p;
  }
  everybody = () => [...this.persons.values()];
  /**
   * The first person counts as the team, also when GitHub doesn't list them. Nobody else does: the team can wake everybody's
   * agents, and an account here doesn't say that GitHub trusts somebody.
   */
  private withFirst = (team: string[]) => [...new Set([...team, ...(this.first && !this.first.out ? [this.first.login] : [])])];

  get = (k: string) => this.kv.get(k);
  set = (k: string, v: string) => this.kv.set(k, v);
  /** Something that everybody sees is different. */
  changed() {
    this.version++;
    for (const p of this.persons.values()) p.hear();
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
    const nextTeam = full?.team.length ? this.withFirst(full.team) : this.people;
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
    const people = this.withFirst(team);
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
  private tied(tasks: Task[], orders: MergeOrder[]): Set<Key> {
    const known = finder(this.raws);
    const l = tasks.flatMap((t) => (t.state === "done" ? [] : [...t.gates, ...(t.after ?? afterIn(this.org, t, known))]));
    for (const o of orders) l.push(o.first, o.next);
    return new Set(l.filter((k) => this.githubState(k) === "OPEN"));
  }
  /** The work on GitHub, as these to-dos and orders leave it. */
  work(tasks: Task[], orders: MergeOrder[]) {
    const tied = this.tied(tasks, orders);
    if (!this.derived || [...tied].some((k) => !this.derived?.tied.has(k))) {
      const raws = [...this.raws.values()];
      const { org, team, layout } = this;
      this.derived = { ...derive(raws, { org, team, layout, saved: this.setups(), tied }), ...reviewers(raws, team), tied };
    }
    return this.derived;
  }

  /* How plans look */
  private get layout(): Layout {
    return JSON.parse(this.get("layout") ?? "null") ?? NO_LAYOUT;
  }
  setups = () => this.shared.all<PlanSetup>("plans").reverse();
  setPlan(i: string, root: Key | null, p: Partial<Pick<PlanSetup, "name" | "code" | "color" | "scopes" | "also">>) {
    const old = this.setups().find((s) => s.id === i);
    this.shared.put("plans", { created: now(), ...old, ...p, id: i, root, updated: now() } as PlanSetup);
    this.derived = null;
    this.changed();
  }
  /** Back to what GitHub and the layout say. */
  resetPlan(i: string) {
    this.shared.delete("plans", "id = ?", i);
    this.derived = null;
    this.changed();
  }
}
