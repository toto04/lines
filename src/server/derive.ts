/** Turns GitHub's data into items with a plan, a CodeRabbit state and a short text. Pure functions. */
import { MIN_SUB_ISSUES, type PlanConfig, ROADS, SPARE_COLORS, STREAMS } from "../../config/plans";
import type { Finding, Item, Plan, Pull, Rabbit, RabbitState, Review } from "../shared/types";
import { type Raw, type RawIssue, type RawPull, rawKey } from "./raw";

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
  };
}

const MENTION = /(?:github\.com\/PoliNetworkOrg\/([\w.-]+)\/(?:issues|pull)\/(\d+))|(?:(?:PoliNetworkOrg\/)?([A-Za-z][\w.-]*))?#(\d+)/g;
function mentions(p: RawPull, known: Map<string, Raw>): string[] {
  const self = rawKey(p);
  const out = new Set<string>();
  for (const [, a, b, c, d] of (p.body ?? "").matchAll(MENTION)) {
    const k = `${a ?? c ?? p.repository.name}#${b ?? d}`;
    if (k !== self && known.has(k)) out.add(k);
  }
  return [...out];
}

export function derive(raws: Raw[], now = Date.now()): { plans: Plan[]; items: Item[] } {
  const all = new Map(raws.map((r) => [rawKey(r), r]));
  const roads: (PlanConfig & { auto?: boolean })[] = [...ROADS];
  const rootPlan = new Map<string, string>();
  for (const p of ROADS) for (const r of p.roots ?? []) rootPlan.set(r, p.id);
  const byRepo = new Map<string, string>();
  for (const p of STREAMS) for (const r of p.repos ?? []) byRepo.set(r, p.id);
  const wholeRepo = new Map(ROADS.flatMap((p) => (p.repos ?? []).map((r) => [r, p.id] as const)));
  const scopes = new Map([...ROADS, ...STREAMS].flatMap((p) => (p.scopes ?? []).map((s) => [s, p.id] as const)));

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
  let spare = 0;
  for (const i of issues) {
    const k = rawKey(i);
    if (i.parent || i.state !== "OPEN" || i.subIssues.totalCount < MIN_SUB_ISSUES || rootPlan.has(k) || wholeRepo.has(i.repository.name))
      continue;
    const name = shortTitle(i.title);
    const words = name.split(/[^\p{L}\d]+/u).filter(Boolean);
    const code = ((words[0]?.[0] ?? "?") + (words[1]?.[0] ?? words[0]?.[1] ?? "")).toUpperCase();
    roads.push({
      id: k.replace("#", "-").toLowerCase(),
      name,
      code,
      color: SPARE_COLORS[spare++ % SPARE_COLORS.length],
      roots: [k],
      auto: true,
    });
    rootPlan.set(k, k.replace("#", "-").toLowerCase());
  }

  const tree = new Map<string, string>();
  for (const i of issues) {
    const plan = rootPlan.get(rootOf(rawKey(i))) ?? wholeRepo.get(i.repository.name);
    if (plan) tree.set(rawKey(i), plan);
  }
  const fallback = (repo: string) => byRepo.get(repo) ?? "other";

  const place = (p: RawPull, refs: string[], closes: string[]): [string, Pull["via"]] => {
    if (login(p) === "dependabot" || /^\w+\(deps/.test(p.title)) return ["deps", "deps"];
    for (const c of closes) {
      const t = tree.get(c);
      if (t) return [t, "closes"];
    }
    const whole = wholeRepo.get(p.repository.name);
    if (whole) return [whole, "repo"];
    const scope = /^\w+\(([^)]+)\)/.exec(p.title)?.[1]?.toLowerCase();
    const s = scope && scopes.get(scope);
    if (s) return [s, "scope"];
    const votes = new Map<string, number>();
    for (const r of refs) {
      const t = tree.get(r);
      if (t) votes.set(t, (votes.get(t) ?? 0) + 1);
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
        plan: plan ?? fallback(r.repository.name),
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
      requested: open ? some(r.reviewRequests).flatMap((q) => q.requestedReviewer?.login ?? []) : [],
      reviews: open
        ? some(r.latestReviews)
            .filter((v) => v.author && !BOTS.has(v.author.login))
            .map((v): Review => ({ by: v.author?.login ?? "ghost", state: v.state as Review["state"], at: v.submittedAt ?? r.updatedAt }))
        : [],
      threads: open ? some(r.reviewThreads).filter((t) => !t.isResolved && t.comments.nodes[0]?.author?.login !== RABBIT).length : 0,
      rabbit: open && login(r) !== "dependabot" ? rabbit(r) : null,
      warning: open ? warning(r.body) : null,
    });
  }
  // Items in the kept set can point at ones that were dropped. The page needs every blocker to be there.
  const kept = new Set(items.map((i) => i.key));
  for (const i of items) {
    if (i.type === "issue") i.blockedBy = i.blockedBy.filter((b) => kept.has(b));
    else {
      i.closes = i.closes.filter((c) => kept.has(c));
      i.refs = i.refs.filter((c) => kept.has(c));
    }
  }
  const used = new Set(items.map((i) => i.plan));
  const plans: Plan[] = [
    ...roads.map((p): Plan => ({ id: p.id, name: p.name, code: p.code, road: true, color: p.color, root: p.roots?.[0] })),
    ...STREAMS.map((p): Plan => ({ id: p.id, name: p.name, code: p.code, road: false })),
  ].filter((p) => used.has(p.id));
  return { plans, items };
}
