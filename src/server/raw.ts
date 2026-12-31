/** GitHub's own shapes, as our GraphQL fragments ask for them. */
export interface Ref {
  number: number;
  repository: { name: string };
}
interface Nodes<T> {
  nodes: (T | null)[];
}
interface RawBase {
  id: string;
  number: number;
  title: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  body: string | null;
  author: { login: string } | null;
  repository: { name: string; isPrivate?: boolean };
}
export interface RawIssue extends RawBase {
  __typename: "Issue";
  state: "OPEN" | "CLOSED";
  assignees: Nodes<{ login: string }>;
  parent: Ref | null;
  subIssues: { totalCount: number };
  blockedBy: Nodes<Ref>;
}
/** How many checks Lines reads of a commit. */
export const CHECKS = 60;
export interface RawContext {
  __typename: string;
  name?: string;
  title?: string | null;
  status?: string;
  conclusion?: string | null;
  context?: string;
  description?: string | null;
  state?: string;
}
export interface RawAnswer {
  author: { login: string } | null;
  createdAt: string;
  publishedAt?: string | null;
  /** Shortened when it is read, and only kept of the last one by each person. */
  body?: string;
}
/** How many of a thread's last comments are read. GitHub charges for the list, not for its length: 1 and 20 cost the same. */
export const LATEST = 10;
export interface RawThread {
  isResolved: boolean;
  path: string;
  line: number | null;
  comments: Nodes<{ author: { login: string } | null; body: string; url: string }>;
  /** The last `LATEST` comments, oldest first. `createdAt` is when it was drafted. Nobody else sees it before `publishedAt`, when the review is submitted. */
  latest: Nodes<RawAnswer>;
}
export interface RawReview {
  author: { login: string } | null;
  state: string;
  submittedAt: string | null;
  url?: string;
  /** Shortened when it is read. `findings` counts what CodeRabbit wrote only there. */
  body?: string;
  findings?: number;
  commit?: { oid: string } | null;
}
export interface RawPull extends RawBase {
  __typename: "PullRequest";
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  mergedAt: string | null;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  additions: number;
  deletions: number;
  reviewDecision: string | null;
  closingIssuesReferences: Nodes<Ref>;
  reviewRequests: Nodes<{ requestedReviewer: { login?: string } | null }>;
  /** The latest review of each person. GitHub leaves out whoever is asked again. `tidy` puts them back. */
  latestReviews: Nodes<RawReview>;
  /** Approvals and requested changes. They still count after the same person only comments. */
  opinions: Nodes<RawReview>;
  /** When somebody was asked for a review, the latest ones. */
  asks?: Nodes<{ createdAt?: string; requestedReviewer?: { login?: string } | null }>;
  /** The latest reviews by anybody, oldest first. Only `tidy` needs them. */
  looks?: Nodes<RawReview>;
  reviewThreads: Nodes<RawThread>;
  comments: Nodes<{ author: { login: string } | null; body: string; updatedAt: string }>;
  recent: Nodes<{ author: { login: string } | null; createdAt: string; url: string }>;
  headRefName: string;
  headRefOid: string | null;
  isCrossRepository: boolean;
  commits: Nodes<{ commit: { committedDate: string; statusCheckRollup: { state: string; contexts: Nodes<RawContext> } | null } }>;
}
export type Raw = RawIssue | RawPull;
export const rawKey = (r: Ref) => `${r.repository.name}#${r.number}`;
/** What an issue is linked to, as one short text to compare. */
export const links = (parent: Ref | null, below: number, blockers: number) => `${parent ? rawKey(parent) : ""} ${below} ${blockers}`;

/** What each person said last in a thread is all that the page shows. The other texts would only fill the database. */
const lastWords = (nodes: (RawAnswer | null)[]) =>
  nodes.map((c, i) => {
    if (!c) return c;
    const { body, ...rest } = c;
    const last = !nodes.slice(i + 1).some((x) => x?.author?.login === c.author?.login);
    return last && body ? { ...rest, body: body.slice(0, 1000) } : rest;
  });

/** The latest reviews of the people who are asked again. */
function askedAgain(r: RawPull): RawReview[] {
  const there = new Set(r.latestReviews.nodes.map((v) => v?.author?.login));
  const found = new Map<string, RawReview>();
  for (const v of r.looks?.nodes ?? []) if (v?.author && v.state !== "PENDING" && !there.has(v.author.login)) found.set(v.author.login, v);
  const asked = new Set(r.reviewRequests?.nodes.map((q) => q?.requestedReviewer?.login));
  return [...found].filter(([login]) => asked.has(login)).map(([, v]) => v);
}

const none = { nodes: [] };
/** Fills in what the short fragment leaves out, and keeps only what matters of the long review texts. */
export function tidy(raw: Raw): Raw {
  if (raw.__typename === "Issue") return raw;
  const { looks, ...r } = raw;
  const latestReviews = {
    nodes: [...r.latestReviews.nodes, ...askedAgain(raw)].map(
      (v) =>
        v && {
          ...v,
          body: v.body?.trim().slice(0, 60),
          findings: v.findings ?? v.body?.match(/<!-- actionable-architecture-row:start -->/g)?.length ?? 0,
        },
    ),
  };
  return {
    ...r,
    latestReviews,
    reviewRequests: r.reviewRequests ?? none,
    opinions: r.opinions ?? none,
    asks: r.asks ?? none,
    reviewThreads: r.reviewThreads
      ? { nodes: r.reviewThreads.nodes.map((t) => t && { ...t, ...(t.latest && { latest: { nodes: lastWords(t.latest.nodes) } }) }) }
      : none,
    comments: r.comments ?? none,
    recent: r.recent ?? none,
    commits: r.commits ?? none,
  };
}
