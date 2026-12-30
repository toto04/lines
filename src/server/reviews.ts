/**
 * Automatic reviews, for whoever has switched them on: which pull requests an agent of theirs should review now. Everything
 * here only decides. `followTick()` in follow.ts asks after each read of GitHub, and starts what comes out.
 */
import { connected, isActive, type Model, neverStarted, startsIn } from "../shared/logic";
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
  /** When they were last asked for a review of it, as far as Lines has seen, or "" for never. A later one is a new request. */
  asked: string;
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

/** Apart from the time it needs to go quiet. */
export const ready = (p: Pull) => p.state === "open" && !p.draft && !p.conflicts && p.checks !== "FAILURE";
const reviewsOf = (m: Model, p: Pull) => m.w.runs.filter((r) => r.kind === "review" && (r.pr === p.key || r.on === p.key));
/** On its way or at work. One that waits for an answer or for news does neither. */
export const reviewing = (runs: Run[]) => runs.filter((r) => r.kind === "review" && ["queued", "working"].includes(r.state)).length;

/** Whom GitHub's copy means by them. A login that somebody else on the team has by now isn't theirs any more. */
function names(m: Model, s: Pick<ReviewSetting, "logins">): Set<string> {
  return new Set([m.w.me, ...s.logins.filter((l) => !m.w.team.includes(l))]);
}
/** When they were asked for the review that is still open. null: nobody asks them. */
function request(p: Pull, me: Set<string>): string | null {
  const open = p.requested.filter((l) => me.has(l));
  // GitHub always says when. If it doesn't, one request can't be told from the next, and the first one counts.
  return open.length
    ? (open
        .map((l) => p.askedAt?.[l] ?? p.created)
        .sort()
        .at(-1) ?? null)
    : null;
}
/** A pull request that was there before the setting. What is ready by then has had its chance. */
const before = (m: Model, p: Pull, me: Set<string>, at: string, over = false): Mark => ({
  asked: request(p, me) ?? "",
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
    const waits = old && !old.over && request(p, me) === old.asked;
    s.marks[p.key] = waits ? old : before(m, p, me, now, old?.over);
  }
  return s;
}

const repoOf = (k: Key) => k.split("#")[0];
/** Whether an agent of theirs may review it by itself, apart from the time it needs to go quiet. */
function fits(m: Model, s: ReviewSetting, p: Pull, me: Set<string>): boolean {
  if (p.state !== "open" || !p.head || !ready(p) || (s.mode === "asked" && request(p, me) === null)) return false;
  if (!m.w.team.includes(p.author) || me.has(p.author) || p.outside || p.fork) return false;
  // It starts as soon as the repo is there.
  if (m.notHere("review", p.key)) return false;
  return !p.reviews.some((r) => me.has(r.by) && r.commit === p.head);
}
/** Lines started it and the machine hasn't taken it yet, so it can still be taken back. */
const untouched = (r: Run) => !!r.auto && r.state === "queued" && !r.tried && !r.thread;

/**
 * What should start now, oldest first, what shouldn't any more, and what to remember from here on. `runs`: all of theirs,
 * newest first. `was`: null if the setting is off.
 */
export function nextReviews(
  m: Model,
  was: ReviewSetting | null,
  runs: Run[],
  at: number,
): { setting: ReviewSetting | null; starts: Start[]; drops: Run[] } {
  const waiting = runs.filter(untouched);
  if (!was) return { setting: null, starts: [], drops: waiting };
  const now = new Date(at).toISOString();
  const logins = was.logins.includes(m.w.me) ? was.logins : [...was.logins, m.w.me];
  const s: ReviewSetting = { ...was, logins, marks: { ...was.marks } };
  const me = names(m, s);
  const due: Pull[] = [];
  const drops: Run[] = [];
  // GitHub may have another login for them that Lines doesn't know yet, and then their own pull requests look like somebody
  // else's. The first person always counts as the team, so for them this can't tell.
  const unknown = !m.w.team.includes(m.w.me);
  for (const p of m.pulls) {
    if (p.state === "merged") delete s.marks[p.key];
    if (p.state !== "open") continue;
    const asked = request(p, me);
    const old = s.marks[p.key];
    const own = reviewsOf(m, p);
    let mark: Mark;
    if (!old) mark = p.created < s.since || own.length ? before(m, p, me, now) : { asked: asked ?? "", at: now, over: false };
    else if (asked !== null && asked > old.asked) mark = { asked, at: now, over: false };
    else mark = old;
    const [last] = own;
    const back = own.find(untouched);
    if (back && !fits(m, s, p, me)) {
      // It never began, so it wasn't the one start.
      drops.push(back);
      mark = { ...mark, at: now, over: false };
    } else if (last && neverStarted(last) && last.created >= mark.at) mark = { ...mark, over: false };
    // One that they sent themselves is a start too, and one that is still there takes care of a new request.
    else if (own.some((r) => isActive(r) || r.created >= mark.at)) mark = { ...mark, over: true };
    s.marks[p.key] = mark;
    if (mark.over || unknown || !fits(m, s, p, me)) continue;
    // Up to the last read, not up to now: while GitHub doesn't answer, everything looks quiet.
    if (!m.w.sync.at || !settled(p, Math.min(at, +new Date(m.w.sync.at)))) continue;
    due.push(p);
  }
  const free = connected(m.w.dispatcher.at, at) ? Math.max(0, MAX_REVIEWS - reviewing(runs) + drops.length) : 0;
  const starts: Start[] = [];
  const first = new Set(runs.filter((r) => r.auto && isActive(r) && !r.thread).map((r) => r.on && repoOf(r.on)));
  // One that couldn't start goes to the back, so that it doesn't keep the others from their turn if it's the reason.
  const tried = (p: Pull) => runs.find((r) => r.on === p.key && neverStarted(r))?.updated ?? "";
  for (const p of due.sort((a, b) => tried(a).localeCompare(tried(b)) || a.created.localeCompare(b.created))) {
    if (starts.length >= free) break;
    const repo = repoOf(p.key) as string;
    const { how, again } = startsIn(runs, m.w.dispatcher, repo);
    if (how === "failed" && (again === null || at < again)) continue;
    if (how !== "known" && first.has(repo)) continue;
    first.add(repo);
    s.marks[p.key] = { ...(s.marks[p.key] as Mark), over: true };
    starts.push({ on: p.key, why: request(p, me) === null ? "ready" : "asked" });
  }
  return { setting: s, starts, drops };
}
