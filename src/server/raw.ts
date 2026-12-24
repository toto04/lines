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
export interface RawThread {
  isResolved: boolean;
  path: string;
  line: number | null;
  comments: Nodes<{ author: { login: string } | null; body: string; url: string }>;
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
  latestReviews: Nodes<{ author: { login: string } | null; state: string; submittedAt: string | null }>;
  reviewThreads: Nodes<RawThread>;
  comments: Nodes<{ author: { login: string } | null; body: string; updatedAt: string }>;
  commits: Nodes<{ commit: { committedDate: string; statusCheckRollup: { state: string; contexts: Nodes<RawContext> } | null } }>;
}
export type Raw = RawIssue | RawPull;
export const rawKey = (r: Ref) => `${r.repository.name}#${r.number}`;
