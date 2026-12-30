/** The few things the dispatcher does on GitHub by itself, and how it finds out if it did them already. It uses `gh`. */
import type { ReadReviewPull } from "./dispatch.ts";
import { Refused, refused } from "./outcome.ts";
import type { Exec } from "./t3.ts";

/** GitHub's clock and this one can differ a little. */
const SLACK = 30_000;
const MINUTE = 60_000;
const from = (since: string) => `${new Date(+new Date(since) - SLACK).toISOString().slice(0, 19)}Z`;
const lines = (s: string) => s.split("\n").filter(Boolean);
const names = (out: string, login: string) => lines(out).some((l) => l.toLowerCase() === login.toLowerCase());

/** Whose machine this is. `github`: their number there, which stays when the login changes. */
export interface Owner {
  login?: string;
  github?: number | null;
}

export class GitHub {
  private account = { login: "", id: 0, at: 0 };
  private branches = new Map<string, string>();
  private org: string;
  private exec: Exec;
  private owner: () => Owner;
  /** `owner`: who this machine works for, once Lines has said it. */
  constructor(org: string, exec: Exec, owner: () => Owner = () => ({})) {
    this.org = org;
    this.exec = exec;
    this.owner = owner;
  }

  /** Runs a command that changes something, and says when it certainly didn't. */
  private async write(cmd: string[]): Promise<string> {
    try {
      return await this.exec(cmd);
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      throw refused(text) ? new Refused(text) : e;
    }
  }
  /** Somebody with two accounts can switch between them at any time. */
  private async me(newest = false) {
    if (newest || Date.now() - this.account.at > MINUTE) {
      const [login = "", id] = (await this.exec(["gh", "api", "user", "--jq", '"\\(.login) \\(.id)"'])).trim().split(" ");
      this.account = { login, id: Number(id) || 0, at: Date.now() };
    }
    return this.account;
  }
  /**
   * Throws `Refused` if `gh` is signed in as somebody else than the owner of this machine: what is done here is in their name.
   * It asks GitHub each time, so that switching back helps at once.
   */
  isOwner = async () => {
    const { login, github } = this.owner();
    if (!login) return;
    const me = await this.me(true);
    if (github && me.id ? me.id === github : me.login.toLowerCase() === login.toLowerCase()) return;
    throw new Refused(
      `gh is signed in as ${me.login} on this machine, but in Lines you are ${login}. Run there: gh auth switch (or gh auth login, if it doesn't know ${login} yet).`,
    );
  };

  comment = async (repo: string, number: number, body: string) => {
    await this.write(["gh", "pr", "comment", String(number), "--repo", `${this.org}/${repo}`, "--body", body]);
  };
  /** Matching comments by the user's account. An older copy in the clock-skew window is kept out of the next lookup. */
  priorComments = async (repo: string, number: number, body: string, since: string): Promise<string[]> => {
    const { login: me } = await this.me();
    const at = from(since);
    const path = `repos/${this.org}/${repo}/issues/${number}/comments?per_page=100&since=${at}`;
    const jq = `.[] | select(.created_at >= "${at}") | [(.id | tostring), .user.login, .body] | @json`;
    return lines(await this.exec(["gh", "api", "--paginate", path, "--jq", jq])).flatMap((l) => {
      const [id, by, text] = JSON.parse(l) as [string, string, string];
      return by === me && text.trim() === body ? [id] : [];
    });
  };
  commented = async (repo: string, number: number, body: string, since: string, prior: string[] = []) =>
    (await this.priorComments(repo, number, body, since)).some((id) => !prior.includes(id));

  askReview = async (repo: string, number: number, login: string) => {
    const path = `repos/${this.org}/${repo}/pulls/${number}/requested_reviewers`;
    await this.write(["gh", "api", "--silent", "--method", "POST", path, "-f", `reviewers[]=${login}`]);
  };
  /** Whether they are asked now, or were since then: a review takes the request off again. */
  asked = async (repo: string, number: number, login: string, since: string): Promise<boolean> => {
    if (await this.requested(repo, number, login)) return true;
    const path = `repos/${this.org}/${repo}/issues/${number}/events?per_page=100`;
    const jq = `.[] | select(.event == "review_requested" and .created_at >= "${from(since)}") | .requested_reviewer.login // empty`;
    return names(await this.exec(["gh", "api", "--paginate", path, "--jq", jq]), login);
  };
  /** Not with GraphQL: it answers with an error if a team is asked too and the token can't see teams. */
  private async requested(repo: string, number: number, login: string): Promise<boolean> {
    return names(await this.reviewers(repo, number), login);
  }

  /** One on each line. A team has an @ in front, which no login has. */
  private reviewers(repo: string, number: number): Promise<string> {
    const path = `repos/${this.org}/${repo}/pulls/${number}/requested_reviewers`;
    return this.exec(["gh", "api", path, "--jq", '.users[].login, (.teams[] | "@" + .slug)']);
  }

  /** What an automatic request and an author's round rest on, as it is right now. */
  readReviewPull: ReadReviewPull = async (repo, number, reviewer) => {
    const query = `query($org:String!, $repo:String!, $number:Int!, $check:Boolean!) {
      repository(owner:$org, name:$repo) { pullRequest(number:$number) {
        headRefOid state isDraft updatedAt author { login }
        mergeable @include(if:$check)
        statusCheckRollup @include(if:$check) { state }
        latestReviews(first:15) @include(if:$check) { nodes { author { __typename login } submittedAt } }
      } }
    }`;
    const result = JSON.parse(
      await this.exec([
        "gh",
        "api",
        "graphql",
        "-f",
        `query=${query}`,
        "-f",
        `org=${this.org}`,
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
            author?: { login: string } | null;
            mergeable?: string;
            statusCheckRollup?: { state: string } | null;
            latestReviews?: { nodes: { author: { __typename?: string; login: string } | null; submittedAt?: string }[] };
          };
        };
      };
    };
    const pull = result.data.repository.pullRequest;
    const asked = reviewer ? await this.reviewers(repo, number) : "";
    const others = (pull.latestReviews?.nodes ?? []).filter(
      (r) => r.author && r.author.__typename !== "Bot" && r.author.login !== pull.author?.login,
    );
    return {
      head: pull.headRefOid,
      open: pull.state === "OPEN",
      draft: pull.isDraft,
      updated: pull.updatedAt,
      blocked: !!reviewer && (pull.mergeable !== "MERGEABLE" || ["FAILURE", "ERROR"].includes(pull.statusCheckRollup?.state ?? "")),
      reviewedAt: pull.latestReviews?.nodes.find((r) => r.author?.login === reviewer)?.submittedAt,
      ...(reviewer ? { requested: names(asked, reviewer), taken: !!asked.trim() || others.length > 0 } : {}),
    };
  };

  assign = async (repo: string, number: number, who: string) => {
    const { login } = await this.me();
    if (login.toLowerCase() !== who.toLowerCase())
      throw new Error(`The GitHub CLI next to the dispatcher is signed in as ${login}, not as ${who}`);
    const path = `repos/${this.org}/${repo}/issues/${number}/assignees`;
    const now = await this.exec(["gh", "api", "--method", "POST", path, "-f", `assignees[]=${login}`, "--jq", ".assignees[].login"]);
    // GitHub says yes and leaves out whoever can't be assigned.
    if (!now.split("\n").includes(login)) throw new Error(`GitHub didn't accept ${login} for ${repo}#${number}`);
  };

  defaultBranch = async (repo: string): Promise<string> => {
    const hit = this.branches.get(repo);
    if (hit) return hit;
    const cmd = ["gh", "repo", "view", `${this.org}/${repo}`, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"];
    const name = (await this.exec(cmd)).trim();
    if (!name) throw new Error(`Couldn't read ${repo}'s default branch`);
    this.branches.set(repo, name);
    return name;
  };
}
