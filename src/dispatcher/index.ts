/** Runs on plain Node as well as Bun: no dependencies, only syntax Node can strip, and imports with their extension. */
import { setTimeout as sleep } from "node:timers/promises";
import { type AskReview, type AssignMe, type Comment, Dispatcher, type Lines, type ReadReviewPull } from "./dispatch.ts";
import { relay } from "./relay.ts";
import { exec, T3 } from "./t3.ts";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};
const base = need("LINES_URL").replace(/\/$/, "");
const org = process.env.LINES_ORG ?? "PoliNetworkOrg";
const headers = {
  authorization: `Bearer ${need("LINES_AGENT_TOKEN")}`,
  "content-type": "application/json",
  ...(process.env.ACCESS_CLIENT_ID
    ? { "cf-access-client-id": process.env.ACCESS_CLIENT_ID, "cf-access-client-secret": need("ACCESS_CLIENT_SECRET") }
    : {}),
};

async function api<T>(path: string, body?: unknown): Promise<T> {
  // Without a valid service token, Cloudflare Access answers with a redirect to its sign-in page.
  const res = await fetch(`${base}/api/dispatch/${path}`, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok)
    throw new Error(
      `Lines answered ${res.status}${res.status >= 300 && res.status < 400 ? " (Cloudflare Access refused the service token)" : ""}`,
    );
  return (await res.json()) as T;
}
const lines: Lines = {
  // Version 4 checks the PR head for automatic review requests.
  poll: () => api("poll?v=4"),
  update: async (u) => void (await api("update", u)),
  sent: async (id, busy, error, reviewBase) => void (await api("sent", { id, busy, error, reviewBase })),
};
const comment: Comment = async (repo, number, body) => {
  await exec(["gh", "pr", "comment", String(number), "--repo", `${org}/${repo}`, "--body", body]);
};

const askReview: AskReview = async (repo, number, login) => {
  await exec([
    "gh",
    "api",
    "--silent",
    "--method",
    "POST",
    `repos/${org}/${repo}/pulls/${number}/requested_reviewers`,
    "-f",
    `reviewers[]=${login}`,
  ]);
};
const readReviewPull: ReadReviewPull = async (repo, number, reviewer) => {
  const query = `query($org:String!, $repo:String!, $number:Int!, $check:Boolean!) {
    repository(owner:$org, name:$repo) { pullRequest(number:$number) {
      headRefOid state isDraft updatedAt
      mergeable @include(if:$check)
      statusCheckRollup @include(if:$check) { state }
      latestReviews(first:15) @include(if:$check) { nodes { author { login } submittedAt } }
      reviewRequests(first:10) @include(if:$check) { nodes { requestedReviewer { ... on User { login } } } }
    } }
  }`;
  const result = JSON.parse(
    await exec([
      "gh",
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `org=${org}`,
      "-f",
      `repo=${repo}`,
      "-F",
      `number=${number}`,
      "-F",
      `check=${!!reviewer}`,
    ]),
  ) as {
    data: {
      repository: {
        pullRequest: {
          headRefOid: string;
          state: string;
          isDraft: boolean;
          updatedAt: string;
          mergeable?: string;
          statusCheckRollup?: { state: string } | null;
          latestReviews?: { nodes: { author: { login: string } | null; submittedAt?: string }[] };
          reviewRequests?: { nodes: { requestedReviewer: { login?: string } | null }[] };
        };
      };
    };
  };
  const pull = result.data.repository.pullRequest;
  return {
    head: pull.headRefOid,
    open: pull.state === "OPEN",
    draft: pull.isDraft,
    updated: pull.updatedAt,
    blocked: !!reviewer && (pull.mergeable !== "MERGEABLE" || ["FAILURE", "ERROR"].includes(pull.statusCheckRollup?.state ?? "")),
    reviewedAt: pull.latestReviews?.nodes.find((r) => r.author?.login === reviewer)?.submittedAt,
    requested: pull.reviewRequests?.nodes.some((r) => r.requestedReviewer?.login === reviewer),
  };
};

let login = "";
const assignMe: AssignMe = async (repo, number, me) => {
  login ||= (await exec(["gh", "api", "user", "--jq", ".login"])).trim();
  if (login.toLowerCase() !== me.toLowerCase()) throw new Error(`Naydra is signed in to GitHub as ${login}, not as ${me}`);
  const path = `repos/${org}/${repo}/issues/${number}/assignees`;
  const now = await exec(["gh", "api", "--method", "POST", path, "-f", `assignees[]=${login}`, "--jq", ".assignees[].login"]);
  // GitHub says yes and leaves out whoever can't be assigned.
  if (!now.split("\n").includes(login)) throw new Error(`GitHub didn't accept ${login} for ${repo}#${number}`);
};

const branches = new Map<string, string>();
async function defaultBranch(repo: string): Promise<string> {
  const hit = branches.get(repo);
  if (hit) return hit;
  const name = (
    await exec(["gh", "repo", "view", `${org}/${repo}`, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"])
  ).trim();
  if (!name) throw new Error(`Couldn't read ${repo}'s default branch`);
  branches.set(repo, name);
  return name;
}

const d = new Dispatcher(lines, new T3(), comment, defaultBranch, askReview, assignMe, readReviewPull);
console.log(`Dispatcher: ${base} → T3 Code`);
// Optional: the Lines MCP server for the agents on this machine, at http://127.0.0.1:<port>/mcp.
const port = process.env.LINES_MCP_PORT;
if (port) relay(`${base}/mcp`, headers).listen(Number(port), "127.0.0.1", () => console.log(`MCP: http://127.0.0.1:${port}/mcp`));
let looked = 0;
let wait = 0;
for (;;) {
  try {
    const { jobs, watch } = await lines.poll();
    for (const j of jobs) await d.run(j);
    // Only now: a job that fails is tried again after longer and longer waits, which gives T3 Code time to restart.
    wait = 0;
    if (Date.now() - looked > 20_000) {
      looked = Date.now();
      await d.watch(watch);
    }
  } catch (e) {
    wait = Math.min(60, wait * 2 || 2);
    console.error(e instanceof Error ? e.message : e, `(next try in ${wait}s)`);
    await sleep(wait * 1000);
  }
}
