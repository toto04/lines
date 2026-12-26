/** What everything means. No drawing and no I/O: the server, the widgets, the MCP and the page all use this file. */
import type {
  Action,
  Follow,
  Issue,
  Item,
  Key,
  OpenRoadmapRoot,
  Plan,
  Pull,
  Question,
  Review,
  Run,
  RunKind,
  RunState,
  Talk,
  Task,
  Widget,
  World,
} from "./types";

const HOUR = 36e5;
const MIN = 60_000;
/** GitHub closes an issue a moment after its pull request is merged, and the two arrive one after the other. */
const CLOSES = 10 * MIN;
/** CodeRabbit answers within minutes. After this long it has nothing to say. */
const RABBIT_READS = 60 * MIN;
/** How long Lines believes "I'm on it" before it asks again, in hours. */
const KEPT = 7 * 24;
/** The dispatcher asks for work at least every 25 seconds, and waits up to a minute after an error. */
const SILENT = 90_000;
export const DEPENDABOT = "dependabot";
/** Who has the ball when an agent does. */
export const AGENT = "your agent";
export const uniq = <T>(a: T[]) => [...new Set(a)];
export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
export const refText = (k: Key) => k.replace("#", " #");

export function age(t: string | null, now = Date.now()): string {
  if (!t) return "never";
  const h = (now - +new Date(t)) / HOUR;
  if (h < 0.02) return "just now";
  if (h < 1) return `${Math.round(h * 60)} min ago`;
  if (h < 24) return `${Math.round(h)}h ago`;
  if (h < 336) return `${Math.round(h / 24)}d ago`;
  if (h < 1440) return `${Math.round(h / 168)} weeks ago`;
  return `${Math.round(h / 730)} months ago`;
}

export interface Need {
  act: Action;
  verb: string;
  why: string;
  /** Logins that have to act. */
  by: string[];
}
export interface Duty extends Need {
  key: Key;
  /** Open issues that wait on this. */
  weight: number;
  /** For things you wait on: who has the ball. */
  on?: string;
}
export type IssueState = "done" | "pr" | "ready" | "blocked";
export interface Stop {
  issue: Issue;
  state: IssueState;
  depth: number;
}

/** Nothing tells that the dispatcher is gone. It just isn't heard of any more. */
export const connected = (heard: string | null, now: number) => !!heard && now - +new Date(heard) < SILENT;

export const ACTIVE: RunState[] = ["scheduled", "queued", "working", "question", "watching"];
export const isActive = (r: Run) => ACTIVE.includes(r.state);

/** It asked something and stands still until the user answers, in Lines or in T3 Code. */
export const asks = (r: Run) => r.state === "question" || (r.state === "working" && r.waiting);
/** Has a turn now, or gets one as soon as Naydra takes it. */
const isBusy = (r: Run) => ["queued", "working", "question"].includes(r.state);
/** Runs with an agent behind them. The others are a single step on GitHub. */
const hasAgent = (r: Run) => r.kind !== "ask-review" && r.kind !== "rabbit-trigger";
/** Agents that push to a pull request. */
const writes = (r: Run) => ["work", "look-after", "rabbit-fix", "custom"].includes(r.kind);

export const COMMIT_SHA = /^[0-9a-f]{40}$/i;
export const reviewsChanges = (r: Run) => !!r.pr && (r.kind === "look-after" || (r.follow?.as === "author" && r.follow.rounds > 0));

/**
 * What a run keeps about its commits when a turn ends. Everybody pushes with the user's account, so only the agent can tell
 * which ones are its own. A turn that pushed nothing leaves the last commit it pushed before. What was there when Lines woke
 * it isn't its work, and neither counts what it does outside a turn, or when it was sent for something else.
 */
export function pushedBy(r: Run, until: string, sha?: string): Run["pushed"] {
  const round = r.reviewRound;
  if (!sha || !COMMIT_SHA.test(sha) || !round || (r.state !== "working" && r.state !== "question")) return r.pushed;
  return round.head === sha.toLowerCase() ? r.pushed : { sha: sha.toLowerCase(), from: round.from, until };
}

const unanswered = (p: Pull, v: Review, t: Talk) => t.kind === "thread" && t.last !== p.author && (v.by === t.from || v.by === t.last);

/** What an agent on something does right now, in a few words. */
export function doing(r: Run): { tone: "asks" | "works" | "waits" | "watches"; text: string } {
  if (asks(r)) return { tone: "asks", text: "Agent needs your answer" };
  if (r.state === "queued" || r.state === "scheduled") return { tone: "waits", text: "Agent waits for Naydra" };
  if (r.state === "watching") return { tone: "watches", text: r.pr ? "Agent watches it" : "Agent is done for now" };
  return {
    tone: "works",
    text: r.kind === "review" ? "Agent is reviewing" : r.kind === "prepare" ? "Agent prepares it" : "Agent is working",
  };
}

const RANK: Action[] = ["agent", "merge", "review", "ask", "fix", "decide", "hand"];

/** Indexes a world once and answers every question about it. */
export class Model {
  readonly byKey = new Map<Key, Item>();
  readonly plans = new Map<string, Plan>();
  readonly tasks = new Map<string, Task>();
  readonly runs = new Map<string, Run>();
  readonly now: number;
  readonly pulls: Pull[] = [];
  readonly issues: Issue[] = [];
  private openRoots = new Map<Key, OpenRoadmapRoot>();
  private questions = new Map<string, Question>();
  private opens = new Map<Key, Key[]>();
  private solvers = new Map<Key, Pull[]>();
  private mentions = new Map<Key, Key[]>();
  private depthCache: Map<Key, number> | null = null;
  private lineCache = new Map<string, Stop[]>();
  private needCache = new Map<Key, Need | null>();
  private ends: Map<string, string | null> | null = null;

  constructor(readonly w: World) {
    this.now = +new Date(w.now);
    for (const r of w.openRoots ?? []) this.openRoots.set(r.key, r);
    for (const p of w.plans) this.plans.set(p.id, p);
    for (const t of w.tasks) this.tasks.set(t.id, t);
    for (const r of w.runs) this.runs.set(r.id, r);
    for (const q of w.questions) {
      if (!q.answer && this.runs.get(q.run)?.state !== "cancelled" && !this.questions.has(q.run)) this.questions.set(q.run, q);
    }
    const push = <V>(m: Map<Key, V[]>, k: Key, v: V) => {
      const l = m.get(k);
      if (l) l.push(v);
      else m.set(k, [v]);
    };
    for (const i of w.items) {
      this.byKey.set(i.key, i);
      if (i.type === "issue") {
        this.issues.push(i);
        for (const b of i.blockedBy) push(this.opens, b, i.key);
      } else {
        this.pulls.push(i);
        for (const c of i.closes) push(this.solvers, c, i);
        for (const r of i.refs) push(this.mentions, r, i.key);
      }
    }
    // An agent's pull request doesn't always say which issue it closes, but the run knows.
    for (const r of w.runs) {
      const p = r.pr && r.on && r.on !== r.pr && this.issue(r.on) ? this.pull(r.pr) : undefined;
      if (p && r.on && !this.solvers.get(r.on)?.includes(p)) push(this.solvers, r.on, p);
    }
  }

  issue = (k: Key) => {
    const i = this.byKey.get(k);
    return i?.type === "issue" ? i : undefined;
  };
  pull = (k: Key) => {
    const i = this.byKey.get(k);
    return i?.type === "pull" ? i : undefined;
  };
  task = (k: Key) => (k.startsWith("task:") ? this.tasks.get(k.slice(5)) : undefined);
  run = (k: Key) => (k.startsWith("run:") ? this.runs.get(k.slice(4)) : undefined);
  openRoot = (k: Key) => this.openRoots.get(k);
  isOpen = (k: Key) => {
    const i = this.byKey.get(k);
    return i ? (i.type === "issue" ? i.open : i.state === "open") : this.openRoots.has(k);
  };
  solving = (k: Key) => this.solvers.get(k) ?? [];
  mentionedBy = (k: Key) => this.mentions.get(k) ?? [];
  blockers = (i: Issue) => i.blockedBy.filter(this.isOpen);
  dependents = (k: Key) => (this.opens.get(k) ?? []).filter(this.isOpen);

  title(k: Key): string | undefined {
    if (k.startsWith("plan:")) return this.plans.get(k.slice(5))?.name;
    if (k.startsWith("person:")) return k.slice(7);
    return this.task(k)?.title ?? this.run(k)?.title ?? this.byKey.get(k)?.title ?? this.openRoot(k)?.title;
  }
  planOf(k: Key): string | undefined {
    if (k.startsWith("plan:")) return k.slice(5);
    const r = this.run(k);
    if (r) return r.on ? this.planOf(r.on) : undefined;
    return this.task(k)?.plan ?? this.byKey.get(k)?.plan ?? this.openRoot(k)?.plan;
  }

  state(i: Issue): IssueState {
    if (!i.open) return "done";
    if (this.solving(i.key).some((p) => p.state === "open")) return "pr";
    return this.gatesOn(i.key).length || this.blockers(i).length ? "blocked" : "ready";
  }

  /** Every open issue that can't finish before this one. */
  behind(k: Key): number {
    const seen = new Set<Key>();
    const t = this.task(k);
    const q = t ? [...t.gates] : [...(this.pull(k)?.closes ?? [k])];
    if (t) for (const g of t.gates) if (this.isOpen(g)) seen.add(g);
    while (q.length)
      for (const d of this.dependents(q.pop() as Key))
        if (!seen.has(d)) {
          seen.add(d);
          q.push(d);
        }
    seen.delete(k);
    return seen.size;
  }

  private depths(): Map<Key, number> {
    if (this.depthCache) return this.depthCache;
    const depths = new Map<Key, number>();
    const visiting = new Set<Key>();
    const visit = (i: Issue): number => {
      const hit = depths.get(i.key);
      if (hit !== undefined) return hit;
      if (visiting.has(i.key)) return 0;
      visiting.add(i.key);
      let depth = 0;
      for (const b of this.blockers(i)) {
        const x = this.issue(b);
        depth = Math.max(depth, 1 + (x ? visit(x) : 0));
      }
      visiting.delete(i.key);
      depths.set(i.key, depth);
      return depth;
    };
    // Count the edge that loops back, then stop there. Visit in world order so the first plan opened doesn't decide where to stop.
    for (const i of this.issues) visit(i);
    this.depthCache = depths;
    return depths;
  }

  /** A plan's issues in travel order: done, being solved, can start, blocked. */
  line(plan: string): Stop[] {
    const hit = this.lineCache.get(plan);
    if (hit) return hit;
    const o = { done: 0, pr: 1, ready: 2, blocked: 3 };
    const l = this.issues
      .filter((i) => i.tree && i.plan === plan)
      .map((issue) => ({ issue, state: this.state(issue), depth: this.depths().get(issue.key) ?? 0 }))
      .sort(
        (a, b) =>
          o[a.state] - o[b.state] ||
          (a.state === "done"
            ? (a.issue.closed ?? "") < (b.issue.closed ?? "")
              ? -1
              : 1
            : a.depth - b.depth || this.behind(b.issue.key) - this.behind(a.issue.key)),
      );
    this.lineCache.set(plan, l);
    return l;
  }

  /**
   * When the last thing of a plan was done, or nothing while something is open: an issue, a pull request, a to-do. Nobody
   * sets it, so a plan is put away by itself, comes back with the next thing somebody opens for it, and goes again after.
   * GitHub's plan issue doesn't count, because people forget to close it. Strangers can't bring a plan back.
   */
  finished(plan: string): string | null {
    if (!this.ends) {
      this.ends = new Map();
      for (const i of this.w.items) {
        const was = this.ends.get(i.plan);
        if (was === null) continue;
        const end = i.type === "pull" ? (i.merged ?? i.closed) : i.closed;
        if (!this.isOpen(i.key)) this.ends.set(i.plan, [was ?? "", end ?? ""].sort()[1] as string);
        else if (!(i.type === "pull" && i.outside)) this.ends.set(i.plan, null);
      }
      for (const t of this.w.tasks) if (t.state !== "done") this.ends.set(t.plan, null);
    }
    return (this.plans.get(plan)?.road && this.ends.get(plan)) || null;
  }
  /** Plans with something left to do, and the ones that are put away, the latest first. */
  roads(): { going: Plan[]; over: { plan: Plan; at: string }[] } {
    const going: Plan[] = [];
    const over: { plan: Plan; at: string }[] = [];
    for (const plan of this.w.plans) {
      if (!plan.road) continue;
      const at = this.finished(plan.id);
      if (at) over.push({ plan, at });
      else going.push(plan);
    }
    return { going, over: over.sort((a, b) => (a.at < b.at ? 1 : -1)) };
  }
  /** Work of a plan that isn't one of its planned issues. */
  extra(plan: string): { pulls: Pull[]; issues: Issue[] } {
    return {
      pulls: this.pulls.filter((p) => p.plan === plan && p.state === "open"),
      issues: this.issues.filter((i) => !i.tree && i.plan === plan && i.open),
    };
  }

  /** What an open PR needs, and from whom. */
  need(p: Pull): Need | null {
    if (p.state !== "open") return null;
    const hit = this.needCache.get(p.key);
    if (hit) return hit;
    const n = this.computeNeed(p);
    this.needCache.set(p.key, n);
    return n;
  }

  private computeNeed(p: Pull): Need {
    const A = (act: Action, verb: string, why: string, by: string[] = [p.author]): Need => ({ act, verb, why, by });
    if (p.author === DEPENDABOT)
      return p.checks === "FAILURE" ? A("fix", "Failing", "checks are failing", []) : A("review", "Update", "checks pass", []);
    const last = p.lastCommit ?? p.updated;
    const lastAge = `last commit ${age(last, this.now)}`;
    if (p.draft) return A("draft", "Draft", lastAge);
    if ((this.now - +new Date(last)) / HOUR > 720) return A("stop", "Parked", `${p.conflicts ? "has conflicts, " : ""}${lastAge}`);
    const cr = this.wanting(p);
    // GitHub takes a reviewer off the list when they answer, so one who is on it was asked again.
    const standing = cr.find((r) => last <= r.decided && !p.requested.includes(r.by));
    if (standing) return A("fix", "Make changes", `${standing.by} asked for changes`);
    const open = p.threads + (p.rabbit?.open ?? 0);
    if (p.conflicts) return A("fix", "Fix conflicts", open ? `and ${plural(open, "open comment")}` : "it can’t be merged until then");
    if (p.checks === "FAILURE") return A("fix", "Fix checks", "checks are failing");
    // They commented after the fix, and nobody asks for another look before that has an answer.
    const said = p.talk.filter((t) => t.at >= last && cr.some((r) => !p.requested.includes(r.by) && unanswered(p, r, t)));
    if (said.length)
      return A("fix", "Answer", `${plural(said.length, "open comment")} from ${uniq(said.map((t) => t.last)).join(" and ")}`);
    if (cr.length)
      return A(
        "review",
        "Look again",
        cr.some((r) => last > r.decided) ? "new commits since the changes were requested" : "asked for another look",
        uniq([...cr.map((r) => r.by), ...p.requested]),
      );
    if (this.approved(p)) {
      const by = p.reviews.filter((r) => r.state === "APPROVED" && this.w.team.includes(r.by));
      const how = by.length && by.every((r) => r.commit && r.commit !== p.head) ? "approved before the newest commits" : "approved";
      if (open) return A("fix", "Answer", `${how}, with ${plural(open, "open comment")}`);
      const gates = this.gatesOn(p.key);
      if (gates.length) return A("wait", "Waiting", `waits on ${gates.map((t) => t.title).join(", ")}`, []);
      return A(
        "merge",
        "Merge",
        p.checks === "PENDING" ? `${how}, checks are running` : p.checks ? `${how}, checks pass` : `${how}, no checks`,
      );
    }
    if (p.threads) return A("fix", "Answer", plural(open, "open comment"));
    if (p.rabbit?.open) return A("fix", "Answer rabbit", `${plural(p.rabbit.open, "CodeRabbit comment")} open`);
    if (p.requested.length) return A("review", "Review", lastAge, p.requested);
    return A(
      "ask",
      "Ask for review",
      p.reviews.some((r) => r.state === "DISMISSED") ? "the last review was dismissed" : "no reviewer is set",
    );
  }

  /** GitHub decides nothing where no review is required, such as on a branch that isn't protected. */
  private approved = (p: Pull) =>
    p.decision
      ? p.decision === "APPROVED"
      : p.reviews.some((r) => r.state === "APPROVED" && this.w.team.includes(r.by) && r.by !== p.author);
  /** Reviews by the team that still ask for changes. Anybody can write one on a public repo, and nobody has to follow it. */
  private wanting = (p: Pull) => p.reviews.filter((r) => r.state === "CHANGES_REQUESTED" && this.w.team.includes(r.by));
  /** The newest commit is one that neither this reviewing agent nor the user has read. */
  unread(p: Pull, f: Follow): { from: string | null } | null {
    // On the user's own pull request, the agent that fixes writes under the same name, so only the last round counts.
    const seen = p.author === this.w.me ? null : (p.reviews.find((v) => v.by === this.w.me)?.commit ?? null);
    return p.head && p.head !== f.sha && p.head !== seen ? { from: seen ?? f.sha } : null;
  }

  /** The agents on something, the one that matters most first: it asks, it works, it waits for Naydra, it watches. */
  agentsOn(k: Key): Run[] {
    const rank = (r: Run) => (asks(r) ? 0 : r.state === "working" ? 1 : r.state === "watching" ? 3 : 2);
    const on = k.startsWith("run:") ? (r: Run) => `run:${r.id}` === k : (r: Run) => r.on === k || r.pr === k;
    return this.w.runs.filter((r) => isActive(r) && hasAgent(r) && on(r)).sort((a, b) => rank(a) - rank(b));
  }
  /** What the agent on a PR does about its need. Nothing: it's still yours. */
  private handled(p: Pull, n: Need): { on: string; why: string } | null {
    if (!["fix", "review", "ask", "merge", "wait"].includes(n.act)) return null;
    const r = this.agentsOn(p.key).find((x) => x.pr === p.key && (x.kind === "review") === (n.act === "review"));
    if (!r) return null;
    if (asks(r)) return { on: AGENT, why: "needs your answer first" };
    if (r.state === "queued" || r.state === "scheduled") return { on: AGENT, why: "starts when Naydra takes it" };
    if (r.state === "working") {
      if (n.act === "review") return { on: AGENT, why: "is reviewing it" };
      // More commits are coming, so it's too early to merge it or to ask somebody to read it.
      return { on: AGENT, why: n.act === "fix" ? "is on it" : "is still working on it" };
    }
    const f = r.follow;
    // A dispatcher that can't wake it leaves it asleep.
    if (!f || this.w.dispatcher.old) return null;
    if (n.act === "review") {
      if (this.unread(p, f)) return { on: AGENT, why: "will look at the new commits" };
      return this.askedAgain(p) && !f.asked ? { on: AGENT, why: "will look again" } : null;
    }
    if (n.act !== "fix") return null;
    // It had its turn on this commit and the problem is still there.
    if ((p.conflicts && f.clash === p.head) || (p.checks === "FAILURE" && f.failed === p.head)) return null;
    const theirs = p.talk.filter((t) => t.last !== p.author);
    if (p.conflicts || p.checks === "FAILURE" || theirs.some((t) => t.at > f.since)) return { on: AGENT, why: "will take care of it" };
    // It left a thread without an answer, so it needs you.
    if (theirs.some((t) => t.kind === "thread")) return null;
    // Once it's approved, an answer that nobody reacts to is no reason to wait.
    if (this.approved(p)) return null;
    const waits = (t: Talk) => t.from !== "coderabbitai" || this.now - +new Date(t.at) < RABBIT_READS;
    const read = uniq(p.talk.filter((t) => t.kind === "thread" && t.last === p.author && waits(t)).map((t) => t.from)).filter(
      (u) => u !== p.author,
    );
    return read.length ? { on: read.join(", "), why: "has an answer to read" } : null;
  }
  /** The author wants another look from the user, who has reviewed it before. */
  askedAgain = (p: Pull) => p.requested.includes(this.w.me) && p.reviews.some((r) => r.by === this.w.me);

  /**
   * The agent that has made the changes a reviewer asked for, so that Lines can ask them to look again. Only one that looks
   * after the pull request and has had a turn since: any other was sent for something else. Only when the newest commit is
   * the one it says it pushed in that turn, only when it has left them no thread without an answer, and only once for each
   * of their reviews. When in doubt it's nobody, and the user decides: the request goes to a real person.
   */
  changedBy(p: Pull, v: Review, request?: Run): Run | undefined {
    const last = +new Date(p.lastCommit ?? "");
    if (p.state !== "open" || p.draft || p.outside || p.author !== this.w.me || !this.w.dispatcher.reviewEvidence) return;
    if (!this.wanting(p).includes(v) || !p.head || v.commit === p.head || p.requested.includes(v.by)) return;
    if (this.askedFor(p, v, request) || p.talk.some((t) => unanswered(p, v, t))) return;
    return this.w.runs.find(
      (r) =>
        r.pr === p.key &&
        writes(r) &&
        (r.state === "watching" || r.state === "reported") &&
        !!r.pushed &&
        r.pushed.sha === p.head &&
        +new Date(r.pushed.from) > +new Date(v.at) &&
        +new Date(p.updated) >= +new Date(r.pushed.from) &&
        last >= +new Date(r.pushed.from) &&
        last <= +new Date(r.pushed.until),
    );
  }
  /** An in-flight request, or one that already went out for this review. */
  private askedFor = (p: Pull, v: Review, skip?: Run) =>
    this.w.runs.find(
      (r) =>
        r.id !== skip?.id &&
        r.kind === "ask-review" &&
        r.on === p.key &&
        r.brief === v.by &&
        (isActive(r) || +new Date(r.created) > +new Date(v.at)) &&
        r.reviewRequest !== "discarded",
    );

  /** The user's own pull request has new commits for the people who asked for changes. Does anybody tell them? */
  private again(p: Pull): Partial<Duty> {
    const busy = this.agentsOn(p.key).find((r) => r.pr === p.key && writes(r) && isBusy(r));
    if (busy) return { on: AGENT, why: asks(busy) ? "needs your answer first" : "is still working on it" };
    const theirs = this.wanting(p).filter((v) => !p.requested.includes(v.by));
    if (!theirs.length) return { on: p.requested.join(", ") };
    const f = this.agentsOn(p.key).find((r) => r.pr === p.key && writes(r))?.follow;
    if (f && !this.w.dispatcher.old && p.talk.some((t) => t.last !== p.author && t.at > f.since))
      return { on: AGENT, why: "will take care of it" };
    const manual = theirs.filter((v) => {
      const r = this.askedFor(p, v);
      // Right after it went out, the copy of GitHub doesn't have it yet.
      return r ? !isActive(r) && !(r.state === "reported" && r.updated > (this.w.sync.at ?? "")) : !this.changedBy(p, v);
    });
    if (manual.length)
      return { act: "ask", verb: "Ask again", why: `new commits since ${manual.map((v) => v.by).join(" and ")} asked for changes` };
    return { on: theirs.map((v) => v.by).join(", "), why: "will be asked to look again" };
  }

  duties(u: string): { todo: Duty[]; wait: Duty[]; parked: Duty[] } {
    const todo: Duty[] = [];
    const wait: Duty[] = [];
    const parked: Duty[] = [];
    for (const p of this.pulls) {
      const n = this.need(p);
      if (!n || p.author === DEPENDABOT) continue;
      const x: Duty = { key: p.key, ...n, weight: this.behind(p.key) };
      const asked = p.requested.includes(u) || p.reviews.some((r) => r.by === u && r.state === "CHANGES_REQUESTED");
      if (n.act === "draft" || n.act === "stop") {
        // A draft that an agent works on isn't lying around.
        const busy = u === this.w.me && p.author === u ? this.agentsOn(p.key).find((r) => writes(r) && isBusy(r)) : undefined;
        if (busy) wait.push({ ...x, act: "wait", on: AGENT, why: asks(busy) ? "needs your answer first" : "is still working on it" });
        else if (p.author === u) parked.push(x);
        else if (p.requested.includes(u) && n.act === "draft")
          wait.push({ ...x, act: "wait", on: p.author, why: "has to finish the draft" });
      } else if (n.act === "wait") {
        // The to-do holds up the merge, not the agent that still works on it.
        if (p.author === u || asked) wait.push({ ...x, ...(u === this.w.me ? this.handled(p, n) : null) });
      } else if (n.by.includes(u)) {
        // Somebody else wanted changes, but this one hasn't read it yet.
        if (n.verb === "Look again" && !p.reviews.some((r) => r.by === u))
          Object.assign(x, { verb: "Review", why: `last commit ${age(p.lastCommit ?? p.updated, this.now)}` });
        const h = u === this.w.me ? this.handled(p, n) : null;
        if (h) wait.push({ ...x, act: "wait", ...h });
        else todo.push(x);
      } else if (p.author === u) {
        const d: Duty = { ...x, act: "wait", on: n.by.join(", "), why: "has to review it" };
        if (u === this.w.me && n.verb === "Look again") Object.assign(d, this.again(p));
        if (d.act === "wait") wait.push(d);
        else todo.push({ ...d, on: undefined, by: [u] });
      } else if (asked)
        wait.push({
          ...x,
          act: "wait",
          on: p.author,
          why: n.verb === "Make changes" ? "has to make your changes" : n.act === "merge" ? "can merge it" : `has to act first: ${n.why}`,
        });
    }
    if (u === this.w.me) {
      for (const r of this.w.runs) {
        if (!this.needsAnswer(r)) continue;
        const text = this.question(r.id)
          ?.text.replace(/[`*_#>]+/g, "")
          .replace(/\s+/g, " ")
          .trim();
        todo.push({
          key: `run:${r.id}`,
          act: "agent",
          verb: "Answer",
          why: text ? (text.length > 180 ? `${text.slice(0, 175).replace(/\s\S*$/, "")}…` : text) : "your agent asks something in T3 Code",
          by: [u],
          weight: this.behind(r.pr ?? r.on ?? ""),
        });
      }
      for (const i of this.issues) {
        if (!i.open || !i.assignees.includes(u) || this.agentsOn(i.key).length) continue;
        const open = this.solving(i.key).filter((p) => p.state === "open");
        if (!open.length || open.some((p) => p.author === u)) continue;
        wait.push({
          key: i.key,
          act: "wait",
          verb: "",
          on: uniq(open.map((p) => p.author)).join(", "),
          why: `has ${open.map((p) => refText(p.key)).join(" and ")} open for it`,
          by: [],
          weight: this.behind(i.key),
        });
      }
      for (const { i, last, why, merged } of this.idle())
        if (last && !this.closing(merged) && this.state(i) !== "blocked" && !(last.kept && (this.now - +new Date(last.kept)) / HOUR < KEPT))
          todo.push({
            key: i.key,
            act: "decide",
            verb: "Still yours?",
            why: `${why}. ${merged ? "Close it, go on with it" : "Go on with it"}, or unassign yourself`,
            by: [u],
            weight: this.behind(i.key),
          });
      for (const t of this.w.tasks) {
        if (t.state === "done") continue;
        const x: Duty = {
          key: `task:${t.id}`,
          act: t.kind,
          verb: t.kind === "hand" ? "Do by hand" : `Ask ${t.who}`,
          why: t.why,
          by: [u],
          weight: this.behind(`task:${t.id}`),
        };
        const r = this.agentsOn(x.key)[0];
        if (t.state === "asked") wait.push({ ...x, act: "wait", on: t.who, why: "has to answer" });
        else if (r) wait.push({ ...x, act: "wait", on: AGENT, why: asks(r) ? "needs your answer first" : "prepares it" });
        else todo.push(x);
      }
    }
    const size = (k: Key) => this.pull(k)?.lines ?? 0;
    // An answer takes a moment, and an agent stands still until it comes.
    const first = (d: Duty) => Number(d.act === "agent");
    todo.sort(
      (a, b) => first(b) - first(a) || b.weight - a.weight || RANK.indexOf(a.act) - RANK.indexOf(b.act) || size(a.key) - size(b.key),
    );
    return { todo, wait, parked };
  }

  /**
   * The user's page: everything that is theirs or their agents', each thing in one place only.
   * `mine` holds the issues assigned to the user that nothing moves forward. The ones an agent gave back are in `todo`
   * until the user says that they go on with them.
   */
  board() {
    const { todo, wait, parked } = this.duties(this.w.me);
    const agents = wait.filter((d) => d.on === AGENT);
    const shown = new Set([...todo, ...wait, ...parked].map((d) => d.key));
    for (const r of this.w.runs) {
      // It has just reported, and Lines hasn't read its pull request yet.
      const landing = r.state === "watching" && !(r.pr && this.pull(r.pr));
      if (!(isBusy(r) || landing) || !hasAgent(r) || this.needsAnswer(r)) continue;
      // The pull request is where the work is. Once it's closed, whatever is still open is.
      const key = [r.pr, r.on].find((k) => k && (this.task(k) || this.isOpen(k))) ?? `run:${r.id}`;
      if (shown.has(key)) continue;
      shown.add(key);
      const why = landing
        ? "is done, and Lines looks for its pull request"
        : r.state === "queued"
          ? "starts when Naydra takes it"
          : r.kind === "review"
            ? "is reviewing it"
            : "is working on it";
      agents.push({ key, act: "wait", verb: "", on: AGENT, why, by: [], weight: this.behind(key) });
    }
    return {
      todo,
      agents,
      wait: wait.filter((d) => d.on !== AGENT),
      mine: this.mine().filter((d) => !shown.has(d.key)),
      ready: this.ready(),
      parked,
    };
  }

  /** Open issues assigned to the user, without a pull request or an agent on them, and the last agent that was. */
  private idle() {
    return this.issues
      .filter((i) => i.open && i.assignees.includes(this.w.me) && !this.agentsOn(i.key).length && this.state(i) !== "pr")
      .map((i) => {
        const merged = this.solving(i.key).find((p) => p.merged);
        const last = this.w.runs.find((r) => r.on === i.key && hasAgent(r));
        const why = this.closing(merged)
          ? `${refText(merged?.key ?? "")} was just merged`
          : merged
            ? `${refText(merged.key)} is merged, but the issue is still open`
            : last?.state === "failed"
              ? "the agent couldn’t do it"
              : last?.state === "cancelled"
                ? "you cancelled its agent"
                : last
                  ? "the agent is done, and there is no open pull request"
                  : "assigned to you, no pull request yet";
        return { i, last, why, merged };
      });
  }
  private closing = (p?: Pull) => !!p?.merged && this.now - +new Date(p.merged) < CLOSES;
  /** The run to tell when the user goes on with an issue that its agent gave back. */
  gaveBack = (k: Key) => this.idle().find((x) => x.i.key === k)?.last;
  private mine(): Duty[] {
    return this.idle()
      .map(({ i, last, ...o }): Duty => {
        const blocked = this.state(i) === "blocked";
        const why = blocked
          ? `waits on ${this.blockers(i).map(refText).join(", ") || "an answer"}`
          : last?.kept
            ? `you said you’re on it ${age(last.kept, this.now)}`
            : o.why;
        return {
          key: i.key,
          act: blocked ? "stop" : "start",
          verb: blocked ? "Blocked" : "Go on",
          why,
          by: [this.w.me],
          weight: this.behind(i.key),
        };
      })
      .sort((a, b) => Number(a.act === "stop") - Number(b.act === "stop") || b.weight - a.weight);
  }

  /** What to know before an agent starts on something, so that two don't do the same work. */
  cautions(k: Key): string[] {
    const out: string[] = [];
    const i = this.issue(k);
    const busy = this.agentsOn(k).filter((r) => isBusy(r));
    if (busy.length) out.push(`${busy.length === 1 ? "An agent is" : `${busy.length} agents are`} already busy with this.`);
    if (!i) return out;
    const others = i.assignees.filter((u) => u !== this.w.me);
    if (others.length) out.push(`${others.join(" and ")} ${others.length === 1 ? "is" : "are"} assigned, and may have started.`);
    for (const p of this.solving(k))
      if (p.state === "open") out.push(`${p.author === this.w.me ? "You have" : `${p.author} has`} ${p.key} open for it.`);
    return out;
  }

  /** Issues nobody has started and nothing blocks, most useful first. */
  ready(): { key: Key; weight: number }[] {
    const busy = new Set(this.w.tasks.filter((t) => t.state !== "done").map((t) => t.from));
    const handed = new Set(this.w.runs.filter((r) => isActive(r)).map((r) => r.on));
    return this.issues
      .filter((i) => i.tree && !i.assignees.length && !busy.has(i.key) && !handed.has(i.key) && this.state(i) === "ready")
      .map((i) => ({ key: i.key, weight: this.behind(i.key) }))
      .sort((a, b) => b.weight - a.weight);
  }

  gatesOn = (k: Key) => this.w.tasks.filter((t) => t.state !== "done" && t.gates.includes(k));
  tasksOn = (k: Key) => this.w.tasks.filter((t) => t.from === k || t.gates.includes(k));
  runsOn = (k: Key) => this.w.runs.filter((r) => (r.on === k || r.pr === k) && r.kind !== "ask-review");
  /** Logins whose review request is on its way to GitHub. */
  asking = (k: Key) => this.w.runs.filter((r) => r.kind === "ask-review" && r.on === k && isActive(r)).map((r) => r.brief);
  /** Who could review a PR: its repo's usual reviewers, then everybody else. */
  candidates(p: Pull): string[] {
    const repo = p.key.split("#")[0] ?? "";
    const known = new Set(this.w.team);
    // Whoever asked for changes comes first: they have to look again.
    const first = this.wanting(p).map((r) => r.by);
    return uniq([...first, ...(this.w.reviewers[repo] ?? []), ...this.w.team]).filter(
      (u) => known.has(u) && u !== p.author && u !== this.w.me,
    );
  }
  /** Runs that wait for you: a question, something to confirm in T3 Code, or a report you haven't read. */
  waiting = () =>
    this.w.runs.filter(
      (r) =>
        this.needsAnswer(r) || r.waiting || (["reported", "watching", "failed"].includes(r.state) && !r.seen && !!(r.summary || r.error)),
    );
  notesOn = (k: Key) => this.w.notes.filter((n) => n.on === k);
  question = (run: string) => this.questions.get(run);
  needsAnswer = (r: Run) => asks(r) || this.questions.has(r.id);

  team(plan: string): string[] {
    const c = new Map<string, number>();
    for (const p of this.pulls)
      if (p.plan === plan && p.author !== DEPENDABOT && p.state !== "closed") c.set(p.author, (c.get(p.author) ?? 0) + 1);
    return [...c].sort((a, b) => b[1] - a[1]).map(([u]) => u);
  }
  waitsOn(plan: string): string[] {
    return uniq(
      this.line(plan)
        .filter((s) => s.state !== "done")
        .flatMap((s) => this.blockers(s.issue))
        .map((b) => this.planOf(b))
        .filter((p): p is string => !!p && p !== plan && this.plans.has(p)),
    );
  }

  /** Everything directly connected, for hover. */
  near(k: Key): Set<Key> {
    const s = new Set<Key>([k]);
    const add = (...a: (Key | null | undefined)[]) => {
      for (const x of a) if (x) s.add(x);
    };
    if (k.startsWith("plan:")) {
      const f = k.slice(5);
      for (const i of this.w.items) if (i.plan === f) s.add(i.key);
      for (const t of this.w.tasks) if (t.plan === f) s.add(`task:${t.id}`);
      for (const p of this.waitsOn(f)) s.add(`plan:${p}`);
      return s;
    }
    if (k.startsWith("person:")) {
      const u = k.slice(7);
      for (const i of this.w.items) if (i.author === u || (i.type === "pull" && i.requested.includes(u))) add(i.key, `plan:${i.plan}`);
      return s;
    }
    const t = this.task(k);
    if (t) {
      add(t.from, ...t.gates, `plan:${t.plan}`);
      return s;
    }
    const r = this.run(k);
    if (r) {
      if (r.on) for (const x of this.near(r.on)) s.add(x);
      return s;
    }
    const i = this.byKey.get(k);
    if (!i) return s;
    add(`plan:${i.plan}`, `person:${i.author}`, ...this.dependents(k), ...this.mentionedBy(k));
    add(...this.solving(k).map((p) => p.key), ...this.tasksOn(k).map((x) => `task:${x.id}`), ...this.runsOn(k).map((x) => `run:${x.id}`));
    if (i.type === "issue") add(...i.blockedBy);
    else {
      add(...i.closes, ...i.refs);
      for (const c of i.closes) add(...this.dependents(c));
    }
    return s;
  }

  /** Everything before and after an issue, limited to `keys` (the map). */
  path(k: Key, keys: Set<Key>): Set<Key> {
    const on = new Set<Key>([k]);
    const before = (x: Key) => [
      ...(this.issue(x)?.blockedBy ?? []),
      ...this.w.tasks.filter((t) => t.gates.includes(x)).map((t) => `task:${t.id}`),
    ];
    const after = (x: Key) => this.task(x)?.gates ?? this.opens.get(x) ?? [];
    for (const step of [before, after]) {
      const seen = new Set<Key>([k]);
      const q = [k];
      while (q.length)
        for (const n of step(q.pop() as Key))
          if (keys.has(n) && !seen.has(n)) {
            seen.add(n);
            on.add(n);
            q.push(n);
          }
    }
    return on;
  }

  /** What happened since `since`. */
  since(since: string) {
    return {
      merged: this.pulls.filter((p) => p.merged && p.merged > since).sort((a, b) => ((a.merged ?? "") < (b.merged ?? "") ? 1 : -1)),
      opened: this.w.items.filter((i) => i.created > since && this.isOpen(i.key)),
      closed: this.issues.filter((i) => !i.open && (i.closed ?? "") > since),
      finished: this.roads().over.filter((x) => x.at > since),
    };
  }

  /** The commands that make sense for a key, most useful first. */
  commands(k: Key): RunKind[] {
    const p = this.pull(k);
    if (p) {
      if (p.state !== "open") return [];
      const on = new Set(this.w.runs.filter((r) => r.pr === k && isActive(r)).map((r) => (r.kind === "review" ? "review" : "write")));
      const out: RunKind[] = [];
      if (p.author === this.w.me) {
        if (!on.has("write")) out.push("look-after");
      } else if (p.rabbit?.open && !p.outside) out.push("rabbit-fix");
      if (!on.has("review")) out.push("review");
      if (
        p.rabbit &&
        (p.rabbit.state === "limited" ||
          p.rabbit.state === "paused" ||
          p.rabbit.state === "skipped" ||
          (p.rabbit.stale && p.rabbit.state !== "running"))
      )
        out.push("rabbit-trigger");
      return [...out, "work"];
    }
    if (this.task(k)) return ["prepare"];
    // Two agents on one issue would open two pull requests.
    return this.issue(k)?.open && !this.agentsOn(k).some((r) => r.kind === "work") ? ["work"] : [];
  }

  /** The brief an agent gets. The user can edit it before sending. */
  brief(kind: RunKind, k: Key): string {
    const url = this.pull(k) ? keyUrl(k)?.replace("/issues/", "/pull/") : keyUrl(k);
    const at = url ? `${k} (${url})` : k;
    const p = this.pull(k);
    if (kind === "review")
      return `Review ${at} and post your findings on the pull request, the way you usually do for me. Read the existing comments first, including CodeRabbit's, and don't repeat them. Don't merge.`;
    if (kind === "look-after")
      return `Look after ${at} for me until it can be merged: open review comments from CodeRabbit and the team, failing checks, conflicts. Keep its scope as it is.`;
    if (kind === "rabbit-fix")
      return `Handle CodeRabbit's ${plural(p?.rabbit?.open ?? 0, "open comment")} on ${at}. Check each one against the code. Fix the valid ones, push to the pull request's branch and resolve their threads. For the ones that are wrong, answer with one short reason and resolve them. Run the project's checks before pushing. Don't merge.`;
    if (kind === "rabbit-trigger") return `Comment "${rabbitCommand(p)}" on ${at}.`;
    const t = this.task(k);
    if (t)
      return `Prepare everything needed for "${t.title}"${t.from ? ` (${t.from})` : ""}. Write what ${t.who === "You" ? "I need" : `${t.who} needs`} to know on one page, with the options and what each one means. Don't contact anyone.`;
    if (p) {
      const n = this.need(p);
      return n?.act === "fix"
        ? `Bring ${at} back to a mergeable state: ${n.verb.toLowerCase()} (${n.why}). Keep its scope as it is. Don't merge it.`
        : `Look at ${at} and tell me if it's worth finishing, what is missing, and what has changed on main since.`;
    }
    const i = this.issue(k);
    if (!i) return "";
    return this.state(i) === "blocked"
      ? `Work out what ${at} still needs before it can start (it waits on ${this.blockers(i).join(", ") || "a decision"}), and write the plan for it.`
      : `Work on ${at}: ${i.title}. Open a pull request that closes it, ready for review and not a draft.`;
  }

  widget(): Widget {
    const { todo } = this.duties(this.w.me);
    const counts: Widget["counts"] = {};
    for (const d of todo) {
      const a = d.act === "hand" ? "decide" : d.act;
      counts[a] = (counts[a] ?? 0) + 1;
    }
    return {
      at: this.w.now,
      total: todo.length,
      counts,
      next: todo.slice(0, 8).map((d) => ({
        key: d.key,
        action: d.act,
        verb: d.verb,
        title: this.title(d.key) ?? d.key,
        why: d.why,
        plan: this.planOf(d.key) ?? "",
        url: `/#now/${encodeURIComponent(d.key)}`,
      })),
      plans: this.roads()
        .going.map((p) => {
          const l = this.line(p.id);
          const n = (s: IssueState) => l.filter((x) => x.state === s).length;
          return {
            id: p.id,
            name: p.name,
            code: p.code,
            color: p.color ?? "stream",
            done: n("done"),
            total: l.length,
            blocked: n("blocked"),
          };
        })
        .filter((p) => p.total),
      agents: {
        working: this.w.runs.filter((r) => r.state === "working").length,
        waiting: this.waiting().length,
      },
    };
  }
}

export function keyUrl(k: Key): string | null {
  const m = /^([\w.-]+)#(\d+)$/.exec(k);
  // GitHub redirects /issues/N to /pull/N when N is a pull request.
  return m ? `https://github.com/PoliNetworkOrg/${m[1]}/issues/${m[2]}` : null;
}

/** The PR or issue a plain GitHub link points to. Links to a comment or a file lead further than Lines can. */
export function thingIn(url: string): Key | null {
  const m = /^https:\/\/github\.com\/PoliNetworkOrg\/([\w.-]+)\/(?:pull|issues)\/(\d+)\/?$/i.exec(url);
  return m ? `${m[1]}#${m[2]}` : null;
}
/** The PR a GitHub link points to, if it's one of the organization's. */
export function pullIn(url: string): Key | null {
  const m = /^https:\/\/github\.com\/PoliNetworkOrg\/([\w.-]+)\/pull\/(\d+)(?:[/?#]|$)/i.exec(url);
  return m ? `${m[1]}#${m[2]}` : null;
}

export const rabbitCommand = (p?: Pull) => (p?.rabbit?.state === "paused" ? "@coderabbitai resume" : "@coderabbitai review");
