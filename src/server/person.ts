/**
 * What belongs to one person: their runs, questions and notes, the queue for their box, and the world as they see it. This is
 * the only way to any of it. Whoever gets a `Person` can't reach anybody else, so the page's API, the MCP server, the
 * dispatcher's poll and what runs every minute all work with one of these and never with the store.
 */
import type { Database } from "bun:sqlite";
import type { Observation } from "../dispatcher/dispatch";
import { BOX_VERSION } from "../shared/box";
import { agentsOf, connected, hasAgent, isActive, isFirst, Model, neverStarted, pushedBy, uniq } from "../shared/logic";
import { atStart, finder, MACHINE } from "../shared/org";
import type {
  AccountInfo,
  AutoReviews,
  Busy,
  DefaultReviewer,
  Follow,
  Item,
  Key,
  MergeOrder,
  Note,
  Question,
  Run,
  RunKind,
  Task,
  TokenKind,
  World,
} from "../shared/types";
import { afterIn } from "./derive";
import { Docs, field, isOpen, NO_THREAD, newId, now, type Owned, type Shared, THREAD_TARGET, UNSETTLED, UNSURE } from "./docs";
import { Conflict, NotFound } from "./errors";
import { choose, type ReviewSetting } from "./reviews";
import type { Account, Store } from "./store";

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
/** Says which repos it has. What one said before somebody went back to an older version isn't true for long. */
export const DISPATCHER_REPOS = 8;
/** Asks the default reviewer: it makes sure that nobody was asked and nobody has reviewed. */
export const DISPATCHER_FIRST_REVIEW = 9;
/** A dispatcher that can't check a recorded message may hold it for this long. */
export const DELIVERY_WAIT = 6 * 36e5;
/** What the user allowed an agent while a message was on its way. If the message is taken back, the agent doesn't know yet. */
const allowed = (is: Follow | null, was: Follow) =>
  is?.goOn &&
  Object.fromEntries(Object.entries(is.goOn).map(([url, g]) => [url, was.goOn?.[url]?.at === g.at ? was.goOn[url] : { at: g.at }]));
const BUSY_WAIT = 5 * 60_000;
const LONGEST_WAIT = 6 * 36e5;
/** An attempt whose outcome isn't known yet is worth another look after this. */
const LOOK_AGAIN = 30_000;
/** So many looks for the thread of an agent that has a message to get, over a quarter of an hour. */
const FINDS = 5;
/** An assignment is worth a day of trying: GitHub can be down, or out of points for this hour. */
const TRIES = 8;
const AWAY_AFTER = 45 * 60_000;
/** A name fit for a sentence. */
const BOX = /^[\p{L}\d][\p{L}\d ._’'-]{0,39}$/u;
/** What Lines knows about somebody's machine. It goes when the machine does. */
export const BOX_TABLES = ["boxes", "box_repos", "box_names"];
const CANT_READ = "Lines can’t read GitHub right now. An admin can see why.";
/** What the dispatcher does on GitHub by itself, where other people see it. */
export const isCommand = (r: Pick<Run, "kind">) => r.kind === "ask-review" || r.kind === "rabbit-trigger";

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

export class Person {
  private own: Docs<Owned>;
  private shared: Docs<Shared>;
  private listeners = new Set<() => void>();
  private pages = new Set<() => void>();
  /** Counts what only this person sees change. */
  private changes = 0;
  /** What this person's agents were on after the last change. */
  private shown: Busy[];

  constructor(
    private store: Store,
    private db: Database,
    /** Only the store changes it. */
    private account: Readonly<Account>,
  ) {
    this.own = new Docs<Owned>(db, account.id);
    this.shared = new Docs<Shared>(db, null);
    this.shown = this.busy();
  }

  /** Stays the same when the login changes. */
  get id() {
    return this.account.id;
  }
  /** On GitHub. */
  get login() {
    return this.account.login;
  }
  /** Their number there. */
  get github() {
    return this.account.github;
  }
  get admin() {
    return !!this.account.admin;
  }
  /** Why they can't use Lines any more. */
  get out() {
    return this.account.out;
  }

  /* What everybody shares */
  get org() {
    return this.store.org;
  }
  get sync() {
    return this.store.sync;
  }
  githubState = (k: Key) => this.store.githubState(k);
  raw = (k: Key) => this.store.raw(k);
  finder = () => this.store.finder();
  setPlan: Store["setPlan"] = (...a) => this.store.setPlan(...a);
  resetPlan: Store["resetPlan"] = (...a) => this.store.resetPlan(...a);

  /* Their tokens */
  tokens = () => this.store.tokens.of(this.id);
  /** The token itself. Nobody can read it again after this. */
  makeToken(kind: TokenKind, name: string): string {
    const token = this.store.tokens.make(this.id, kind, name);
    this.tell();
    return token;
  }
  revokeToken(id: string) {
    if (!this.store.tokens.revoke(this.id, id)) throw new NotFound(`There is no token ${id}`);
    this.tell();
  }

  /* What they have chosen */
  private setting<T>(name: string): T | null {
    const r = this.db.query("SELECT json FROM settings WHERE owner=? AND name=?").get(this.id, name) as { json: string } | null;
    return r && (JSON.parse(r.json) as T);
  }
  private set(name: string, value: object | null) {
    if (value)
      this.db
        .query("INSERT INTO settings(owner,name,json) VALUES(?,?,?) ON CONFLICT(owner,name) DO UPDATE SET json=excluded.json")
        .run(this.id, name, JSON.stringify(value));
    else this.db.query("DELETE FROM settings WHERE owner=? AND name=?").run(this.id, name);
  }
  /** Automatic reviews, and what they have started already. null: off. */
  get reviews() {
    return this.setting<ReviewSetting>("reviews");
  }
  chooseReviews(mode: AutoReviews) {
    this.set("reviews", choose(this.model(), this.reviews, mode, now()));
    this.tell();
  }
  /** Whom Lines asks to review their new pull requests. null: nobody. */
  get reviewer() {
    return this.setting<DefaultReviewer>("reviewer");
  }
  chooseReviewer(login: string | null) {
    const was = this.reviewer;
    if (login === (was?.login ?? null)) return;
    if (login === this.login) throw new Conflict("Nobody can review their own pull requests");
    if (login && !this.model().w.team.includes(login)) throw new Conflict(`${login} isn’t on the team`);
    // With somebody else, what was opened since the first choice still counts.
    this.set("reviewer", login ? { login, since: was?.since ?? now() } : null);
    this.tell();
  }
  /** All of it is saved or nothing: a review that starts without its mark would start again after a restart. */
  startReviews(setting: ReviewSetting | null, drops: Run[], runs: Parameters<Person["addRun"]>[0][]) {
    this.db.transaction(() => {
      if (JSON.stringify(setting) !== JSON.stringify(this.reviews)) this.set("reviews", setting);
      for (const r of drops) this.updateRun(r.id, { state: "cancelled", seen: true });
      for (const r of runs) {
        // This is the next try, so the one that couldn't start is no news any more.
        for (const x of this.runs()) if (x.on === r.on && neverStarted(x) && !x.seen) this.mark(x.id, { seen: true });
        this.addRun(r);
      }
    })();
  }

  /* Their box */
  /** A code for one more machine, or the first. */
  linkCode = () => this.store.linkCodes.make(this.id);
  /**
   * What their page and a new machine may know about the one they have. `since`: when it was linked, or null if it uses the
   * token in the settings.
   */
  get linked(): AccountInfo["machine"] {
    const since = this.store.tokens.linked(this.id);
    return since || this.machine?.at ? { name: this.called ?? this.machine?.name ?? null, at: this.polledAt(), since } : null;
  }
  /**
   * Another machine from now on, or the same one again. The token of the one before opens nothing any more, but what its
   * agents are on stays: if it's the same machine they go on, and if not, it says that it doesn't know their threads.
   */
  linkMachine(name: string): string {
    const token = this.db.transaction(() => {
      this.store.linkCodes.end(this.id);
      // The one before began to start these and never said how it went. Another one can't see its threads, and would start a
      // second agent. If it's the same machine, it looks for them (`lostThread`), and they go on.
      for (const r of this.activeRuns())
        if (r.state === "queued" && r.tried && !isCommand(r))
          this.updateRun(r.id, {
            state: "failed",
            unsure: true,
            error: `${atStart(this.box)} was starting this agent when a machine was linked. Look in T3 Code there before you start another.`,
            seen: false,
            tries: 0,
            notBefore: null,
          });
      // What its owner called the one before is no name for another one. If it's the same machine, it keeps it.
      const own = BOX.test(name) ? name : null;
      if (own !== (this.machine?.name ?? null)) this.db.query("DELETE FROM box_names WHERE owner=?").run(this.id);
      this.db.query("INSERT OR REPLACE INTO boxes(owner,name,version,at) VALUES(?,?,NULL,NULL)").run(this.id, own);
      this.db.query("DELETE FROM box_repos WHERE owner=?").run(this.id);
      return this.store.tokens.link(this.id);
    })();
    // Also for the one before, which may be waiting for work right now.
    this.changed();
    return token;
  }
  /** What they call their machine from now on. An empty name gives it back the one that it calls itself. */
  rename(name: string) {
    if (!this.linked) throw new NotFound("No machine is connected to your account");
    if (name && !BOX.test(name))
      throw new Conflict(
        "A name starts with a letter or a digit. It can have spaces, dots, hyphens, underscores and apostrophes too, and up to 40 characters.",
      );
    if (name) this.db.query("INSERT OR REPLACE INTO box_names(owner,name) VALUES(?,?)").run(this.id, name);
    else this.db.query("DELETE FROM box_names WHERE owner=?").run(this.id);
    this.tell();
  }
  /** Nothing of theirs runs any more, so what their agents were on is free. */
  disconnect(since: string) {
    const linked = this.store.tokens.linked(this.id);
    if (!linked) throw new NotFound("No machine is linked to your account");
    // `since` says which one they were looking at.
    if (linked !== since) throw new Conflict("Another machine was linked in the meantime");
    this.db.transaction(() => {
      this.store.linkCodes.end(this.id);
      this.stopAll();
      this.store.tokens.unlink(this.id);
      for (const t of BOX_TABLES) this.db.query(`DELETE FROM ${t} WHERE owner=?`).run(this.id);
    })();
    this.changed();
  }

  /* Who waits for news */
  onChange(f: () => void) {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }
  /** Everything an open page should read, also what isn't worth waking the dispatcher for. */
  onNews(f: () => void) {
    this.pages.add(f);
    return () => this.pages.delete(f);
  }
  /** Goes up with every change that this person can see. */
  private get version() {
    return this.store.version + this.changes;
  }
  /**
   * Names what `world()` returns now. The person is a part of it, or a browser could keep the world of whoever was signed in
   * before.
   */
  get tag() {
    return `${this.store.boot}-${this.id}-${this.version}`;
  }
  tell() {
    this.changes++;
    for (const f of this.pages) f();
  }
  private changed() {
    this.tell();
    for (const f of this.listeners) f();
    const [was, is] = [this.shown, this.busy()];
    if (JSON.stringify(was) === JSON.stringify(is)) return;
    this.shown = is;
    // Others don't even hear that something happened when it's about an item that they don't see.
    const tasks = this.shared.all<Task>("tasks");
    const open = this.openKeys(this.store.work(tasks, this.standing()).items, tasks);
    const seen = (l: Busy[]) => JSON.stringify(l.filter((b) => open.has(b.on)));
    if (seen(was) !== seen(is)) for (const p of this.others()) p.tell();
  }
  private others = () => this.store.everybody().filter((p) => p !== this);
  /** Something that everybody shares is different. */
  hear() {
    for (const f of [...this.pages, ...this.listeners]) f();
  }

  /**
   * All that others get to know about this person's agents: which item one is on, since when, and if a merge has to wait for
   * it. That is only said about this person's own pull requests: others can merge those. An item counts once,
   * however many there are, and the list is in the order of the items: that of the runs would say which one is new.
   */
  busy(): Busy[] {
    const since = new Map<Key, string>();
    // Newest first, so the oldest stays.
    for (const r of this.activeRuns()) if (hasAgent(r)) for (const k of [r.on, r.pr]) if (k) since.set(k, r.created);
    const holds = new Set(this.activeRuns().flatMap((r) => (r.pr && this.holds(r) ? r.pr : [])));
    return [...since]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([on, at]) => ({ on, who: this.login, since: at, ...(holds.has(on) ? { holds: true as const } : {}) }));
  }
  /** The same as `handled()` in `logic.ts` says to its owner about a merge: it has a turn, or gets one for what went in before. */
  private holds(r: Run): boolean {
    if (!r.pr || !hasAgent(r) || r.kind === "review" || this.raw(r.pr)?.author?.login !== this.login) return false;
    if (r.state !== "watching") return true;
    const f = r.follow;
    if (f?.as !== "author" || this.dispatcher < DISPATCHER) return false;
    return this.standing().some(
      (o) => o.next === r.pr && !o.ignored && !o.checked && !f.landed?.includes(o.first) && this.githubState(o.first) === "MERGED",
    );
  }
  /** Whose agents are on something, in words, or nothing. Unlike the page, this also knows about what is closed. */
  theirs = (k: Key) =>
    agentsOf(
      this.others()
        .filter((p) => p.busy().some((b) => b.on === k))
        .map((p) => p.login),
    );
  /** What the page has that isn't over. */
  private openKeys(items: Item[], tasks: Task[]) {
    const open = new Set(items.filter((i) => (i.type === "issue" ? i.open : i.state === "open")).map((i) => i.key));
    for (const t of tasks) if (t.state !== "done") open.add(`task:${t.id}`);
    return open;
  }

  /**
   * To-dos and orders are everybody's. Which run wrote them is only for the one whose run it is, and nobody needs to know at
   * what moment an agent reported that a pull request still fits.
   */
  private hideRuns(tasks: Task[], orders: MergeOrder[]) {
    const own = this.own.among("runs", [...tasks.flatMap((t) => t.run ?? []), ...orders.flatMap((o) => o.runs)]);
    return {
      tasks: tasks.map((t) => (t.run && !own.has(t.run) ? { ...t, run: null } : t)),
      orders: orders.map((o) => ({ ...o, ...(o.checked ? { checked: "yes" } : {}), runs: o.runs.filter((r) => own.has(r)) })),
    };
  }
  private asTask = (t: Task) => this.hideRuns([t], []).tasks[0] as Task;
  private asOrders = (l: MergeOrder[]) => this.hideRuns([], l).orders;

  world(): World {
    const saved = this.hideRuns(this.shared.all<Task>("tasks"), this.standing());
    const { plans, items, openRoots, team, reviewers } = this.store.work(saved.tasks, saved.orders);
    const planOf = new Map(items.map((i) => [i.key, i.plan]));
    const shown = finder(planOf);
    // A to-do moves along when the issue it comes from gets a plan.
    const tasks = saved.tasks.map((t) => ({
      ...t,
      plan: planOf.get(t.from ?? "") ?? t.plan,
      after: t.after ?? afterIn(this.org, t, shown),
    }));
    const questions = this.own.all<Question>("questions", 200);
    const open = this.openKeys(items, tasks);
    const unanswered = new Set(questions.filter((q) => !q.answer).map((q) => q.run));
    const about = JSON.stringify([...open]);
    const among = (name: string, n: number) => `${field(name)} IN (SELECT value FROM json_each(?${n}))`;
    const runs = this.own.all<Run>(
      "runs",
      100,
      `${among("on", 2)} OR ${among("pr", 2)} OR (id IN (SELECT value FROM json_each(?3)) AND ${field("state")} IS NOT 'cancelled')`,
      about,
      JSON.stringify([...unanswered]),
    );
    const needed = runs.filter(
      (r) => isActive(r) || (r.on && open.has(r.on)) || (r.pr && open.has(r.pr)) || (r.state !== "cancelled" && unanswered.has(r.id)),
    );
    const v = this.dispatcher;
    const linked = this.linked;
    return {
      org: this.org.name,
      box: this.box,
      me: this.login,
      admin: this.admin,
      now: now(),
      version: this.version,
      // What went wrong can name repos that Lines leaves out, so only admins get to read it.
      sync: { ...this.sync, error: this.sync.error && !this.admin ? CANT_READ : this.sync.error },
      dispatcher: {
        at: this.polledAt(),
        old: v < DISPATCHER,
        behind: v < DISPATCHER_TIDY,
        reviewEvidence: v >= DISPATCHER_REVIEW_EVIDENCE,
        firstReview: v >= DISPATCHER_FIRST_REVIEW,
        none: !linked,
        since: linked?.since ?? null,
        repos: linked && v >= DISPATCHER_REPOS ? this.repos : null,
        // One with the token in the settings isn't updated this way, and one that was just linked hasn't said what it runs.
        update: linked?.since && this.machine?.version && v < BOX_VERSION ? BOX_VERSION : null,
      },
      awaySince: this.away.since ?? new Date(Date.now() - 864e5).toISOString(),
      plans,
      items,
      openRoots,
      team,
      reviewer: this.reviewer,
      reviewers,
      tasks,
      orders: saved.orders.filter((o) => open.has(o.first) || open.has(o.next)),
      // What is still open needs its history: who gave an issue back, and who was asked for a review already.
      runs,
      // Only what is on the page: what an agent is on can also be in a repo that Lines leaves out.
      busy: this.others()
        .flatMap((p) => p.busy())
        .filter((b) => open.has(b.on)),
      questions,
      notes: this.own.all("notes", 300, `${among("on", 2)} OR ${among("run", 3)}`, about, JSON.stringify(needed.map((r) => r.id))),
      mine: Object.fromEntries(
        (this.db.query("SELECT key,text FROM mine WHERE owner=?").all(this.id) as { key: string; text: string }[]).map((r) => [
          r.key,
          r.text,
        ]),
      ),
    };
  }
  model = () => new Model(this.world());

  /* When they were here, and their box */
  private get away() {
    return this.db.query("SELECT lastSeen AS last, awaySince AS since FROM users WHERE id=?").get(this.id) as {
      last: string | null;
      since: string | null;
    };
  }
  /** The page says it is in front of you. After a long silence, everything since then counts as "while you were away". */
  seen(at = Date.now()) {
    const { last } = this.away;
    if (last && at - +new Date(last) > AWAY_AFTER) {
      this.db.query("UPDATE users SET awaySince=? WHERE id=?").run(last, this.id);
      this.tell();
    }
    this.db.query("UPDATE users SET lastSeen=? WHERE id=?").run(new Date(at).toISOString(), this.id);
  }
  private get machine() {
    return this.db.query("SELECT name, version, at FROM boxes WHERE owner=?").get(this.id) as {
      name: string | null;
      version: string | null;
      at: string | null;
    } | null;
  }
  /** The name that they gave their machine on the page. */
  private get called() {
    return (this.db.query("SELECT name FROM box_names WHERE owner=?").get(this.id) as { name: string } | null)?.name;
  }
  /** What people call the machine with the agents. */
  get box() {
    return this.called ?? this.machine?.name ?? MACHINE;
  }
  /** The version of its dispatcher. One that was just linked hasn't said it yet, and what is sent can wait for it. */
  get dispatcher() {
    const m = this.machine;
    return m && !m.at && !m.version ? DISPATCHER_ATTEMPTS : Number(m?.version ?? 1);
  }
  /**
   * The dispatcher asks for work. Pages read the world again when it's back or runs another version. Its own poll waits for
   * `onChange`, which stays silent here: the poll would end itself, and the next one would do the same.
   *
   * `name` is what the machine was told to call itself. Its hostname only fills in for that, and what its owner calls it on
   * the page (`rename`) comes before both.
   */
  heard(version: string, at = Date.now(), { name = "", host = "" } = {}) {
    const was = this.machine;
    const said = [name, was?.name ? "" : host].find((s) => BOX.test(s)) ?? was?.name ?? null;
    const news = said !== (was?.name ?? null) || !connected(this.polledAt(at), at) || was?.version !== version;
    this.db
      .query(
        "INSERT INTO boxes(owner,name,version,at) VALUES(?,?,?,?) ON CONFLICT(owner) DO UPDATE SET name=excluded.name, version=excluded.version, at=excluded.at",
      )
      .run(this.id, said, version, new Date(at).toISOString());
    if (news) this.tell();
  }
  /** The repos on their machine that an agent can start in. Only theirs to know. Null: it hasn't said. */
  private get repos(): string[] | null {
    const r = this.db.query("SELECT json FROM box_repos WHERE owner=?").get(this.id) as { json: string } | null;
    return r && (JSON.parse(r.json) as string[]);
  }
  /** Their machine says this all the time, so only a change is news. */
  hasRepos(list: string[]) {
    const json = JSON.stringify(uniq(list).sort());
    if (json === JSON.stringify(this.repos)) return;
    this.db.query("INSERT OR REPLACE INTO box_repos(owner,json) VALUES(?,?)").run(this.id, json);
    this.tell();
  }
  private polledAt(at = Date.now()) {
    const last = this.machine?.at;
    // A saved poll can be in the future after the server clock is set back.
    return last && Date.parse(last) <= at ? last : null;
  }
  /** Milliseconds since then, or null if it never did. */
  silence(at = Date.now()): number | null {
    const last = this.polledAt(at);
    return last ? at - Date.parse(last) : null;
  }
  note(key: Key, text: string) {
    if (text.trim())
      this.db
        .query("INSERT INTO mine(owner,key,text) VALUES(?,?,?) ON CONFLICT(owner,key) DO UPDATE SET text=excluded.text")
        .run(this.id, key, text);
    else this.db.query("DELETE FROM mine WHERE owner=? AND key=?").run(this.id, key);
    this.changed();
  }

  /* To-dos outside GitHub */
  addTask(t: Omit<Task, "id" | "state" | "by" | "also" | "created" | "updated">): Task {
    return this.saveTask({ ...t, id: newId("t"), by: this.login, state: "todo", created: now(), updated: now() });
  }
  private saveTask(t: Task): Task {
    this.shared.put("tasks", { ...t, updated: now() } as Task);
    this.store.changed();
    return this.asTask(t);
  }
  getTask = (i: string) => this.asTask(this.shared.one<Task>("tasks", i));
  /**
   * How far a to-do is, only whoever has it can say. What it says can also be changed by whoever wrote it. Others can't, or
   * their words would reach somebody's agent as that person's own.
   */
  updateTask(i: string, p: Partial<Pick<Task, "title" | "why" | "detail" | "message" | "state" | "gates" | "after">>): Task {
    const old = this.shared.one<Task>("tasks", i);
    const { state = old.state, ...text } = p;
    if (state !== old.state && old.assignee !== this.login)
      throw new Conflict(
        old.assignee
          ? `${old.assignee} has this to-do, so only they can say how far it is`
          : "Nobody has this to-do yet. Somebody has to take it in Lines first",
      );
    if (state === "asked" && !old.asks) throw new Conflict("Nobody has to be asked for this to-do. It's done by hand");
    const says = Object.keys(text).length > 0;
    if (says && old.by !== this.login && old.assignee !== this.login)
      throw new Conflict(`Only ${uniq([old.by, old.assignee ?? old.by]).join(" and ")} can change what this to-do says`);
    const also = says && old.by !== this.login ? { also: uniq([...(old.also ?? []), this.login]) } : {};
    return this.saveTask({ ...old, ...text, ...also, state });
  }
  /** "I'll do it". The first one gets it. */
  takeTask(i: string): Task {
    const t = this.shared.one<Task>("tasks", i);
    if (t.assignee === this.login) return this.asTask(t);
    if (t.assignee) throw new Conflict(`${t.assignee} has just taken this`);
    return this.saveTask({ ...t, assignee: this.login, claim: newId("c") });
  }
  /**
   * Whoever has it gives it back, or an admin does it for them. `from` and `claim`: who had it on the page where that was
   * pressed, and since which time they took it. It can be somebody else's by now, or theirs again.
   *
   * An agent of theirs that hasn't started on it won't. One that has goes on and reports to them: only they decide about it.
   */
  freeTask(i: string, from: string, claim?: string): Task {
    const t = this.shared.one<Task>("tasks", i);
    if (t.state === "done") throw new Conflict("This is done already");
    if (!t.assignee) return this.asTask(t);
    if (t.assignee !== from) throw new Conflict(`${t.assignee} has this now`);
    if (t.claim !== claim) throw new Conflict(`${t.assignee} has taken this again in the meantime`);
    if (t.assignee !== this.login && !this.admin) throw new Conflict(`Only ${t.assignee} or an admin can give this back`);
    // Whoever takes it next hasn't asked anybody.
    return this.db.transaction(() => {
      const u = this.store.everybody().find((p) => p.login === t.assignee);
      for (const r of u?.activeRuns() ?? []) if (r.on === `task:${i}` && r.state === "queued") u?.cancelRun(r.id);
      return this.saveTask({ ...t, assignee: null, claim: undefined, state: "todo" });
    })();
  }
  /* Which pull request goes first */
  private allOrders = () => this.shared.all<MergeOrder>("orders");
  /** Those that count, with all the runs that said so. */
  private standing = () => this.allOrders().filter((o) => !o.withdrawn);
  orders = () => this.asOrders(this.standing());
  /**
   * An agent says in which order pull requests go in, one pair after the other. All of it is saved or nothing. The agents on
   * both usually say it. When one of them says that it has to be so, the other can't make it a suggestion by not knowing why:
   * whoever knows better takes it back first. This is so for all of them, also for the one that said it. A difference would tell
   * whether somebody else's agent is behind it.
   */
  putOrders(pairs: (readonly [first: Key, next: Key])[], why: string, must: boolean, run: string | null): MergeOrder[] {
    const all = this.allOrders();
    const saved = pairs.map(([first, next]): MergeOrder => {
      const old = all.find((o) => o.first === first && o.next === next);
      const runs = old?.withdrawn ? [] : (old?.runs ?? []);
      const known = old?.must && !old.withdrawn && !must;
      return {
        id: newId("m"),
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
      for (const o of saved) this.shared.put("orders", o);
    })();
    this.store.changed();
    return this.asOrders(saved);
  }
  /** Somebody doesn't want to follow it, or does again. Both are for everybody. */
  ignoreOrder(i: string, ignored: boolean): MergeOrder {
    const old = this.shared.one<MergeOrder>("orders", i);
    if (!ignored && this.model().leads(old.next, old.first))
      throw new Conflict(`${old.next} is meant to go before ${old.first} now, so both can’t count. Ignore that order first.`);
    const o = { ...old, ignored: ignored ? (old.ignored ?? this.login) : undefined, updated: now() };
    this.shared.put("orders", o);
    this.store.changed();
    return this.asOrders([o])[0] as MergeOrder;
  }
  /** An agent takes orders back. What people said about them stays. */
  dropOrders(ids: string[]) {
    this.db.transaction(() => {
      for (const i of ids) {
        const o = this.shared.one<MergeOrder>("orders", i);
        if (o.ignored) this.shared.put("orders", { ...o, withdrawn: true, updated: now() } as MergeOrder);
        else this.shared.delete("orders", "id = ?", i);
      }
    })();
    this.store.changed();
  }

  /** The agent on the next one has made sure that it still fits, or it turns out that it hasn't. */
  private check(which: (o: MergeOrder) => boolean, checked: string | undefined) {
    const list = this.standing().filter(which);
    for (const o of list) this.shared.put("orders", { ...o, checked } as MergeOrder);
    if (list.length) this.store.changed();
  }

  /* Runs */
  getRun = (i: string) => this.own.one<Run>("runs", i);
  maybeRun = (i: string) => this.own.maybe<Run>("runs", i);
  addRun(r: { kind: RunKind; on: Key | null; title: string; brief: string } & Partial<Run>): Run {
    // "Something else" on a pull request can be asked for twice. Two agents on one issue would open two pull requests.
    const free = r.kind === "custom" || (r.kind === "work" && !!r.pr);
    const twin = (x: Run) => x.on === r.on && x.kind === r.kind && !free && (r.kind !== "ask-review" || x.brief === r.brief);
    // Two agents that push to the same branch, or review the same commits, would only get in each other's way.
    const same = (x: Run) => !!r.follow && !!r.pr && x.pr === r.pr && x.follow?.as === r.follow.as;
    if (this.activeRuns().some((x) => twin(x) || same(x))) throw new Conflict("An agent is already on this");
    if (this.sentByOthers(r)) throw new Conflict(`${r.kind === "ask-review" ? r.brief : "CodeRabbit"} is being asked already`);
    // This one takes its place. If it did start after all, it has to stop, not join in.
    this.giveUp((x) => twin(x) || same(x));
    const run: Run = {
      id: newId("r"),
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
    this.own.put("runs", run);
    this.changed();
    return run;
  }
  /**
   * The same single step on GitHub is on its way from somebody else. One is enough: nobody needs two requests for the same
   * review, and CodeRabbit would start twice. One that may have gone out counts too, as long as Lines looks for it on GitHub.
   */
  sentByOthers = (r: Pick<Run, "kind" | "on" | "brief">) =>
    !hasAgent(r) &&
    this.others().some((p) =>
      [...p.activeRuns(), ...p.uncertainCommands()].some(
        (x) => x.kind === r.kind && x.on === r.on && (r.kind !== "ask-review" || x.brief === r.brief),
      ),
    );
  updateRun(i: string, p: Partial<Run>): Run {
    const was = this.getRun(i);
    // The looks for its thread are over, and so is what they waited for.
    const found = p.thread && !was.thread ? { tried: null, tries: 0, notBefore: null, was: undefined } : {};
    const r = { ...was, ...found, ...p, updated: now() };
    if (r.state !== "working") r.waiting = false;
    this.db.transaction(() => {
      if (p.thread) for (const x of this.waitingFor(i)) this.own.put("outbox", { ...x, thread: p.thread } as Outgoing);
      this.own.put("runs", r);
    })();
    this.changed();
    return r;
  }
  /** Changes what Lines keeps for itself about a run. Nothing happened to the work, so it doesn't count as an update. */
  private mark(i: string, p: Partial<Run>) {
    this.own.put("runs", { ...this.getRun(i), ...p });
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
      this.own.put("outbox", { ...rest, tried, tries: (x.tries ?? 0) + 1, asks, threadRun: observed.threadRun } as Outgoing);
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
    if (x) return this.own.put("outbox", { ...x, notBefore } as Outgoing);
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
    const lost = `${NO_THREAD} AND (${isOpen("runs")} OR ${field("tried")} IS NOT NULL OR id IN (SELECT value FROM json_each(?)))`;
    return this.own.where<Run>("runs", lost, waiting).filter((r) => this.lostThread(r));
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
    this.own.where<Run>(
      "runs",
      `${UNSURE} AND ${field("kind")} IN ('ask-review', 'rabbit-trigger') AND ${field("tried")} > ?`,
      new Date(Date.now() - DELIVERY_WAIT).toISOString(),
    );
  /** What the reviewer knows about being asked again. */
  markAsked = (r: Run, asked: boolean) => r.follow && this.mark(r.id, { follow: { ...r.follow, asked } });
  /** The user's agent may answer a few more times in a thread where it and somebody else don't agree. */
  goOn(i: string, url: string) {
    const r = this.getRun(i);
    const m = this.model();
    const p = r.pr ? m.pull(r.pr) : undefined;
    if (!r.follow || !p || m.follower(p)?.id !== i) throw new Conflict("This agent doesn't look after it any more");
    if (!m.stuck(p, r.follow).some((t) => t.url === url)) throw new Conflict("That thread goes on already, or it's resolved");
    this.mark(i, { follow: { ...r.follow, goOn: { ...r.follow.goOn, [url]: { at: now() } } } });
    return this.getRun(i);
  }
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
      for (const q of this.unanswered(i)) this.own.put("questions", { ...q, answer: "(cancelled)" } as Question);
      return this.updateRun(i, { state: "cancelled" });
    })();
  }
  /** A request to the default reviewer that didn't go out. Nobody chose it, so nobody has to hear of it, and it can come again. */
  discardFirst = (r: Run) => this.updateRun(r.id, { state: "cancelled", seen: true, reviewRequest: "discarded" });
  /** They can't use Lines any more, or have no box. */
  stopAll() {
    for (const r of this.activeRuns()) {
      if (r.state === "queued" && isFirst(r)) this.discardFirst(r);
      else this.cancelRun(r.id);
    }
    this.giveUp(() => true);
  }
  /**
   * Agents that may have started, though nobody could tell, aren't wanted any more. Lines keeps looking for their threads, and
   * one that turns up is told to stop.
   */
  private giveUp(which: (r: Run) => boolean) {
    for (const r of this.own.where<Run>("runs", UNSURE))
      if (hasAgent(r) && which(r)) this.updateRun(r.id, { state: "cancelled", unsure: false, error: null, seen: true });
  }
  /** Nothing in the queue for this run is wanted any more, except what ends it. */
  private drop(i: string) {
    this.own.delete("outbox", `${field("run")} = ? AND ${field("type")} IN ('say', 'wake', 'assign')`, i);
  }
  runs = () => this.own.all<Run>("runs");
  activeRuns = () => this.own.where<Run>("runs", isOpen("runs"));
  onThread = (thread: string) => this.own.where<Run>("runs", `${field("thread")} = ?`, thread);
  /** Those of these runs that have no pull request yet. The plus keeps SQLite from going through all that have none. */
  withoutPull = (ids: string[]) =>
    this.own.where<Run>("runs", `id IN (SELECT value FROM json_each(?)) AND +${field("pr")} IS NULL`, JSON.stringify(ids));
  /** All runs on threads with unsettled work about something that is closed, or that `also` names. */
  unsettled(also: Key[] = []) {
    const more = new Set(also);
    const targets = this.db.query(`SELECT DISTINCT ${THREAD_TARGET} AS key FROM runs WHERE ${UNSETTLED} AND owner = ?`).all(this.id) as {
      key: Key;
    }[];
    const closed = targets
      .map((t) => t.key)
      .filter((key) => {
        const state = this.githubState(key);
        return state === "CLOSED" || state === "MERGED" || more.has(key);
      });
    if (!closed.length) return [];
    return this.own.where<Run>(
      "runs",
      `${field("thread")} IN (SELECT ${field("thread")} FROM runs WHERE ${UNSETTLED} AND ${THREAD_TARGET} IN (SELECT value FROM json_each(?1)) AND owner = ?2)`,
      JSON.stringify(closed),
      this.id,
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
    this.check((o) => o.next === r.pr && landed.includes(o.first) && !o.checked, ended);
    const done = this.updateRun(i, {
      state: p.failed ? "failed" : !on ? "reported" : ahead ? "working" : "watching",
      unsure: false,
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
        const follow = was.follow && { ...was.follow, nudge: r.follow?.nudge ?? was.follow.nudge, goOn: allowed(r.follow, was.follow) };
        this.updateRun(r.id, { ...was, state: "watching", follow, was: undefined });
      })();
    }
  }
  /** This wake never arrived, so a report since then can't have been about what it says went in first. */
  private uncheck(x: Outgoing) {
    if (x.type !== "wake" || !x.tried) return;
    const r = this.getRun(x.run);
    const told = this.told(r, x.was);
    const { tried } = x;
    this.check((o) => o.next === r.pr && told.includes(o.first) && !!o.checked && o.checked >= tried, undefined);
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
        this.own.put("outbox", { ...x, errors, waits: waits + 1, notBefore } as Outgoing);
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
        follow: { ...x.was, nudge: r.follow.nudge ?? x.was.nudge, goOn: allowed(r.follow, x.was) },
        notBefore: new Date(at + BUSY_WAIT).toISOString(),
      });
    // It tries again every few minutes, and the same thing holds up all their agents. So they hear about it once a day.
    const day = new Date(at - 864e5).toISOString();
    if (error && !this.own.where<Note>("notes", `${field("text")} = ? AND ${field("created")} > ?`, error, day).length)
      this.addNote({ run: r.id, on: r.on, kind: "warning", text: error });
  }

  ask(run: Run, text: string, options: string[]): Question {
    const q: Question = { id: newId("q"), run: run.id, on: run.on, text, options, answer: null, created: now() };
    this.own.put("questions", q);
    // It's at work, whatever was said about it before.
    this.updateRun(run.id, { state: "question", seen: false, unsure: false, error: null });
    return q;
  }
  getQuestion = (i: string) => this.own.one<Question>("questions", i);
  private unanswered = (run: string) => this.own.where<Question>("questions", `${isOpen("questions")} AND ${field("run")} = ?`, run);
  hasQuestion = (run: string) => this.unanswered(run).length > 0;
  answer(i: string, text: string): Question {
    const q = this.getQuestion(i);
    if (q.answer) throw new Conflict("This question already has an answer");
    const done = { ...q, answer: text };
    const r = this.getRun(q.run);
    this.db.transaction(() => {
      this.own.put("questions", done);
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
    const full = { ...n, id: newId("n"), created: now() };
    this.own.put("notes", full);
    this.changed();
    return full;
  }

  private send(r: Run, type: Outgoing["type"], text: string, was?: Follow | null) {
    // A new message brings a settled thread back, so it has to be settled again when its work is over.
    if (r.thread && (type === "say" || type === "wake")) {
      for (const x of this.outbox()) if (x.type === "settle" && x.thread === r.thread) this.sent(x.id);
      for (const x of this.onThread(r.thread)) if (x.settled) this.mark(x.id, { settled: null });
    }
    this.own.put("outbox", { id: newId("o"), run: r.id, thread: r.thread, type, text, was } as Outgoing);
  }
  outbox = () => this.own.all<Outgoing>("outbox").reverse();
  sent(i: string) {
    this.own.delete("outbox", "id = ?", i);
  }
}
