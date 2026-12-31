import type { Role } from "../src/server/auth";
import type { Layout } from "../src/server/layout";
import { LATEST, type RawIssue, type RawPull, type RawReview, tidy } from "../src/server/raw";
import { Store } from "../src/server/store";
import { orgOf } from "../src/shared/org";

const day = (n: number) => new Date(Date.now() - n * 864e5).toISOString();
const ref = (k: string) => ({ number: Number(k.split("#")[1]), repository: { name: k.split("#")[0] as string } });
const nodes = <T>(l: T[]) => ({ nodes: l });

export function issue(
  k: string,
  o: Partial<{
    title: string;
    open: boolean;
    parent: string;
    subs: number;
    blockedBy: string[];
    body: string;
    updated: string;
    assignees: string[];
    author: string;
    created: string;
    closed: string;
  }> = {},
): RawIssue {
  return {
    __typename: "Issue",
    id: k,
    ...ref(k),
    title: o.title ?? `Issue ${k}`,
    createdAt: o.created ?? day(5),
    updatedAt: o.updated ?? day(1),
    closedAt: o.open === false ? (o.closed ?? day(1)) : null,
    body: o.body ?? "",
    author: { login: o.author ?? "mario" },
    state: o.open === false ? "CLOSED" : "OPEN",
    assignees: nodes((o.assignees ?? []).map((login) => ({ login }))),
    parent: o.parent ? ref(o.parent) : null,
    subIssues: { totalCount: o.subs ?? 0 },
    blockedBy: nodes((o.blockedBy ?? []).map(ref)),
  };
}
export interface RabbitOptions {
  title?: string;
  status?: string;
  comment?: string;
  at?: string;
  open?: number;
  resolved?: number;
}
export function pull(
  k: string,
  o: Partial<{
    title: string;
    author: string;
    state: RawPull["state"];
    closes: string[];
    body: string;
    conflicts: boolean;
    decision: string;
    requested: string[];
    /** When somebody was asked for a review. Whoever is asked now was asked as it was opened, unless this says otherwise. */
    asks: { login: string; at: string }[];
    rabbit: RabbitOptions;
    draft: boolean;
    branch: string;
    head: string;
    fork: boolean;
    checks: string;
    created: string;
    updated: string;
    committed: string;
    merged: string;
    threads: {
      from: string;
      then?: string[];
      last?: string;
      at?: string;
      published?: string;
      resolved?: boolean;
      said?: { from: string; at: string; body?: string }[];
    }[];
    reviews: RawReview[];
    opinions: RawReview[];
    comments: { from: string; at?: string }[];
    /** Its single checks, as name and outcome. One without an outcome still runs. */
    runs: [name: string, outcome?: string][];
  }> = {},
): RawPull {
  const r = o.rabbit;
  const thread = (isResolved: boolean) => ({
    isResolved,
    path: "src/a.ts",
    line: 3,
    latest: nodes([{ author: { login: "coderabbitai" }, createdAt: day(1) }]),
    comments: nodes([
      { author: { login: "coderabbitai" }, body: "_⚠️ Issue_ | _🟠 Major_\n\n**Close the file.**\n\nText.", url: "https://github.com/x" },
    ]),
  });
  const done = o.state === "MERGED";
  // As it is after it was read.
  return tidy({
    __typename: "PullRequest",
    id: k,
    ...ref(k),
    title: o.title ?? `feat: pull ${k}`,
    createdAt: o.created ?? day(3),
    updatedAt: o.updated ?? day(1),
    closedAt: done || o.state === "CLOSED" ? day(1) : null,
    mergedAt: done ? (o.merged ?? day(1)) : null,
    body: o.body ?? "",
    author: { login: o.author ?? "luigi" },
    state: o.state ?? "OPEN",
    isDraft: !!o.draft,
    mergeable: o.conflicts ? "CONFLICTING" : "MERGEABLE",
    additions: 10,
    deletions: 2,
    reviewDecision: o.decision ?? null,
    closingIssuesReferences: nodes((o.closes ?? []).map(ref)),
    reviewRequests: nodes((o.requested ?? []).map((login) => ({ requestedReviewer: { login } }))),
    // GitHub leaves out whoever is asked again.
    latestReviews: nodes((o.reviews ?? []).filter((r) => !o.requested?.includes(r.author?.login ?? ""))),
    looks: nodes(o.reviews ?? []),
    asks: nodes(
      (o.asks ?? (o.requested ?? []).map((login) => ({ login, at: o.created ?? "2026-09-10T10:00:00Z" }))).map((a) => ({
        createdAt: a.at,
        requestedReviewer: { login: a.login },
      })),
    ),
    opinions: nodes(o.opinions ?? []),
    headRefName: o.branch ?? "feature",
    headRefOid: o.head ?? "aaaaaaaaaa",
    isCrossRepository: !!o.fork,
    recent: nodes(
      (o.comments ?? []).map((c, i) => ({
        author: { login: c.from },
        createdAt: c.at ?? new Date().toISOString(),
        url: `https://github.com/c${i}`,
      })),
    ),
    reviewThreads: nodes([
      ...Array.from({ length: r?.open ?? 0 }, () => thread(false)),
      ...Array.from({ length: r?.resolved ?? 0 }, () => thread(true)),
      ...(o.threads ?? []).map((t, i) => ({
        ...thread(!!t.resolved),
        comments: nodes([{ author: { login: t.from }, body: "Hm.", url: `https://github.com/t${i}` }]),
        latest: nodes(
          t.said
            ? t.said.slice(-LATEST).map((c) => ({ author: { login: c.from }, createdAt: c.at, publishedAt: c.at, body: c.body ?? "Hm." }))
            : [t.from, ...(t.then ?? []), ...(t.last ? [t.last] : [])]
                .slice(-LATEST)
                .map((u) => ({ author: { login: u }, createdAt: t.at ?? new Date().toISOString(), publishedAt: t.published, body: "Hm." })),
        ),
      })),
    ]),
    comments: nodes(
      r?.comment ? [{ author: { login: "coderabbitai" }, body: r.comment, updatedAt: r.at ?? new Date().toISOString() }] : [],
    ),
    commits: nodes([
      {
        commit: {
          committedDate: o.committed ?? day(1),
          statusCheckRollup: {
            state: o.checks ?? "SUCCESS",
            contexts: nodes([
              ...(r?.title
                ? [{ __typename: "CheckRun", name: "CodeRabbit", title: r.title, status: r.status ?? "COMPLETED", conclusion: "SUCCESS" }]
                : []),
              ...(o.runs ?? []).map(([name, outcome]) => ({
                __typename: "CheckRun",
                name,
                status: outcome ? "COMPLETED" : "IN_PROGRESS",
                conclusion: outcome ?? null,
              })),
            ]),
          },
        },
      },
    ]),
  }) as RawPull;
}
export const LIMITED = "<!-- rate limited by coderabbit.ai -->\n**Next included review available in 59 minutes.**";

export const SETTINGS = { org: "Acme", me: "me" };
export const ORG = orgOf(SETTINGS.org);
/** An organization that has given some of its plans and repos names. */
export const LAYOUT: Layout = {
  plans: [
    { id: "people", name: "People", code: "PE", color: "people", roots: ["admin#146"], scopes: ["people"] },
    { id: "assoc", name: "Associations", code: "AS", color: "assoc", roots: ["admin#235", "admin#207"], scopes: ["associations"] },
    { id: "groups", name: "Group search", code: "GS", color: "groups", roots: ["backend#45"], scopes: ["groups"] },
    { id: "webeep", name: "WeBeep Sync", code: "WB", color: "webeep", repos: ["webeep-sync"] },
    { id: "projects", name: "Projects", code: "PJ", color: "projects", roots: ["admin#80"], scopes: ["projects", "progetti"] },
  ],
  groups: [
    { id: "web", name: "Website", code: "WE", repos: ["web"] },
    { id: "platform", name: "Backend platform", code: "BE", repos: ["backend"] },
    { id: "other", name: "Everything else", code: "OT", repos: ["*"] },
  ],
};

/** When a box in a test last asked for work: long ago, but it did. Without one nobody can send an agent. */
const ASKED = "2020-01-01T00:00:00.000Z";
export function store(...raw: (RawIssue | RawPull)[]) {
  const s = new Store(":memory:", SETTINGS);
  s.db.query("INSERT INTO boxes(owner,name,at) VALUES(?,'Naydra',?)").run(s.first.id, ASKED);
  s.set("layout", JSON.stringify(LAYOUT));
  // Tests start without the imported to-dos.
  s.db.run("DELETE FROM tasks");
  s.saveRaw(raw);
  return s;
}
/** The version of the dispatcher on somebody's box, without its asking for work. */
export const dispatcher = (s: Store, version: string, my = s.first) =>
  s.db
    .query("INSERT INTO boxes(owner,version,at) VALUES(?,?,?) ON CONFLICT(owner) DO UPDATE SET version=excluded.version")
    .run(my.id, version, ASKED);
/** Lets every request in as the first person. */
export const signedIn = (s: Store, role: (req: Request) => Role) => async (req: Request) => ({ role: role(req), user: s.first.id });
