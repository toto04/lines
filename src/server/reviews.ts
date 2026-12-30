/**
 * Automatic reviews, for whoever has switched them on: which pull requests an agent of theirs should review now. Everything
 * here only decides. `followTick()` in follow.ts asks after each read of GitHub, and starts what comes out.
 */
import { connected, hasAgent, isActive, type Model, neverStarted } from "../shared/logic";
import type { AutoReviews, Key, Pull, Run } from "../shared/types";

const MIN = 60_000;
/** People and CodeRabbit write several comments in a row, and commits come in groups. One round for all of them. */
export const SETTLE = 2 * MIN;
export const RABBIT_WAIT = 20 * MIN;
/** So many of somebody's agents work on reviews at once. */
export const MAX_REVIEWS = 3;

/** How long nothing has happened on it. */
export const quietFor = (p: Pull, at: number) => at - Math.max(+new Date(p.updated), +new Date(p.lastCommit ?? 0));
/** The newest commit has settled. Checks and CodeRabbit may still find something, so they get longer. */
export function settled(p: Pull, at: number): boolean {
  const pending = p.checks === "PENDING" || p.rabbit?.state === "running";
  return quietFor(p, at) >= (pending ? RABBIT_WAIT : SETTLE);
}

/** What Lines remembers about one pull request while the setting is on. */
interface Mark {
  /** The request for their review that is open: when they had last reviewed it, or "" for never. null: nobody asks them. */
  asked: string | null;
  /** Since when it may start. */
  at: string;
  /** It had its start, or was ready before the setting was on. Only a new request changes that. */
  over: boolean;
}
export interface ReviewSetting {
  mode: Exclude<AutoReviews, "off">;
  since: string;
  /** Every login they have had since then: after a rename, the copy of GitHub has the one before for a while. */
  logins: string[];
  marks: Record<Key, Mark>;
}
export interface Start {
  on: Key;
  why: NonNullable<Run["auto"]>;
}

const ready = (p: Pull) => p.state === "open" && !p.draft && !p.conflicts && p.checks !== "FAILURE";
const reviewsOf = (m: Model, p: Pull) => m.w.runs.filter((r) => r.kind === "review" && r.pr === p.key);
/** On its way or at work. One that waits for an answer or for news does neither. */
export const reviewing = (runs: Run[]) => runs.filter((r) => r.kind === "review" && ["queued", "working"].includes(r.state)).length;

/** Whom GitHub's copy means by them. A login that somebody else on the team has by now isn't theirs any more. */
function names(m: Model, s: Pick<ReviewSetting, "logins">): Set<string> {
  return new Set([m.w.me, ...s.logins.filter((l) => !m.w.team.includes(l))]);
}
/** The request that is open. Each has a name of its own, also if they reviewed and were asked again between two reads. */
function request(p: Pull, me: Set<string>): string | null {
  if (!p.requested.some((l) => me.has(l))) return null;
  const last = p.reviews.flatMap((v) => (me.has(v.by) ? v.at : []));
  return last.sort().at(-1) ?? "";
}
/** A pull request that was there before the setting. What is ready by then has had its chance. */
const before = (m: Model, p: Pull, me: Set<string>, at: string, over = false): Mark => ({
  asked: request(p, me),
  at,
  over: over || ready(p) || reviewsOf(m, p).length > 0,
});

/** Somebody chooses. null: nothing to remember. */
export function choose(m: Model, was: ReviewSetting | null, mode: AutoReviews, now: string): ReviewSetting | null {
  if (mode === "off") return null;
  if (was?.mode === mode) return was;
  const s = { mode, since: now, logins: was?.logins ?? [m.w.me], marks: {} as ReviewSetting["marks"] };
  const me = names(m, s);
  for (const p of m.pulls) {
    if (p.state !== "open") continue;
    const old = was?.marks[p.key];
    // They were asked under the setting before, and that still counts.
    const waits = old && !old.over && old.asked !== null && old.asked === request(p, me);
    s.marks[p.key] = waits ? old : before(m, p, me, now, old?.over);
  }
  return s;
}

const repoOf = (k: Key) => k.split("#")[0];
/**
 * If the machine can start agents in this repo, going by the last one that began there. "failed": the last automatic review never
 * got a thread, for example because the repo isn't there. The next one would end the same way, so they wait until an agent
 * has started there or another machine is linked. "new": nobody knows yet, so one goes first. `runs`: newest first.
 */
function startsIn(m: Model, runs: Run[], repo?: string): "known" | "new" | "failed" {
  const { since } = m.w.dispatcher;
  const last = runs.find(
    (r) => r.on && hasAgent(r) && repoOf(r.on) === repo && (!since || r.created > since) && (r.thread || neverStarted(r)),
  );
  return !last ? "new" : last.thread ? "known" : "failed";
}

/** What should start now, oldest first, and what to remember from here on. `runs`: all of theirs, newest first. */
export function nextReviews(m: Model, was: ReviewSetting, runs: Run[], at: number): { setting: ReviewSetting; starts: Start[] } {
  const now = new Date(at).toISOString();
  const logins = was.logins.includes(m.w.me) ? was.logins : [...was.logins, m.w.me];
  const s: ReviewSetting = { ...was, logins, marks: { ...was.marks } };
  const me = names(m, s);
  const due: Pull[] = [];
  for (const p of m.pulls) {
    if (p.state === "merged") delete s.marks[p.key];
    if (p.state !== "open") continue;
    const asked = request(p, me);
    const old = s.marks[p.key];
    const own = reviewsOf(m, p);
    let mark: Mark;
    if (!old) mark = p.created < s.since || own.length ? before(m, p, me, now) : { asked, at: now, over: false };
    else if (asked !== null && asked !== old.asked) mark = { asked, at: now, over: false };
    else mark = { ...old, asked };
    // One that they sent themselves is a start too, and one that is still there takes care of a new request.
    if (own.some((r) => isActive(r) || r.created >= mark.at)) mark.over = true;
    s.marks[p.key] = mark;
    if (mark.over || (s.mode === "asked" && asked === null)) continue;
    if (!m.w.team.includes(p.author) || me.has(p.author) || p.outside || p.fork) continue;
    // Up to the last read, not up to now: while GitHub doesn't answer, everything looks quiet.
    if (!p.head || !ready(p) || !m.w.sync.at || !settled(p, Math.min(at, +new Date(m.w.sync.at)))) continue;
    if (p.reviews.some((v) => me.has(v.by) && v.commit === p.head)) continue;
    due.push(p);
  }
  const free = connected(m.w.dispatcher.at, at) ? Math.max(0, MAX_REVIEWS - reviewing(runs)) : 0;
  const starts: Start[] = [];
  const first = new Set(runs.filter((r) => r.auto && isActive(r) && !r.thread).map((r) => r.on && repoOf(r.on)));
  for (const p of due.sort((a, b) => (a.created < b.created ? -1 : 1))) {
    if (starts.length >= free) break;
    const repo = repoOf(p.key) as string;
    const how = startsIn(m, runs, repo);
    if (how === "failed" || (how === "new" && first.has(repo))) continue;
    first.add(repo);
    const mark = s.marks[p.key] as Mark;
    s.marks[p.key] = { ...mark, over: true };
    starts.push({ on: p.key, why: mark.asked === null ? "ready" : "asked" });
  }
  return { setting: s, starts };
}
