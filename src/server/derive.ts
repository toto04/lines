/** Turns GitHub's data into items with a plan, a CodeRabbit state and a short text. Pure functions. */
import { MIN_SUB_ISSUES, type PlanConfig, ROADS, SPARE_COLORS, STREAMS } from "../../config/plans";
import type { Finding, Item, Key, OpenRoadmapRoot, Plan, PlanSetup, Pull, Rabbit, RabbitState, Review, Talk } from "../shared/types";
import { LATEST, type Raw, type RawIssue, type RawPull, type RawThread, rawKey } from "./raw";

const RABBIT = "coderabbitai";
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
export function excerpt(body: string | null): string {
  const b = (body ?? "").replace(/<!--[\s\S]*?-->|```[\s\S]*?```|<details>[\s\S]*?<\/details>/g, "");
  for (const raw of b.split("\n")) {
    if (/^\s*([#>|<!\-*[]|\d+\.|closes|fixes|part of|stacked|depends)/i.test(raw)) continue;
    const l = raw
      .trim()
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[`*]/g, "")
      .replaceAll("PoliNetworkOrg/", "");
    if (l.length < 25) continue;
    const s = /^.{25,230}?[.!?](?=\s|$)/.exec(l);
    return s?.[0] ?? (l.length < 230 ? l : `${l.slice(0, 225).replace(/\s\S*$/, "")}…`);
  }
  return "";
}

/** The first caution or warning box in a description. */
export function warning(body: string | null): string | null {
  const m = /\[!(?:CAUTION|WARNING)\][^\n]*((?:\n>[^\n]*)+)/.exec((body ?? "").replaceAll("\r", ""));
  return (
    m?.[1]
      ?.replace(/\n>\s*#*/g, " ")
      .replace(/\s+/g, " ")
      .replaceAll("PoliNetworkOrg/", "")
      .trim()
      .slice(0, 260) || null
  );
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

/** The latest review of each person. Commenting after an approval or a request for changes doesn't take it back. */
function reviews(p: RawPull): Review[] {
  const opinions = new Map(some(p.opinions).map((v) => [login(v), v]));
  return some(p.latestReviews)
    .filter((v) => v.author && !BOTS.has(v.author.login))
    .map((v) => {
      const opinion = (v.state === "COMMENTED" && opinions.get(login(v))) || v;
      return {
        by: login(v),
        state: opinion.state as Review["state"],
        at: v.submittedAt ?? p.updatedAt,
        decided: opinion.submittedAt ?? p.updatedAt,
        commit: v.commit?.oid ?? null,
      };
    });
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

/** What the team and CodeRabbit said. Everybody else is left out on purpose: see `Talk`. */
function talk(p: RawPull, team: Set<string>): Talk[] {
  const out: Talk[] = [];
  const add = (kind: Talk["kind"], from: string, last: string, at: string | null, url?: string) => {
    const counts = team.has(last) || (last === RABBIT && kind !== "comment");
    if (at && url && counts) out.push({ kind, from, last, at, url });
  };
  for (const t of some(p.reviewThreads)) {
    const first = t.comments.nodes[0];
    const last = heard(t, team);
    if (!t.isResolved && first && last) add("thread", login(first), login(last), last.publishedAt ?? last.createdAt, first.url);
  }
  for (const v of some(p.latestReviews)) {
    const by = login(v);
    // A review without a text of its own only carries threads. "LGTM" needs no answer.
    const says =
      by === RABBIT ? !!v.findings : v.state === "CHANGES_REQUESTED" || (v.body?.length ?? 0) > (v.state === "APPROVED" ? 20 : 0);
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

const MENTION = /(?:github\.com\/PoliNetworkOrg\/([\w.-]+)\/(?:issues|pull)\/(\d+))|(?:(?:PoliNetworkOrg\/)?([A-Za-z][\w.-]*))?#(\d+)/g;
/** Every PR and issue that a text of `of` names, in order. */
export function mentions(of: Raw, known: { has(k: Key): boolean }, text = of.body): Key[] {
  const self = rawKey(of);
  const out = new Set<string>();
  for (const [, a, b, c, d] of (text ?? "").matchAll(MENTION)) {
    const k = `${a ?? c ?? of.repository.name}#${b ?? d}`;
    if (k !== self && known.has(k)) out.add(k);
  }
  return [...out];
}
/** Lines like "Part of backend#306" and "Follow-up to admin#80" say it outright. */
const PART_OF = /^\W*(?:part of|follow[- ]?up (?:to|of|for)|continues)\b[^\n]*/gim;
const partOf = (r: Raw, known: { has(k: Key): boolean }) => mentions(r, known, (r.body?.match(PART_OF) ?? []).join("\n"));

export function derive(
  raws: Raw[],
  team: string[] = [],
  now = Date.now(),
  saved: PlanSetup[] = [],
): { plans: Plan[]; items: Item[]; openRoots: OpenRoadmapRoot[] } {
  const known = new Set(team);
  const all = new Map(raws.map((r) => [rawKey(r), r]));
  const setup = new Map(saved.map((s) => [s.id, s]));
  const roads: PlanConfig[] = [];
  const rootPlan = new Map<string, string>();
  const byRepo = new Map<string, string>();
  for (const p of STREAMS) for (const r of p.repos ?? []) byRepo.set(r, p.id);
  const wholeRepo = new Map(ROADS.flatMap((p) => (p.repos ?? []).map((r) => [r, p.id] as const)));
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
  ROADS.forEach(add);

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
  const configured = new Set(ROADS.map((p) => p.id));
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
  // What an agent chose comes first, then the config. A tag in a title only counts where nobody else wants the word.
  for (const l of [roads.filter((p) => setup.get(p.id)?.scopes), roads.filter((p) => configured.has(p.id)), STREAMS, roads])
    for (const p of l) for (const s of p.scopes ?? []) if (!scopes.has(s)) scopes.set(s, p.id);

  const tree = new Map<string, string>();
  for (const i of issues) {
    const plan = rootPlan.get(rootOf(rawKey(i))) ?? wholeRepo.get(i.repository.name);
    if (plan) tree.set(rawKey(i), plan);
  }
  const fallback = (repo: string) => byRepo.get(repo) ?? "other";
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
    const s = scopes.get(scopeOf(i.title) ?? "") ?? partOf(i, all).flatMap((r) => tree.get(r) ?? [])[0];
    if (s) loose.set(k, s);
  }

  const place = (p: RawPull, refs: string[], closes: string[]): [string, Pull["via"]] => {
    if (login(p) === "dependabot" || /^\w+\(deps/.test(p.title)) return ["deps", "deps"];
    for (const c of closes) {
      const t = tree.get(c) ?? loose.get(c);
      if (t) return [t, "closes"];
    }
    const whole = wholeRepo.get(p.repository.name);
    if (whole) return [whole, "repo"];
    const s = scopes.get(scopeOf(p.title) ?? "");
    if (s) return [s, "scope"];
    const said = partOf(p, all).flatMap((r) => tree.get(r) ?? [])[0];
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
  const holding = new Set(issues.filter((i) => i.state === "OPEN").flatMap((i) => some(i.blockedBy).map(rawKey)));
  const items: Item[] = [];
  const base = (r: Raw) => ({
    key: rawKey(r),
    title: shortTitle(r.title),
    author: login(r),
    created: r.createdAt,
    updated: r.updatedAt,
    closed: r.closedAt,
    excerpt: excerpt(r.body),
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
    if (!(open ? recent(r.updatedAt, 200) : recent(r.mergedAt ?? r.closedAt, 30))) continue;
    const refs = mentions(r, all);
    const closes = some(r.closingIssuesReferences)
      .map(rawKey)
      .filter((c) => all.has(c));
    const [plan, via] = place(r, refs, closes);
    const commit = r.commits.nodes[0]?.commit;
    const checks = commit?.statusCheckRollup?.state;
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
      checks: checks === "SUCCESS" ? "SUCCESS" : checks === "FAILURE" || checks === "ERROR" ? "FAILURE" : checks ? "PENDING" : null,
      conflicts: r.mergeable === "CONFLICTING",
      decision: r.reviewDecision,
      lastCommit: commit?.committedDate ?? null,
      branch: r.headRefName ?? "",
      head: r.headRefOid ?? null,
      outside: !!r.isCrossRepository && !known.has(login(r)),
      talk: open ? talk(r, known) : [],
      requested: open ? some(r.reviewRequests).flatMap((q) => q.requestedReviewer?.login ?? []) : [],
      reviews: open ? reviews(r) : [],
      threads: open ? some(r.reviewThreads).filter((t) => !t.isResolved && t.comments.nodes[0]?.author?.login !== RABBIT).length : 0,
      rabbit: open && login(r) !== "dependabot" ? rabbit(r) : null,
      warning: open ? warning(r.body) : null,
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
    ...STREAMS.map((p): Plan => ({ id: p.id, name: p.name, code: p.code, road: false })),
  ].filter((p) => used.has(p.id));
  return { plans, items, openRoots: [...openRoots.values()] };
}
