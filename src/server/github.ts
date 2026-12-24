/** Reads the organization from GitHub. Nothing here writes to GitHub. */
import { env } from "./env";
import type { Raw } from "./raw";

const BASE = "id number title createdAt updatedAt closedAt body author{login} repository{name isPrivate}";
const ISSUE = `fragment I on Issue{__typename ${BASE} state assignees(first:6){nodes{login}} parent{number repository{name}} subIssues{totalCount} blockedBy(first:30){nodes{number repository{name}}}}`;
const PULL = `fragment P on PullRequest{__typename ${BASE} state isDraft mergedAt mergeable additions deletions reviewDecision
closingIssuesReferences(first:20){nodes{number repository{name}}}
reviewRequests(first:10){nodes{requestedReviewer{... on User{login}}}}
latestReviews(first:15){nodes{author{login} state submittedAt}}
reviewThreads(first:100){nodes{isResolved path line comments(first:1){nodes{author{login} body url}}}}
comments(first:12){nodes{author{login} body updatedAt}}
commits(last:1){nodes{commit{committedDate statusCheckRollup{state contexts(first:60){nodes{__typename ... on CheckRun{name title status conclusion} ... on StatusContext{context description state}}}}}}}}`;

export class GitHubError extends Error {}
export let quota = { remaining: Number.POSITIVE_INFINITY, resetAt: "" };

async function gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  let last = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await Bun.sleep(1500 * 2 ** attempt);
    let res: Response;
    try {
      res = await fetch("https://api.github.com/graphql", {
        method: "POST",
        headers: { authorization: `Bearer ${env.githubToken}`, "content-type": "application/json", "user-agent": "lines" },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(45_000),
      });
    } catch (e) {
      last = String(e);
      continue;
    }
    if (res.status === 401) throw new GitHubError("GitHub refused the token");
    if (res.status === 403 || res.status === 429) throw new GitHubError("GitHub's rate limit is used up");
    const body = (await res.json().catch(() => null)) as {
      data?: T & { rateLimit?: typeof quota };
      errors?: { message: string; type?: string }[];
    } | null;
    if (body?.data) {
      if (body.data.rateLimit) quota = body.data.rateLimit;
      return body.data;
    }
    last = body?.errors?.[0]?.message ?? `HTTP ${res.status}`;
    if (body?.errors?.some((x) => x.type === "RATE_LIMITED")) throw new GitHubError("GitHub's rate limit is used up");
  }
  throw new GitHubError(`GitHub didn't answer: ${last}`);
}

interface Page<T> {
  nodes: (T | null)[];
  pageInfo: { hasNextPage: boolean; endCursor: string };
}
const wanted = (r: { name: string; isPrivate?: boolean }) => !env.skipRepos.includes(r.name) && (env.privateRepos || !r.isPrivate);
const keep = (r: Raw | null): r is Raw => !!r?.repository && wanted(r.repository);

async function repos(): Promise<string[]> {
  const out: string[] = [];
  let c: string | null = null;
  do {
    const d: { organization: { repositories: Page<{ name: string; isPrivate: boolean }> } } = await gql(
      "query($o:String!,$c:String){rateLimit{remaining resetAt} organization(login:$o){repositories(first:100,after:$c){nodes{name isPrivate} pageInfo{hasNextPage endCursor}}}}",
      { o: env.org, c },
    );
    const p = d.organization.repositories;
    for (const n of p.nodes) if (n && wanted(n)) out.push(n.name);
    c = p.pageInfo.hasNextPage ? p.pageInfo.endCursor : null;
  } while (c);
  return out;
}

async function pages(repo: string, field: string, frag: string, name: string, size: number, args: string, until?: string): Promise<Raw[]> {
  const out: Raw[] = [];
  let c: string | null = null;
  do {
    const d: { repository: Record<string, Page<Raw>> } = await gql(
      `query($o:String!,$r:String!,$c:String){rateLimit{remaining resetAt} repository(owner:$o,name:$r){${field}(first:${size},after:$c,${args}){nodes{...${name}} pageInfo{hasNextPage endCursor}}}} ${frag}`,
      { o: env.org, r: repo, c },
    );
    const p = d.repository[field] as Page<Raw>;
    out.push(...p.nodes.filter(keep));
    const last = p.nodes.at(-1);
    c = p.pageInfo.hasNextPage && !(until && last && last.updatedAt < until) ? p.pageInfo.endCursor : null;
  } while (c);
  return out;
}

/** Every issue, every open PR, and the PRs touched in the last `days`. */
export async function fetchAll(days: number): Promise<Raw[]> {
  const until = new Date(Date.now() - days * 864e5).toISOString();
  const queue = await repos();
  const out: Raw[] = [];
  const recent = "orderBy:{field:UPDATED_AT,direction:DESC}";
  await Promise.all(
    Array.from({ length: 5 }, async () => {
      for (let r = queue.pop(); r; r = queue.pop()) {
        out.push(...(await pages(r, "issues", ISSUE, "I", 50, recent)));
        out.push(...(await pages(r, "pullRequests", PULL, "P", 20, "states:[OPEN]")));
        out.push(...(await pages(r, "pullRequests", PULL, "P", 20, `states:[MERGED,CLOSED],${recent}`, until)));
      }
    }),
  );
  return out;
}

/** Issues and PRs updated since `iso`. */
export async function fetchSince(iso: string): Promise<Raw[]> {
  const out: Raw[] = [];
  let c: string | null = null;
  do {
    const d: { search: Page<Raw> } = await gql(
      `query($q:String!,$c:String){rateLimit{remaining resetAt} search(query:$q,type:ISSUE,first:25,after:$c){nodes{...I ...P} pageInfo{hasNextPage endCursor}}} ${ISSUE} ${PULL}`,
      { q: `org:${env.org} updated:>=${iso.replace(/\.\d+Z$/, "Z")} sort:updated-desc`, c },
    );
    out.push(...d.search.nodes.filter(keep));
    c = d.search.pageInfo.hasNextPage ? d.search.pageInfo.endCursor : null;
  } while (c);
  return out;
}

/** Checks, conflicts and resolved comments don't count as an update on GitHub, so open PRs are read again by id. */
export async function fetchPulls(ids: string[]): Promise<Raw[]> {
  const out: Raw[] = [];
  for (let i = 0; i < ids.length; i += 20) {
    const d: { nodes: (Raw | null)[] } = await gql(`query($ids:[ID!]!){rateLimit{remaining resetAt} nodes(ids:$ids){...P}} ${PULL}`, {
      ids: ids.slice(i, i + 20),
    });
    out.push(...d.nodes.filter(keep));
  }
  return out;
}
