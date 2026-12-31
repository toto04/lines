/** Turns GitHub's data into items with a plan, a CodeRabbit state and a short text. Pure functions. */
import { ANSWERS, NOTHING_LEFT } from "../shared/logic";
import { finder, type Org, perOrg } from "../shared/org";
import type {
  Finding,
  Item,
  Key,
  OpenRoadmapRoot,
  Plan,
  PlanSetup,
  Pull,
  Rabbit,
  RabbitState,
  Review,
  Side,
  Talk,
  Task,
} from "../shared/types";
import { DEPS, type Layout, MIN_SUB_ISSUES, NO_LAYOUT, OTHER, type PlanConfig, SPARE_COLORS } from "./layout";
import { CHECKS, LATEST, type Raw, type RawAnswer, type RawContext, type RawIssue, type RawPull, type RawThread, rawKey } from "./raw";

const RABBIT = "coderabbitai";
/** The key as Lines has it, if it knows the record. */
type Find = (k: Key) => Key | undefined;
const BOTS = new Set([RABBIT, "copilot-pull-request-reviewer", "github-actions"]);
const login = (n: { author: { login: string } | null }) => n.author?.login.replace(/\[bot\]$/, "") ?? "ghost";
const some = <T>(n: { nodes: (T | null)[] }): T[] => n.nodes.filter((x): x is Awaited<T> & T => x !== null);

export function shortTitle(t: string): string {
  const s = t
    .replace(/^\w+(\([^)]*\))?!?:\s*/, "")
    .replace(/^(\[[^\]]*\]\s*)+/, "")
    .replace(/:? roadmap$/i, "")
    .trim();
  return s ? s[0]?.toUpperCase() + s.slice(1) : t;
}

/** "is not merged", "isn't merged", "never deployed": the opposite of what it waits for. */
const NOT = String.raw`(?:not|never|no|cannot)\b|\w+n[’']t\b`;
/** "don't wait until …", "not after …" */
const FREE = String.raw`(?<!(?:\bnot|n[’']t|\bnever|\bno need to)\s+)`;
/** "after backend#1 is merged and deployed", "once you merge backend#1". The names have to stand right there, or it's about something else. */
const AFTER = perOrg((org) => {
  const one = String.raw`(?:https://github\.com/${org.pattern}/[\w.-]+/(?:pull|issues)/\d+|(?:${org.pattern}/)?[\w.-]+#\d+)`;
  const some = String.raw`((?:(?:both|the|pull requests?|prs?)\s+){0,2}${one}(?:(?:\s*,\s*|\s*,?\s+and\s+)${one})*)`;
  return [
    new RegExp(
      String.raw`${FREE}\b(?:after|once|when|wait (?:until|for))\s+${some}\s+(?:(?!${NOT})[\w’']+\s+){0,3}(?:merged|deployed|live|released|production)\b`,
      "gi",
    ),
    new RegExp(String.raw`${FREE}\b(?:after|once|when)\s+(?:you\s+)?(?:merg|deploy|releas)\w*\s+${some}`, "gi"),
  ];
});
/**
 * What a to-do comes after, when only its text says so: "After backend#316 is deployed: …". Only the title, the reason and
 * what stands before the first step count. A condition inside one step doesn't hold up the others.
 */
export function afterIn(org: Org, t: Pick<Task, "title" | "why" | "detail" | "gates">, find: Find): Key[] {
  const intro = t.detail.split(/^\s*(?:(?:\d+[.)]|[-*+]|#+)\s|```)/m)[0] ?? "";
  // `web#2`, **web#2** and [web#2](…) are the same as web#2. A link with other words, or only #2, is where it leads.
  const text = [t.title, t.why, intro]
    .join("\n")
    .replace(/\[([^\]\n]*)\]\(([^)\s]*)\)/g, (_, label: string, url: string) =>
      /[\w.-]#\d/.test(label) ? label : url.replace(/(\/(?:pull|issues)\/\d+)[/#?].*/, "$1"),
    )
    .replace(/[`*<>]/g, "");
  const out = new Set<Key>();
  for (const said of AFTER(org).flatMap((r) => [...text.matchAll(r)].map((m) => m[1] ?? "")))
    for (const m of said.matchAll(/([\w.-]+)(?:\/(?:pull|issues)\/|#)(\d+)/gi)) {
      const k = find(`${m[1]}#${m[2]}`);
      if (k && !t.gates.includes(k)) out.add(k);
    }
  return [...out];
}

/** Tags that say what an issue is, not what it's about. */
const KINDS = /^(epic|roadmap|plan|tracking|umbrella|meta|wip|bug|feature|feature request|chore|design)$/i;
/** "[Switches] Roadmap: turn features on" has its plan's name in front. Nothing else about the title is as short. */
const tagged = (t: string) => {
  const tag = /^\[([^\]]+)\]\s*roadmap\b/i.exec(t.trim())?.[1]?.trim();
  return tag && !KINDS.test(tag) ? tag : null;
};
export function planName(t: string): string {
  const s = tagged(t) ?? shortTitle(shortTitle(t).replace(/^(roadmap|epic|plan):\s*/i, ""));
  return (s[0]?.toUpperCase() ?? "") + s.slice(1);
}
export function planCode(name: string): string {
  const words = name.split(/[^\p{L}\d]+/u).filter(Boolean);
  return ((words[0]?.[0] ?? "?") + (words[1]?.[0] ?? words[0]?.[1] ?? "")).toUpperCase();
}
export const planId = (root: Key) => root.replace("#", "-").toLowerCase();
/** The word in a title that says where work belongs: feat(groups): …, [Groups] …, [Groups · Search] … */
const scopeOf = (title: string) => (/^\w+\(([^)]+)\)/.exec(title)?.[1] ?? /^\[([^\]·|:/]+)/.exec(title)?.[1])?.trim().toLowerCase();

/** The first real sentence of a description. */
export function excerpt(org: Org, body: string | null): string {
  const b = (body ?? "").replace(/<!--[\s\S]*?-->|```[\s\S]*?```|<details>[\s\S]*?<\/details>/g, "");
  for (const raw of b.split("\n")) {
    if (/^\s*([#>|<!\-*[]|\d+\.|closes|fixes|part of|stacked|depends)/i.test(raw)) continue;
    const l = org.plain(
      raw
        .trim()
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/[`*]/g, ""),
    );
    if (l.length < 25) continue;
    const s = /^.{25,230}?[.!?](?=\s|$)/.exec(l);
    return s?.[0] ?? (l.length < 230 ? l : `${l.slice(0, 225).replace(/\s\S*$/, "")}…`);
  }
  return "";
}

/** The first caution or warning box in a description. */
export function warning(org: Org, body: string | null): string | null {
  const m = /\[!(?:CAUTION|WARNING)\][^\n]*((?:\n>[^\n]*)+)/.exec((body ?? "").replaceAll("\r", ""));
  const text = m?.[1]?.replace(/\n>\s*#*/g, " ").replace(/\s+/g, " ");
  return (text && org.plain(text).trim().slice(0, 260)) || null;
}

/** "Next included review available in 1 hour and 5 minutes" counts from the comment's last edit. */
export function liftTime(body: string, updatedAt: string): string | null {
  const m = /available in\s+\**([^.*\n]+)/i.exec(body);
  if (!m?.[1]) return null;
  let s = 0;
  for (const [, n, u] of m[1].matchAll(/(\d+)\s*(day|hour|minute|second)/gi))
    s += Number(n) * ({ day: 86400, hour: 3600, minute: 60, second: 1 }[(u as string).toLowerCase()] ?? 0);
  return s ? new Date(+new Date(updatedAt) + s * 1000).toISOString() : null;
}

function finding(t: RawPull["reviewThreads"]["nodes"][number]): Finding | null {
  const c = t?.comments.nodes[0];
  if (!t || !c) return null;
  // The first line holds labels (severity, area, effort). The finding is the first bold line of its own.
  let text = c.body.replace(/<!--[\s\S]*?-->/g, "");
  for (let was = ""; was !== text; ) {
    was = text;
    text = text.replace(/<details>(?:(?!<details>)[\s\S])*?<\/details>/g, "");
  }
  text = text.replace(/<[^>]+>/g, "").trim();
  const [labels = "", ...rest] = text.split("\n");
  const title = /^\*\*(.+?)\*\*\s*$/m.exec(rest.join("\n"))?.[1] ?? rest.find((l) => l.trim().length > 12) ?? labels;
  return {
    path: t.path,
    line: t.line,
    title: title.replace(/[`*_]/g, "").replace(/\s+/g, " ").trim().slice(0, 200),
    severity: /(?<![a-z])(Critical|Major|Minor|Trivial|Nitpick)(?![a-z])/i.exec(labels)?.[1]?.toLowerCase() ?? null,
    url: c.url,
  };
}

export function rabbit(p: RawPull): Rabbit {
  const threads = some(p.reviewThreads).filter((t) => t.comments.nodes[0]?.author?.login === RABBIT);
  const open = threads.filter((t) => !t.isResolved);
  const contexts = p.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
  const check = contexts.find((c) => /coderabbit/i.test(c?.name ?? c?.context ?? ""));
  const says = `${check?.title ?? ""} ${check?.description ?? ""}`;
  const reviewed = threads.length > 0 || some(p.latestReviews).some((r) => r.author?.login === RABBIT);
  const comment = some(p.comments).filter((c) => c.author?.login === RABBIT);
  let state: RabbitState = "none";
  if (check) {
    if (/rate limit/i.test(says)) state = "limited";
    else if (/paused/i.test(says)) state = "paused";
    else if (/skipped/i.test(says)) state = "skipped";
    else if ((check.status && check.status !== "COMPLETED") || check.state === "PENDING") state = "running";
    else state = open.length ? "found" : "clean";
  } else if (open.length) state = "found";
  // They can't be resolved, so they count until the commit they are about is replaced.
  const wrote = some(p.latestReviews).find((r) => r.author?.login === RABBIT);
  const said = state === "limited" ? comment.find((c) => /available in/i.test(c.body)) : undefined;
  return {
    state,
    open: open.length,
    total: threads.length,
    lifts: said ? liftTime(said.body, said.updatedAt) : null,
    stale: reviewed && (!check || ["limited", "paused", "skipped"].includes(state)),
    findings: open
      .map(finding)
      .filter((x) => x !== null)
      .slice(0, 40),
    extra: wrote?.commit && wrote.commit.oid === p.headRefOid ? (wrote.findings ?? 0) : 0,
  };
}

/**
 * How the checks went. A new run often cancels the one before it, and GitHub's summary stays a failure even when the new one
 * succeeds. So a cancelled run doesn't count when another one with its name succeeded or still goes on.
 */
export function checks(p: RawPull): Pull["checks"] {
  const all = p.commits.nodes[0]?.commit.statusCheckRollup;
  if (!all) return null;
  if (all.state === "SUCCESS") return "SUCCESS";
  if (all.state !== "FAILURE" && all.state !== "ERROR") return "PENDING";
  const runs = all.contexts.nodes.filter((c) => c !== null);
  const goes = (c: RawContext) => (c.status && c.status !== "COMPLETED") || c.state === "PENDING" || c.state === "EXPECTED";
  const good = (c: RawContext) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion ?? c.state ?? "");
  const replaced = (c: RawContext) =>
    c.conclusion === "CANCELLED" && !!c.name && runs.some((x) => x.name === c.name && (goes(x) || x.conclusion === "SUCCESS"));
  // Lines reads only the first ones, so a failure that it can't see stays one.
  if (!runs.some(replaced) || runs.length >= CHECKS || !runs.every((c) => goes(c) || good(c) || replaced(c))) return "FAILURE";
  return runs.some(goes) ? "PENDING" : "SUCCESS";
}

/** The latest review of each person. Commenting after an approval or a request for changes doesn't take it back. */
function reviews(p: RawPull): Review[] {
  const opinions = new Map(some(p.opinions).map((v) => [login(v), v]));
  const threads = (by: string, isResolved: boolean) =>
    some(p.reviewThreads).filter((t) => t.isResolved === isResolved && t.comments.nodes[0]?.author?.login === by).length;
  return some(p.latestReviews)
    .filter((v) => v.author && !BOTS.has(v.author.login))
    .map((v) => {
      const opinion = (v.state === "COMMENTED" && opinions.get(login(v))) || v;
      const [left, settled] = [threads(login(v), false), threads(login(v), true)];
      return {
        by: login(v),
        state: opinion.state as Review["state"],
        at: v.submittedAt ?? p.updatedAt,
        decided: opinion.submittedAt ?? p.updatedAt,
        commit: v.commit?.oid ?? null,
        own: !!v.body?.trim() || left + settled > 0,
        left,
        settled,
      };
    });
}

/** When each person whose review is still open was asked for it. */
function askedAt(p: RawPull): Record<string, string> {
  const asked = new Set(some(p.reviewRequests).map((q) => q.requestedReviewer?.login));
  const at: Record<string, string> = {};
  for (const { requestedReviewer, createdAt } of some(p.asks ?? { nodes: [] })) {
    const who = requestedReviewer?.login;
    if (who && createdAt && asked.has(who) && createdAt > (at[who] ?? "")) at[who] = createdAt;
  }
  return at;
}

/**
 * The last comment in a thread that counts. CodeRabbit answers anybody who mentions it, so its answer to a stranger is
 * passed over like the stranger's own comment. It answers whoever spoke before it, or nobody if it opened the thread.
 */
function heard(t: RawThread, team: Set<string>) {
  // Copies from before Lines asked for this don't have it.
  const said = some(t.latest ?? { nodes: [] });
  const first = t.comments.nodes[0];
  const opened = !!first && login(first) === RABBIT && said.length < LATEST;
  return said.findLast((c, i) => {
    if (login(c) !== RABBIT) return team.has(login(c));
    const asked = said.slice(0, i).findLast((x) => login(x) !== RABBIT);
    return asked ? team.has(login(asked)) : opened;
  });
}

/** What somebody wrote in a comment, as one short text without its formatting. */
function words(body = ""): string {
  const text = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/```[\s\S]*?(```|$)/g, " … ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*]|^\s*[#>]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 280 ? `${text.slice(0, 275).replace(/\s\S*$/, "")}…` : text;
}

/**
 * The two sides of a thread in which both have answered `ANSWERS` times. Whoever speaks after the other one answers, however
 * many comments that takes. Only the author and whoever opened the thread count: with an agent of the author as its reviewer,
 * both write with the same account, and nobody can tell them apart. Lines reads the last `LATEST` comments, and that is enough.
 * GitHub doesn't say when a thread was opened again, so one that was resolved in between isn't counted from zero.
 */
function sides(t: RawThread, author: string, team: Set<string>): Side[] | undefined {
  const first = t.comments.nodes[0];
  const from = first ? login(first) : author;
  if (from === author || !team.has(from) || !team.has(author)) return;
  const said = some(t.latest ?? { nodes: [] }).filter((c) => login(c) === from || login(c) === author);
  const answers = said.filter((c, i) => i > 0 && login(c) !== login(said[i - 1] as RawAnswer));
  const when = (c: RawAnswer) => c.publishedAt ?? c.createdAt;
  const both = [from, author].map((by): Side => {
    const last = said.findLast((c) => login(c) === by);
    return {
      by,
      text: words(last?.body),
      at: last ? when(last) : "",
      answers: answers.filter((c) => login(c) === by).map(when),
    };
  });
  return both.every((s) => s.answers.length >= ANSWERS) ? both : undefined;
}

/** What the team and CodeRabbit said. Everybody else is left out on purpose: see `Talk`. */
function talk(p: RawPull, team: Set<string>): Talk[] {
  const out: Talk[] = [];
  const add = (kind: Talk["kind"], from: string, last: string, at: string | null, url?: string, stuck?: Side[]) => {
    const counts = team.has(last) || (last === RABBIT && kind !== "comment");
    if (at && url && counts) out.push({ kind, from, last, at, url, ...(stuck && { stuck }) });
  };
  for (const t of some(p.reviewThreads)) {
    const first = t.comments.nodes[0];
    const last = heard(t, team);
    if (!t.isResolved && first && last)
      add("thread", login(first), login(last), last.publishedAt ?? last.createdAt, first.url, sides(t, login(p), team));
  }
  for (const v of some(p.latestReviews)) {
    const by = login(v);
    // A review without a text of its own only carries threads. "LGTM" needs no answer.
    const says =
      by === RABBIT
        ? !!v.findings
        : v.state === "CHANGES_REQUESTED" || (v.body?.trim() !== NOTHING_LEFT && (v.body?.length ?? 0) > (v.state === "APPROVED" ? 20 : 0));
    if (says) add("review", by, by, v.submittedAt, v.url);
  }
  for (const c of some(p.recent)) add("comment", login(c), login(c), c.createdAt, c.url);
  return out;
}

/** Who reviews what, most often first. */
export function reviewers(raws: Raw[], team: string[]): { team: string[]; reviewers: Record<string, string[]> } {
  const known = new Set(team);
  const all = new Map<string, number>();
  const repos = new Map<string, Map<string, number>>();
  for (const p of raws) {
    if (p.__typename !== "PullRequest") continue;
    const repo = repos.get(p.repository.name) ?? new Map<string, number>();
    repos.set(p.repository.name, repo);
    for (const v of some(p.latestReviews)) {
      const u = login(v);
      if (!known.has(u) || u === login(p)) continue;
      all.set(u, (all.get(u) ?? 0) + 1);
      repo.set(u, (repo.get(u) ?? 0) + 1);
    }
  }
  const order = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).map(([u]) => u);
  return {
    team: [...new Set([...order(all), ...team])],
    reviewers: Object.fromEntries([...repos].filter(([, m]) => m.size).map(([r, m]) => [r, order(m)])),
  };
}

/** Every PR and issue that a text of `of` names, in order. */
export function mentions(org: Org, of: Raw, find: Find, text = of.body): Key[] {
  const out = new Set<string>();
  for (const { repo = of.repository.name, number } of org.refs(text ?? "")) {
    const k = find(`${repo}#${number}`);
    if (k && k !== rawKey(of)) out.add(k);
  }
  return [...out];
}
/** Lines like "Part of backend#306" and "Follow-up to admin#80" say it outright. */
const PART_OF = /^\W*(?:part of|follow[- ]?up (?:to|of|for)|continues)\b[^\n]*/gim;
const partOf = (org: Org, r: Raw, find: Find) => mentions(org, r, find, (r.body?.match(PART_OF) ?? []).join("\n"));

/** Threads that are resolved count too. They can be all that is left of it. */
const seenIn = (r: Rabbit) => r.state !== "none" || r.total > 0;
/** Whether anybody has set CodeRabbit up here. Without it, nothing on the page should speak of it. */
const usesRabbit = (raws: Raw[]) =>
  raws.some(
    (r) =>
      r.__typename === "PullRequest" &&
      ([...some(r.latestReviews), ...some(r.comments ?? { nodes: [] })].some((x) => login(x) === RABBIT) || seenIn(rabbit(r))),
  );

/** "live-audience" is "Live audience". */
const repoName = (repo: string) => {
  const s = repo.replace(/[-_]+/g, " ").trim();
  return s ? s[0]?.toUpperCase() + s.slice(1) : repo;
};
/** The groups for work that no plan has, in the order the page shows them, and which one a repo's work goes to. */
function groupsOf(raws: Raw[], layout: Layout, whole: ReadonlyMap<string, string>) {
  const byRepo = new Map(layout.groups.flatMap((p) => (p.repos ?? []).map((r) => [r, p.id] as const)));
  const rest = byRepo.get("*");
  const own = rest
    ? []
    : [...new Set(raws.map((r) => r.repository.name))]
        .filter((r) => !byRepo.has(r) && !whole.has(r))
        .sort((a, b) => a.localeCompare(b))
        .map((r): PlanConfig => ({ id: `repo:${r}`, name: repoName(r), code: planCode(r), repos: [r] }));
  for (const p of own) for (const r of p.repos ?? []) byRepo.set(r, p.id);
  const last = [DEPS, OTHER].map((p) => layout.groups.find((g) => g.id === p.id) ?? p);
  return {
    groups: [...layout.groups.filter((g) => !last.includes(g)), ...own, ...last],
    fallback: (repo: string) => byRepo.get(repo) ?? rest ?? OTHER.id,
  };
}

export interface Setting {
  org: Org;
  team?: string[];
  now?: number;
  layout?: Layout;
  /** What agents changed about plans. */
  saved?: PlanSetup[];
  /** What an order or a to-do is about. It stays while it's open, however old it is. */
  tied?: ReadonlySet<Key>;
}
export function derive(
  raws: Raw[],
  { org, team = [], now = Date.now(), layout = NO_LAYOUT, saved = [], tied = new Set() }: Setting,
): { plans: Plan[]; items: Item[]; openRoots: OpenRoadmapRoot[] } {
  const known = new Set(team);
  const all = new Map(raws.map((r) => [rawKey(r), r]));
  const find = finder(all);
  const setup = new Map(saved.map((s) => [s.id, s]));
  const roads: PlanConfig[] = [];
  const rootPlan = new Map<string, string>();
  const wholeRepo = new Map(layout.plans.flatMap((p) => (p.repos ?? []).map((r) => [r, p.id] as const)));
  const { groups, fallback } = groupsOf(raws, layout, wholeRepo);
  const hasRabbit = usesRabbit(raws);
  /** Adds a plan the way an agent has set it up. An issue that is in one already stays there. */
  const add = (p: PlanConfig) => {
    const s = setup.get(p.id);
    const roots = [...new Set([...(p.roots ?? []), ...(s?.also ?? [])])].filter((k) => !rootPlan.has(k));
    for (const k of roots) rootPlan.set(k, p.id);
    roads.push({
      ...p,
      roots,
      name: s?.name ?? p.name,
      code: s?.code ?? (s?.name ? planCode(s.name) : p.code),
      color: s?.color ?? p.color,
      scopes: s?.scopes ?? p.scopes,
    });
  };
  layout.plans.forEach(add);

  /** Top of an issue's tree, or a known root on the way up. */
  const rootOf = (k: string): string => {
    const seen = new Set<string>();
    let at = k;
    for (;;) {
      seen.add(at);
      const r = all.get(at);
      if (rootPlan.has(at) || r?.__typename !== "Issue" || !r.parent) return at;
      const up = rawKey(r.parent);
      if (seen.has(up) || !all.has(up)) return at;
      at = up;
    }
  };

  const issues = raws.filter((r): r is RawIssue => r.__typename === "Issue");
  const configured = new Set(layout.plans.map((p) => p.id));
  const below = (k: Key | null) => {
    const r = k && all.get(k);
    return r && r.__typename === "Issue" ? r.subIssues.totalCount : 0;
  };
  // Only a plan that exists can take others in.
  const joined = new Set(saved.filter((s) => configured.has(s.id) || below(s.root)).flatMap((s) => s.also ?? []));
  let spare = 0;
  // Oldest first, and closed ones too: a plan keeps its colour whatever happens to the others.
  for (const i of [...issues].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))) {
    const k = rawKey(i);
    const enough = setup.has(planId(k)) ? 1 : MIN_SUB_ISSUES;
    if (i.parent || i.subIssues.totalCount < enough || wholeRepo.has(i.repository.name) || rootPlan.has(k)) continue;
    const color = SPARE_COLORS[spare++ % SPARE_COLORS.length];
    if (joined.has(k)) continue;
    const name = planName(i.title);
    const tag = tagged(i.title)?.toLowerCase();
    add({ id: planId(k), name, code: planCode(name), color, roots: [k], scopes: tag ? [tag] : [] });
  }
  const scopes = new Map<string, string>();
  // What an agent chose comes first, then the layout. A tag in a title only counts where nobody else wants the word.
  for (const l of [roads.filter((p) => setup.get(p.id)?.scopes), roads.filter((p) => configured.has(p.id)), groups, roads])
    for (const p of l) for (const s of p.scopes ?? []) if (!scopes.has(s)) scopes.set(s, p.id);

  const tree = new Map<string, string>();
  for (const i of issues) {
    const plan = rootPlan.get(rootOf(rawKey(i))) ?? wholeRepo.get(i.repository.name);
    if (plan) tree.set(rawKey(i), plan);
  }
  /** When the last issue of a plan's tree was closed. Nothing while one is open. */
  const treeEnded = new Map<string, string>();
  for (const i of issues) {
    const plan = tree.get(rawKey(i));
    if (!plan || rootPlan.has(rawKey(i))) continue;
    const end = i.state === "OPEN" ? "9" : (i.closedAt ?? "");
    if (end > (treeEnded.get(plan) ?? "")) treeEnded.set(plan, end);
  }

  /** Issues that belong to a plan without being in its tree. Only the team's: anybody can open an issue with a tag. */
  const loose = new Map<string, string>();
  for (const i of issues) {
    const k = rawKey(i);
    if (tree.has(k) || (known.size && !known.has(login(i)))) continue;
    const s = scopes.get(scopeOf(i.title) ?? "") ?? partOf(org, i, find).flatMap((r) => tree.get(r) ?? [])[0];
    if (s) loose.set(k, s);
  }

  const place = (p: RawPull, refs: string[], closes: string[]): [string, Pull["via"]] => {
    if (login(p) === "dependabot" || /^\w+\(deps/.test(p.title)) return [DEPS.id, "deps"];
    for (const c of closes) {
      const t = tree.get(c) ?? loose.get(c);
      if (t) return [t, "closes"];
    }
    const whole = wholeRepo.get(p.repository.name);
    if (whole) return [whole, "repo"];
    const s = scopes.get(scopeOf(p.title) ?? "");
    if (s) return [s, "scope"];
    const said = partOf(org, p, find).flatMap((r) => tree.get(r) ?? [])[0];
    if (said) return [said, "says"];
    // A mention is only a guess. It counts for work from the plan's own time, or one that names an old issue in passing
    // would bring a finished plan back.
    const at = p.mergedAt ?? p.closedAt ?? "8";
    const votes = new Map<string, number>();
    for (const r of refs) {
      const t = tree.get(r);
      if (t && at <= (treeEnded.get(t) ?? "9")) votes.set(t, (votes.get(t) ?? 0) + 1);
    }
    const top = [...votes].sort((a, b) => b[1] - a[1])[0];
    return top ? [top[0], "mentions"] : [fallback(p.repository.name), "repo"];
  };

  const recent = (t: string | null, days: number) => !!t && now - +new Date(t) < days * 864e5;
  /** Open issues that hold something else up stay, however old they are. */
  const holding = new Set([...tied, ...issues.filter((i) => i.state === "OPEN").flatMap((i) => some(i.blockedBy).map(rawKey))]);
  const items: Item[] = [];
  const base = (r: Raw) => ({
    key: rawKey(r),
    title: shortTitle(r.title),
    author: login(r),
    created: r.createdAt,
    updated: r.updatedAt,
    closed: r.closedAt,
    excerpt: excerpt(org, r.body),
  });
  for (const r of raws) {
    const k = rawKey(r);
    if (r.__typename === "Issue") {
      if (rootPlan.has(k)) continue;
      const plan = tree.get(k);
      if (!plan && !(r.state === "OPEN" && holding.has(k)) && !(r.state === "OPEN" ? recent(r.updatedAt, 200) : recent(r.closedAt, 30)))
        continue;
      items.push({
        ...base(r),
        type: "issue",
        open: r.state === "OPEN",
        plan: plan ?? loose.get(k) ?? fallback(r.repository.name),
        tree: !!plan,
        assignees: some(r.assignees).map((a) => a.login),
        blockedBy: some(r.blockedBy)
          .map(rawKey)
          .filter((b) => all.has(b)),
      });
      continue;
    }
    const open = r.state === "OPEN";
    if (!(open ? tied.has(k) || recent(r.updatedAt, 200) : recent(r.mergedAt ?? r.closedAt, 30))) continue;
    const refs = mentions(org, r, find);
    const closes = some(r.closingIssuesReferences)
      .map(rawKey)
      .filter((c) => all.has(c));
    const [plan, via] = place(r, refs, closes);
    const commit = r.commits.nodes[0]?.commit;
    items.push({
      ...base(r),
      type: "pull",
      state: open ? "open" : r.state === "MERGED" ? "merged" : "closed",
      plan,
      via,
      merged: r.mergedAt,
      lines: r.additions + r.deletions,
      closes,
      refs: refs.slice(0, 10),
      draft: r.isDraft,
      checks: checks(r),
      conflicts: r.mergeable === "CONFLICTING",
      decision: r.reviewDecision,
      lastCommit: commit?.committedDate ?? null,
      branch: r.headRefName ?? "",
      head: r.headRefOid ?? null,
      fork: !!r.isCrossRepository,
      outside: !!r.isCrossRepository && !known.has(login(r)),
      talk: open ? talk(r, known) : [],
      requested: open ? some(r.reviewRequests).flatMap((q) => q.requestedReviewer?.login ?? []) : [],
      // Lines doesn't read who is in it, and GitHub may not even say which one it is.
      askedTeam: open && some(r.reviewRequests).some((q) => !q.requestedReviewer?.login),
      wasAsked: open && some(r.asks ?? { nodes: [] }).length > 0,
      reviews: open ? reviews(r) : [],
      ...(open ? { askedAt: askedAt(r) } : {}),
      threads: open ? some(r.reviewThreads).filter((t) => !t.isResolved && t.comments.nodes[0]?.author?.login !== RABBIT).length : 0,
      rabbit: open && hasRabbit && login(r) !== "dependabot" ? rabbit(r) : null,
      warning: open ? warning(org, r.body) : null,
    });
  }
  const openRoots = new Map<string, OpenRoadmapRoot>();
  for (const [key, plan] of rootPlan) {
    const r = all.get(key);
    if (r?.__typename === "Issue" && r.state === "OPEN") openRoots.set(key, { key, title: shortTitle(r.title), plan });
  }
  // Keep the open roots that hold up work even though they have no item of their own.
  const kept = new Set(items.map((i) => i.key));
  for (const i of items) {
    if (i.type === "issue") i.blockedBy = i.blockedBy.filter((b) => kept.has(b) || openRoots.has(b));
    else {
      i.closes = i.closes.filter((c) => kept.has(c));
      i.refs = i.refs.filter((c) => kept.has(c));
    }
  }
  const used = new Set(items.map((i) => i.plan));
  const plans: Plan[] = [
    ...roads.map(
      (p): Plan => ({
        id: p.id,
        name: p.name,
        code: p.code,
        road: true,
        color: p.color,
        root: p.roots?.[0],
        roots: p.roots,
        rootOpen: p.roots?.some((k) => all.get(k)?.state === "OPEN"),
        scopes: p.scopes,
      }),
    ),
    ...groups.map((p): Plan => ({ id: p.id, name: p.name, code: p.code, road: false })),
  ].filter((p) => used.has(p.id));
  return { plans, items, openRoots: [...openRoots.values()] };
}
