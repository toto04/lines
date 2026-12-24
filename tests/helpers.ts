import type { RawIssue, RawPull } from "../src/server/raw";
import { Store } from "../src/server/store";

const day = (n: number) => new Date(Date.now() - n * 864e5).toISOString();
const ref = (k: string) => ({ number: Number(k.split("#")[1]), repository: { name: k.split("#")[0] as string } });
const nodes = <T>(l: T[]) => ({ nodes: l });

export function issue(
  k: string,
  o: Partial<{ title: string; open: boolean; parent: string; subs: number; blockedBy: string[]; body: string; updated: string }> = {},
): RawIssue {
  return {
    __typename: "Issue",
    id: k,
    ...ref(k),
    title: o.title ?? `Issue ${k}`,
    createdAt: day(5),
    updatedAt: o.updated ?? day(1),
    closedAt: o.open === false ? day(1) : null,
    body: o.body ?? "",
    author: { login: "mario" },
    state: o.open === false ? "CLOSED" : "OPEN",
    assignees: nodes([]),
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
    rabbit: RabbitOptions;
    draft: boolean;
  }> = {},
): RawPull {
  const r = o.rabbit;
  const thread = (isResolved: boolean) => ({
    isResolved,
    path: "src/a.ts",
    line: 3,
    comments: nodes([
      { author: { login: "coderabbitai" }, body: "_⚠️ Issue_ | _🟠 Major_\n\n**Close the file.**\n\nText.", url: "https://github.com/x" },
    ]),
  });
  const done = o.state === "MERGED";
  return {
    __typename: "PullRequest",
    id: k,
    ...ref(k),
    title: o.title ?? `feat: pull ${k}`,
    createdAt: day(3),
    updatedAt: day(1),
    closedAt: done ? day(1) : null,
    mergedAt: done ? day(1) : null,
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
    latestReviews: nodes([]),
    reviewThreads: nodes([
      ...Array.from({ length: r?.open ?? 0 }, () => thread(false)),
      ...Array.from({ length: r?.resolved ?? 0 }, () => thread(true)),
    ]),
    comments: nodes(
      r?.comment ? [{ author: { login: "coderabbitai" }, body: r.comment, updatedAt: r.at ?? new Date().toISOString() }] : [],
    ),
    commits: nodes([
      {
        commit: {
          committedDate: day(1),
          statusCheckRollup: {
            state: "SUCCESS",
            contexts: nodes(
              r?.title
                ? [{ __typename: "CheckRun", name: "CodeRabbit", title: r.title, status: r.status ?? "COMPLETED", conclusion: "SUCCESS" }]
                : [],
            ),
          },
        },
      },
    ]),
  };
}
export const LIMITED = "<!-- rate limited by coderabbit.ai -->\n**Next included review available in 59 minutes.**";

export function store(...raw: (RawIssue | RawPull)[]) {
  const s = new Store(":memory:", "me");
  // Tests start without the imported to-dos.
  s.db.run("DELETE FROM tasks");
  s.saveRaw(raw);
  return s;
}
