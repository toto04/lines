/** Reads the organization from GitHub. Nothing here writes to GitHub. */

import type { Key } from "../shared/types";
import { CHECKS, LATEST, links, type Raw, type RawIssue, type Ref, tidy } from "./raw";

const BASE = "id number title createdAt updatedAt closedAt body author{login} repository{name isPrivate}";
const ISSUE = `fragment I on Issue{__typename ${BASE} state assignees(first:6){nodes{login}} parent{number repository{name}} subIssues{totalCount} blockedBy(first:30){nodes{number repository{name}}}}`;
const HEAD = "state isDraft mergedAt mergeable additions deletions reviewDecision headRefName headRefOid isCrossRepository";
const PULL = `fragment P on PullRequest{__typename ${BASE} ${HEAD}
closingIssuesReferences(first:20){nodes{number repository{name}}}
reviewRequests(first:10){nodes{requestedReviewer{... on User{login}}}}
latestReviews(first:15){nodes{author{login} state submittedAt url body commit{oid}}}
opinions:latestOpinionatedReviews(first:15){nodes{author{login} state submittedAt}}
asks:timelineItems(last:20,itemTypes:[REVIEW_REQUESTED_EVENT]){nodes{... on ReviewRequestedEvent{createdAt requestedReviewer{... on User{login}}}}}
looks:reviews(last:30){nodes{author{login} state submittedAt url body commit{oid}}}
reviewThreads(first:100){nodes{isResolved path line comments(first:1){nodes{author{login} body url}} latest:comments(last:${LATEST}){nodes{author{login} createdAt publishedAt body}}}}
comments(first:12){nodes{author{login} body updatedAt}}
recent:comments(last:15){nodes{author{login} createdAt url}}
commits(last:1){nodes{commit{committedDate statusCheckRollup{state contexts(first:${CHECKS}){nodes{__typename ... on CheckRun{name title status conclusion} ... on StatusContext{context description state}}}}}}}}`;
/** Merged and closed ones are history: who reviewed them, and what they closed. */
const PAST = `fragment P on PullRequest{__typename ${BASE} ${HEAD}
closingIssuesReferences(first:20){nodes{number repository{name}}}
latestReviews(first:10){nodes{author{login} state submittedAt}}}`;
/** What can change on an open PR without counting as an update on GitHub: checks, conflicts, resolved threads. */
const PULSE = `... on PullRequest{id updatedAt mergeable headRefOid reviewDecision reviewThreads(first:100){nodes{isResolved}}
statusCheckRollup{state contexts(first:${CHECKS}){nodes{... on CheckRun{title status conclusion} ... on StatusContext{description state}}}}}`;

export class GitHubError extends Error {}
/** How Lines gets in: with its GitHub App, or with a person's token. */
export interface Access {
  token: () => Promise<string>;
  /** GitHub refused the token. Says if there can be another one. */
  renew: () => boolean;
  /** The repos that the App may read. null: a token isn't limited to some. */
  given: () => Promise<{ name: string; isPrivate: boolean }[] | null>;
}
export const withToken = (token: string): Access => ({ token: async () => token, renew: () => false, given: async () => null });

/** What Lines reads, and as whom. Every read below starts from one. */
export interface Source {
  org: string;
  access: Access;
  /** What `access.given` said last: the names, and if they are private. An App sees every public repo, also those that nobody gave it. */
  given: ReadonlyMap<string, boolean> | null;
  /** Repos to leave out. */
  skipRepos: string[];
  /** What GitHub said last about how much the token may still ask. */
  quota: { remaining: number; resetAt: string };
}
export const NO_QUOTA = { remaining: Number.POSITIVE_INFINITY, resetAt: "" };
export const sourceOf = (s: Omit<Source, "quota" | "given">): Source => ({ ...s, given: null, quota: NO_QUOTA });

interface Problem {
  message: string;
  type?: string;
  path?: (string | number)[];
}
/**
 * GitHub can answer with errors and data at once, and then something is missing from the data. `fine` says which errors
 * the caller can live with. Most can live with any: reading a list of ids has to go on when one of them is gone.
 */
async function gql<T>(
  src: Source,
  query: string,
  variables: Record<string, unknown>,
  fine: (errors: Problem[], data: T) => boolean = () => true,
): Promise<T> {
  let last = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await Bun.sleep(1500 * 2 ** attempt);
    const token = await src.access.token();
    let res: Response;
    try {
      res = await fetch("https://api.github.com/graphql", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "lines" },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(45_000),
      });
    } catch (e) {
      last = String(e);
      continue;
    }
    if (res.status === 401) {
      last = "it refused the token";
      if (!attempt && src.access.renew()) continue;
      throw new GitHubError("GitHub refused the token");
    }
    if (res.status === 403 || res.status === 429) throw new GitHubError("GitHub's rate limit is used up");
    const body = (await res.json().catch(() => null)) as {
      data?: T & { rateLimit?: Source["quota"] };
      errors?: Problem[];
    } | null;
    if (body?.data?.rateLimit) src.quota = body.data.rateLimit;
    const data = body?.data;
    const errors = body?.errors ?? [];
    if (res.ok && data && fine(errors, data)) return data;
    last = data
      ? `part of the answer is missing. ${errors[0]?.message ?? `HTTP ${res.status}`}`
      : (errors[0]?.message ?? `HTTP ${res.status}`);
    if (body?.errors?.some((x) => x.type === "RATE_LIMITED" || /rate limit/i.test(x.message)))
      throw new GitHubError("GitHub's rate limit is used up");
  }
  throw new GitHubError(`GitHub didn't answer: ${last}`);
}

interface Page<T> {
  nodes: (T | null)[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}
/** For a read that decides what is gone: nothing may be missing from the answer. */
const complete = (errors: Problem[]) => !errors.length;
/**
 * GitHub can hide a single requested team, among the requests that are open and those from before. Require the pull request and
 * the rest of its review requests to be present.
 */
const readable = <T>(errors: Problem[], data: T) =>
  errors.every(({ type, path = [] }) => {
    const from = path[0] === "repository" && path[1] === "pullRequests" ? 2 : 0;
    const [nodes, item, requests, entries, entry, reviewer] = path.slice(from);
    if (
      type !== "FORBIDDEN" ||
      path.length !== from + 6 ||
      nodes !== "nodes" ||
      typeof item !== "number" ||
      (requests !== "reviewRequests" && requests !== "asks") ||
      entries !== "nodes" ||
      typeof entry !== "number" ||
      reviewer !== "requestedReviewer"
    )
      return false;
    const list = path.slice(0, from + 4).reduce<unknown>((at, p) => (at as Record<string | number, unknown> | null)?.[p], data);
    return Array.isArray(list) && list[entry]?.requestedReviewer === null;
  });
export const wanted = (src: Source, r: { name: string; isPrivate?: boolean }) =>
  !src.skipRepos.includes(r.name) && !r.isPrivate && (!src.given || src.given.has(r.name));
const keep =
  (src: Source) =>
  (r: Raw | null): r is Raw =>
    !!r?.repository && wanted(src, r.repository);
interface RepoScope {
  id?: string;
  name: string;
  isPrivate: boolean;
  owner: { login: string };
}
const inScope = (src: Source, r: RepoScope) => r.owner.login.toLowerCase() === src.org.toLowerCase() && wanted(src, r);

function nextPage<T>(page: Page<T>, seen: Set<string>): string | null {
  const { hasNextPage, endCursor } = page.pageInfo;
  if (typeof hasNextPage !== "boolean" || page.nodes.some((n) => n === null)) throw new GitHubError("GitHub didn't return a complete page");
  if (!hasNextPage) return null;
  if (!endCursor || seen.has(endCursor)) throw new GitHubError("GitHub didn't return a complete page");
  seen.add(endCursor);
  return endCursor;
}

/**
 * GitHub has two lists: this one, and the one with what the App was given. Right after a repo gets another name, they can
 * disagree. Its records would then look as if they were out of scope, and be removed.
 */
function agree(src: Source, scope: ReadonlyMap<string, string>) {
  for (const [name, isPrivate] of src.given ?? [])
    if (wanted(src, { name, isPrivate }) && !scope.has(name))
      throw new GitHubError(`GitHub hasn't caught up with a change to ${name} yet, so Lines keeps what it had for now`);
}
/** The repos in scope. `listed` counts what GitHub showed before our settings left some out. */
async function repos(src: Source) {
  const scope = new Map<string, string>();
  const cursors = new Set<string>();
  let listed = 0;
  let c: string | null = null;
  do {
    const d: { organization: { repositories: Page<{ id: string; name: string; isPrivate: boolean }> } } = await gql(
      src,
      "query($o:String!,$c:String){rateLimit{remaining resetAt} organization(login:$o){repositories(first:100,after:$c){nodes{id name isPrivate} pageInfo{hasNextPage endCursor}}}}",
      { o: src.org, c },
      complete,
    );
    const p = d.organization.repositories;
    listed += p.nodes.length;
    for (const n of p.nodes) {
      if (!n?.id) throw new GitHubError("GitHub didn't return a complete repository list");
      if (wanted(src, n)) scope.set(n.name, n.id);
    }
    c = nextPage(p, cursors);
  } while (c);
  agree(src, scope);
  return { scope, listed };
}

async function pages(
  src: Source,
  repo: string,
  field: "issues" | "pullRequests",
  frag: string,
  name: string,
  size: number,
  args: string,
  until?: string,
  repoId?: string,
): Promise<Raw[]> {
  const out: Raw[] = [];
  const cursors = new Set<string>();
  let c: string | null = null;
  do {
    const scope = repoId ? "id name isPrivate owner{login} " : "";
    const d: { repository: (RepoScope & { id: string; issues?: Page<Raw>; pullRequests?: Page<Raw> }) | null } = await gql(
      src,
      `query($o:String!,$r:String!,$c:String){rateLimit{remaining resetAt} repository(owner:$o,name:$r){${scope}${field}(first:${size},after:$c,${args}){nodes{...${name}} pageInfo{hasNextPage endCursor}}}} ${frag}`,
      { o: src.org, r: repo, c },
      repoId ? readable : undefined,
    );
    const r = d.repository;
    const p = r?.[field];
    if (!p && !repoId) break;
    if (
      !p ||
      (repoId && (r?.id !== repoId || r.name !== repo || !inScope(src, r) || p.nodes.some((n) => n && n.repository?.name !== repo)))
    )
      throw new GitHubError(`GitHub didn't return the records for ${repo}`);
    out.push(...p.nodes.filter(keep(src)).map(tidy));
    const last = p.nodes.at(-1);
    const next = repoId ? nextPage(p, cursors) : p.pageInfo.hasNextPage ? p.pageInfo.endCursor : null;
    c = until && last && last.updatedAt < until ? null : next;
  } while (c);
  return out;
}

const recent = "orderBy:{field:UPDATED_AT,direction:DESC}";
/**
 * Every issue, every open PR, and the PRs touched in the last `days`. It's all or nothing: if a page doesn't arrive in
 * full, this fails. `missed` says whether a stored record should have been here, see `lookUp`.
 */
export async function fetchAll(src: Source, days: number) {
  const until = new Date(Date.now() - days * 864e5).toISOString();
  const { scope, listed } = await repos(src);
  const queue = [...scope];
  const raws: Raw[] = [];
  const reads = await Promise.allSettled(
    Array.from({ length: 5 }, async () => {
      try {
        for (let entry = queue.pop(); entry; entry = queue.pop()) {
          const [r, id] = entry;
          raws.push(...(await pages(src, r, "issues", ISSUE, "I", 50, recent, undefined, id)));
          raws.push(...(await pages(src, r, "pullRequests", PULL, "P", 20, "states:[OPEN]", undefined, id)));
          raws.push(...(await pages(src, r, "pullRequests", PAST, "P", 50, `states:[MERGED,CLOSED],${recent}`, until, id)));
        }
      } catch (e) {
        queue.length = 0;
        throw e;
      }
    }),
  );
  for (const read of reads) if (read.status === "rejected") throw read.reason;
  // Old merged and closed PRs aren't read again. They stay for as long as their repo does.
  const missed = (r: Raw, oldRepo?: string) => {
    const currentRepo = scope.get(r.repository.name);
    return (
      !currentRepo ||
      (oldRepo !== undefined && currentRepo !== oldRepo) ||
      r.__typename === "Issue" ||
      r.state === "OPEN" ||
      r.updatedAt >= until
    );
  };
  return { raws, listed, scope, missed };
}

interface Address {
  id: string;
  number: number;
  repository: RepoScope;
}

/**
 * Finds the current addresses of records that the full read missed or saw at two addresses. `scope`: the repos that it has
 * just read, by name.
 */
export async function lookUp(src: Source, missing: string[], scope: ReadonlyMap<string, string>): Promise<Raw[]> {
  const read = new Set(scope.values());
  const visible = new Map<string, Address>();
  for (let i = 0; i < missing.length; i += 100) {
    const some = missing.slice(i, i + 100);
    const at = "id number repository{id name isPrivate owner{login}}";
    const variables = Object.fromEntries(some.map((id, j) => [`n${j}`, id]));
    const aliases = Object.keys(variables);
    const args = aliases.map((a) => `$${a}:ID!`).join(",");
    const fields = aliases.map((a) => `${a}:node(id:$${a}){... on Issue{${at}} ... on PullRequest{${at}}}`).join(" ");
    const d = await gql<Record<string, Address | null>>(
      src,
      `query(${args}){rateLimit{remaining resetAt} ${fields}}`,
      variables,
      (errors, data) => {
        // Only a missing node can explain a missing record. An error below a node could hide part of a live record.
        const absent = new Set(aliases.filter((a) => data[a] === null));
        return (
          errors.every(({ type, path }) => type === "NOT_FOUND" && path?.length === 1 && absent.delete(String(path[0]))) && !absent.size
        );
      },
    );
    for (const [j, id] of some.entries()) {
      const n = d[`n${j}`];
      if (n === null) continue;
      if (n?.id !== id) throw new GitHubError("GitHub didn't answer for every record");
      if (inScope(src, n.repository)) visible.set(id, n);
      // It was in scope a moment ago, so it has another name now. The next full read knows if that is in scope, too.
      else if (n.repository.id && read.has(n.repository.id)) throw new GitHubError("A repo got another name while it was being read");
    }
  }
  const raws: Raw[] = [];
  const ids = [...visible.keys()];
  for (let i = 0; i < ids.length; i += 20) {
    const some = ids.slice(i, i + 20);
    const owner = "repository{owner{login}}";
    const d = await gql<{ nodes: ((Raw & { repository: Address["repository"] }) | null)[] }>(
      src,
      `query($ids:[ID!]!){rateLimit{remaining resetAt} nodes(ids:$ids){...I ...P ... on Issue{${owner}} ... on PullRequest{${owner}}}} ${ISSUE} ${PULL}`,
      { ids: some },
      readable,
    );
    if (d.nodes.length !== some.length) throw new GitHubError("GitHub didn't answer for every record");
    for (const [j, id] of some.entries()) {
      const n = d.nodes[j];
      const was = visible.get(id);
      if (!n || !was || n.id !== id || !inScope(src, n.repository) || n.repository.name !== was.repository.name || n.number !== was.number)
        throw new GitHubError("A GitHub record moved or became unavailable while it was being read");
      const { name, isPrivate } = n.repository;
      raws.push(tidy({ ...n, repository: { name, isPrivate } }));
    }
  }
  return raws;
}

interface Stamp {
  id: string;
  updatedAt: string;
}
/** These objects are free. The lists they count would cost 10 points each time. */
const LINKS = "parent{number repository{name}} subIssuesSummary{total} issueDependenciesSummary{totalBlockedBy}";
interface IssueStamp extends Stamp {
  parent: Ref | null;
  subIssuesSummary: { total: number };
  issueDependenciesSummary: { totalBlockedBy: number };
}
const LOOK = 10;
/**
 * Which issues and PRs changed, from each repo's latest ones. GitHub's search would be the obvious way, but it answers
 * with an empty list instead of an error when it doesn't like the query or the token.
 *
 * Linking a sub-issue or a blocker isn't an update for GitHub, so those are compared by themselves. `links` is what the
 * issues say about it now.
 */
export async function changedIds(
  src: Source,
  known: (id: string) => string | undefined,
  linked: (id: string) => string | undefined,
  since: string,
): Promise<{ ids: string[]; raws: Raw[]; links: Map<string, string> }> {
  const ids: string[] = [];
  const raws: Raw[] = [];
  const now = new Map<string, string>();
  let c: string | null = null;
  do {
    const d: {
      organization: { repositories: Page<{ name: string; isPrivate: boolean; issues: Page<IssueStamp>; pullRequests: Page<Stamp> }> };
    } = await gql(
      src,
      `query($o:String!,$c:String){rateLimit{remaining resetAt} organization(login:$o){repositories(first:100,after:$c){nodes{name isPrivate issues(first:${LOOK},${recent}){nodes{id updatedAt ${LINKS}}} pullRequests(first:${LOOK},${recent}){nodes{id updatedAt}}} pageInfo{hasNextPage endCursor}}}}`,
      { o: src.org, c },
    );
    const p = d.organization.repositories;
    for (const r of p.nodes) {
      if (!r || !wanted(src, r)) continue;
      for (const n of r.issues.nodes) {
        if (!n) continue;
        const l = links(n.parent, n.subIssuesSummary.total, n.issueDependenciesSummary.totalBlockedBy);
        now.set(n.id, l);
        const was = linked(n.id);
        if (was !== undefined && was !== l) ids.push(n.id);
      }
      for (const [field, frag, name] of [
        ["issues", ISSUE, "I"],
        ["pullRequests", PULL, "P"],
      ] as const) {
        const all = (r[field].nodes as (Stamp | null)[]).filter((n) => n !== null);
        const fresh = all.filter((n) => known(n.id) !== n.updatedAt && n.updatedAt > since);
        // More changed than this look can show.
        if (fresh.length === LOOK) raws.push(...(await pages(src, r.name, field, frag, name, 20, recent, since)));
        else ids.push(...fresh.map((n) => n.id));
      }
    }
    c = p.pageInfo.hasNextPage ? p.pageInfo.endCursor : null;
  } while (c);
  return { ids: [...new Set(ids)], raws, links: now };
}

/** An issue with everything below it, as it is on GitHub now. */
export async function fetchTree(src: Source, root: Key): Promise<Raw[]> {
  const out = new Map<string, Raw>();
  const todo = [root];
  for (let k = todo.pop(); k && out.size < 300; k = todo.pop()) {
    const [r, n] = k.split("#");
    const d: { repository: { issue: (RawIssue & { below?: { nodes: (RawIssue | null)[] } }) | null } | null } = await gql(
      src,
      `query($o:String!,$r:String!,$n:Int!){rateLimit{remaining resetAt} repository(owner:$o,name:$r){issue(number:$n){...I below:subIssues(first:100){nodes{...I}}}}} ${ISSUE}`,
      { o: src.org, r, n: Number(n) },
    );
    const i = d.repository?.issue;
    if (!i) continue;
    const { below, ...self } = i;
    for (const x of [self, ...(below?.nodes ?? [])]) {
      if (!x || !keep(src)(x) || out.has(x.id)) continue;
      out.set(x.id, x);
      if (x.id !== self.id && x.subIssues.totalCount) todo.push(`${x.repository.name}#${x.number}`);
    }
  }
  return [...out.values()];
}

/** A short text per open PR. When it differs from the last one, the PR is worth reading in full. */
export async function pulses(src: Source, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 60) {
    const d: { nodes: ({ id?: string; mergeable?: string } | null)[] } = await gql(
      src,
      `query($ids:[ID!]!){rateLimit{remaining resetAt} nodes(ids:$ids){${PULSE}}}`,
      { ids: ids.slice(i, i + 60) },
    );
    // GitHub answers UNKNOWN while it works out conflicts. That isn't news, so this PR waits for the next look.
    for (const n of d.nodes) if (n?.id && n.mergeable !== "UNKNOWN") out.set(n.id, JSON.stringify(n));
  }
  return out;
}

/** Issues and PRs in full. */
export async function fetchByIds(src: Source, ids: string[]): Promise<Raw[]> {
  const out: Raw[] = [];
  for (let i = 0; i < ids.length; i += 20) {
    const d: { nodes: (Raw | null)[] } = await gql(
      src,
      `query($ids:[ID!]!){rateLimit{remaining resetAt} nodes(ids:$ids){...I ...P}} ${ISSUE} ${PULL}`,
      { ids: ids.slice(i, i + 20) },
    );
    out.push(...d.nodes.filter(keep(src)).map(tidy));
  }
  return out;
}

/**
 * Everybody who can be assigned work in one of the repos: the team, as far as Lines is concerned. When a repo doesn't
 * answer, everybody in `known` stays: the list lasts a day, and who is missing counts as a stranger.
 */
export async function fetchTeam(src: Source, known: string[], names: Iterable<string>): Promise<string[]> {
  const out = new Set<string>();
  const left = [...names];
  const token = await src.access.token();
  while (left.length)
    await Promise.all(
      left.splice(0, 10).map(async (r) => {
        const res = await fetch(`https://api.github.com/repos/${src.org}/${r}/assignees?per_page=100`, {
          headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "lines" },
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
