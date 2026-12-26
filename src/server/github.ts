/** Reads the organization from GitHub. Nothing here writes to GitHub. */
import type { Key } from "../shared/types";
import { env } from "./env";
import { LATEST, type Raw, rawKey, tidy } from "./raw";

const BASE = "id number title createdAt updatedAt closedAt body author{login} repository{name isPrivate}";
const ISSUE = `fragment I on Issue{__typename ${BASE} state assignees(first:6){nodes{login}} parent{number repository{name}} subIssues{totalCount} blockedBy(first:30){nodes{number repository{name}}}}`;
const HEAD = "state isDraft mergedAt mergeable additions deletions reviewDecision headRefName headRefOid isCrossRepository";
const PULL = `fragment P on PullRequest{__typename ${BASE} ${HEAD}
closingIssuesReferences(first:20){nodes{number repository{name}}}
reviewRequests(first:10){nodes{requestedReviewer{... on User{login}}}}
latestReviews(first:15){nodes{author{login} state submittedAt url body commit{oid}}}
opinions:latestOpinionatedReviews(first:15){nodes{author{login} state submittedAt}}
reviewThreads(first:100){nodes{isResolved path line comments(first:1){nodes{author{login} body url}} latest:comments(last:${LATEST}){nodes{author{login} createdAt publishedAt}}}}
comments(first:12){nodes{author{login} body updatedAt}}
recent:comments(last:15){nodes{author{login} createdAt url}}
commits(last:1){nodes{commit{committedDate statusCheckRollup{state contexts(first:60){nodes{__typename ... on CheckRun{name title status conclusion} ... on StatusContext{context description state}}}}}}}}`;
/** Merged and closed ones are history: who reviewed them, and what they closed. */
const PAST = `fragment P on PullRequest{__typename ${BASE} ${HEAD}
closingIssuesReferences(first:20){nodes{number repository{name}}}
latestReviews(first:10){nodes{author{login} state submittedAt}}}`;
/** What can change on an open PR without counting as an update on GitHub: checks, conflicts, resolved threads. */
const PULSE = `... on PullRequest{id updatedAt mergeable headRefOid reviewDecision reviewThreads(first:100){nodes{isResolved}}
statusCheckRollup{state contexts(first:60){nodes{... on CheckRun{title status conclusion} ... on StatusContext{description state}}}}}`;

export class GitHubError extends Error {}
export let quota = { remaining: Number.POSITIVE_INFINITY, resetAt: "" };

interface Problem {
  message: string;
  type?: string;
}
/**
 * GitHub can answer with errors and data at once, and then something is missing from the data. `fine` says which errors
 * the caller can live with. Most can live with any: reading a list of ids has to go on when one of them is gone.
 */
async function gql<T>(query: string, variables: Record<string, unknown>, fine: (x: Problem) => boolean = () => true): Promise<T> {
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
      errors?: Problem[];
    } | null;
    if (body?.data?.rateLimit) quota = body.data.rateLimit;
    const bad = body?.data ? body.errors?.find((x) => !fine(x)) : undefined;
    if (body?.data && !bad) return body.data;
    last = bad ? `part of the answer is missing. ${bad.message}` : (body?.errors?.[0]?.message ?? `HTTP ${res.status}`);
    if (body?.errors?.some((x) => x.type === "RATE_LIMITED" || /rate limit/i.test(x.message)))
      throw new GitHubError("GitHub's rate limit is used up");
  }
  throw new GitHubError(`GitHub didn't answer: ${last}`);
}

interface Page<T> {
  nodes: (T | null)[];
  pageInfo: { hasNextPage: boolean; endCursor: string };
}
/** For a read that decides what is gone: nothing may be missing from the answer. */
const never = () => false;
const wanted = (r: { name: string; isPrivate?: boolean }) => !env.skipRepos.includes(r.name) && (env.privateRepos || !r.isPrivate);
const keep = (r: Raw | null): r is Raw => !!r?.repository && wanted(r.repository);

/** The repos in scope. `listed` counts what GitHub showed before our settings left some out. */
async function repos(): Promise<{ names: string[]; listed: number }> {
  const names: string[] = [];
  let listed = 0;
  let c: string | null = null;
  do {
    const d: { organization: { repositories: Page<{ name: string; isPrivate: boolean }> } } = await gql(
      "query($o:String!,$c:String){rateLimit{remaining resetAt} organization(login:$o){repositories(first:100,after:$c){nodes{name isPrivate} pageInfo{hasNextPage endCursor}}}}",
      { o: env.org, c },
      never,
    );
    const p = d.organization.repositories;
    listed += p.nodes.length;
    for (const n of p.nodes) if (n && wanted(n)) names.push(n.name);
    c = p.pageInfo.hasNextPage ? p.pageInfo.endCursor : null;
  } while (c);
  return { names, listed };
}

async function pages(
  repo: string,
  field: string,
  frag: string,
  name: string,
  size: number,
  args: string,
  until?: string,
  fine?: (x: Problem) => boolean,
): Promise<Raw[]> {
  const out: Raw[] = [];
  let c: string | null = null;
  do {
    const d: { repository: Record<string, Page<Raw>> } = await gql(
      `query($o:String!,$r:String!,$c:String){rateLimit{remaining resetAt} repository(owner:$o,name:$r){${field}(first:${size},after:$c,${args}){nodes{...${name}} pageInfo{hasNextPage endCursor}}}} ${frag}`,
      { o: env.org, r: repo, c },
      fine,
    );
    const p = d.repository[field] as Page<Raw>;
    out.push(...p.nodes.filter(keep).map(tidy));
    const last = p.nodes.at(-1);
    c = p.pageInfo.hasNextPage && !(until && last && last.updatedAt < until) ? p.pageInfo.endCursor : null;
  } while (c);
  return out;
}

const recent = "orderBy:{field:UPDATED_AT,direction:DESC}";
/**
 * Every issue, every open PR, and the PRs touched in the last `days`. It's all or nothing: if a page doesn't arrive in
 * full, this fails. `missed` says whether a stored record should have been here, see `lookUp`.
 */
export async function fetchAll(days: number): Promise<{ raws: Raw[]; listed: number; missed: (r: Raw) => boolean }> {
  const until = new Date(Date.now() - days * 864e5).toISOString();
  const { names, listed } = await repos();
  const queue = [...names];
  const raws: Raw[] = [];
  await Promise.all(
    Array.from({ length: 5 }, async () => {
      try {
        for (let r = queue.pop(); r; r = queue.pop()) {
          raws.push(...(await pages(r, "issues", ISSUE, "I", 50, recent, undefined, never)));
          raws.push(...(await pages(r, "pullRequests", PULL, "P", 20, "states:[OPEN]", undefined, never)));
          raws.push(...(await pages(r, "pullRequests", PAST, "P", 50, `states:[MERGED,CLOSED],${recent}`, until, never)));
        }
      } catch (e) {
        // The rest would only cost points.
        queue.length = 0;
        throw e;
      }
    }),
  );
  // Old merged and closed PRs aren't read again. They stay for as long as their repo does.
  const missed = (r: Raw) => !names.includes(r.repository.name) || r.__typename === "Issue" || r.state === "OPEN";
  return { raws, listed, missed };
}

/**
 * Asks GitHub about each stored record that a full read should have shown but didn't. Not being in a list proves
 * nothing: what changes while the pages are read can slip through between two of them. `gone` is what was deleted, left
 * the scope, or has another address now. `raws` is what still exists, as it is today.
 */
export async function lookUp(missing: Raw[]): Promise<{ gone: Key[]; raws: Raw[] }> {
  const gone: Key[] = [];
  const ids: string[] = [];
  for (let i = 0; i < missing.length; i += 100) {
    const some = missing.slice(i, i + 100);
    const at = "number repository{name isPrivate owner{login}}";
    const d: {
      nodes: ({ id: string; number: number; repository: { name: string; isPrivate: boolean; owner: { login: string } } } | null)[];
    } = await gql(
      `query($ids:[ID!]!){rateLimit{remaining resetAt} nodes(ids:$ids){... on Issue{id ${at}} ... on PullRequest{id ${at}}}}`,
      { ids: some.map((r) => r.id) },
      // This is how it says that something doesn't exist, or that this token may not see it.
      (x) => x.type === "NOT_FOUND",
    );
    if (d.nodes.length !== some.length) throw new GitHubError("GitHub didn't answer for every record");
    for (const [j, r] of some.entries()) {
      const n = d.nodes[j];
      const here = !!n && n.repository.owner.login.toLowerCase() === env.org.toLowerCase() && wanted(n.repository);
      if (here) ids.push(n.id);
      if (!here || rawKey(n) !== rawKey(r)) gone.push(rawKey(r));
    }
  }
  return { gone, raws: await fetchByIds(ids, never) };
}

interface Stamp {
  id: string;
  updatedAt: string;
}
const LOOK = 10;
/**
 * Which issues and PRs changed, from each repo's latest ones. GitHub's search would be the obvious way, but it answers
 * with an empty list instead of an error when it doesn't like the query or the token.
 */
export async function changedIds(known: (id: string) => string | undefined, since: string): Promise<{ ids: string[]; raws: Raw[] }> {
  const ids: string[] = [];
  const raws: Raw[] = [];
  let c: string | null = null;
  do {
    const d: {
      organization: { repositories: Page<{ name: string; isPrivate: boolean; issues: Page<Stamp>; pullRequests: Page<Stamp> }> };
    } = await gql(
      `query($o:String!,$c:String){rateLimit{remaining resetAt} organization(login:$o){repositories(first:100,after:$c){nodes{name isPrivate issues(first:${LOOK},${recent}){nodes{id updatedAt}} pullRequests(first:${LOOK},${recent}){nodes{id updatedAt}}} pageInfo{hasNextPage endCursor}}}}`,
      { o: env.org, c },
    );
    const p = d.organization.repositories;
    for (const r of p.nodes) {
      if (!r || !wanted(r)) continue;
      for (const [field, frag, name] of [
        ["issues", ISSUE, "I"],
        ["pullRequests", PULL, "P"],
      ] as const) {
        const all = r[field].nodes.filter((n) => n !== null);
        const fresh = all.filter((n) => known(n.id) !== n.updatedAt && n.updatedAt > since);
        // More changed than this look can show.
        if (fresh.length === LOOK) raws.push(...(await pages(r.name, field, frag, name, 20, recent, since)));
        else ids.push(...fresh.map((n) => n.id));
      }
    }
    c = p.pageInfo.hasNextPage ? p.pageInfo.endCursor : null;
  } while (c);
  return { ids, raws };
}

/** A short text per open PR. When it differs from the last one, the PR is worth reading in full. */
export async function pulses(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 60) {
    const d: { nodes: ({ id?: string; mergeable?: string } | null)[] } = await gql(
      `query($ids:[ID!]!){rateLimit{remaining resetAt} nodes(ids:$ids){${PULSE}}}`,
      { ids: ids.slice(i, i + 60) },
    );
    // GitHub answers UNKNOWN while it works out conflicts. That isn't news, so this PR waits for the next look.
    for (const n of d.nodes) if (n?.id && n.mergeable !== "UNKNOWN") out.set(n.id, JSON.stringify(n));
  }
  return out;
}

/** Issues and PRs in full. */
export async function fetchByIds(ids: string[], fine?: (x: Problem) => boolean): Promise<Raw[]> {
  const out: Raw[] = [];
  for (let i = 0; i < ids.length; i += 20) {
    const d: { nodes: (Raw | null)[] } = await gql(
      `query($ids:[ID!]!){rateLimit{remaining resetAt} nodes(ids:$ids){...I ...P}} ${ISSUE} ${PULL}`,
      { ids: ids.slice(i, i + 20) },
      fine,
    );
    out.push(...d.nodes.filter(keep).map(tidy));
  }
  return out;
}

/**
 * Everybody who can be assigned work in one of the repos: the team, as far as Lines is concerned. When a repo doesn't
 * answer, everybody in `known` stays: the list lasts a day, and who is missing counts as a stranger.
 */
export async function fetchTeam(known: string[]): Promise<string[]> {
  const out = new Set<string>();
  const { names: left } = await repos();
  while (left.length)
    await Promise.all(
      left.splice(0, 10).map(async (r) => {
        const res = await fetch(`https://api.github.com/repos/${env.org}/${r}/assignees?per_page=100`, {
          headers: { authorization: `Bearer ${env.githubToken}`, accept: "application/vnd.github+json", "user-agent": "lines" },
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) {
          for (const u of known) out.add(u);
          return;
        }
        for (const u of (await res.json()) as { login: string; type: string }[]) if (u.type === "User") out.add(u.login);
      }),
    );
  return [...out].sort((a, b) => a.localeCompare(b));
}
