/** The few things the dispatcher does on GitHub by itself, and how it finds out if it did them already. It uses `gh`. */
import { Refused, refused } from "./outcome.ts";
import type { Exec } from "./t3.ts";

/** GitHub's clock and this one can differ a little. */
const SLACK = 30_000;
const from = (since: string) => `${new Date(+new Date(since) - SLACK).toISOString().slice(0, 19)}Z`;
const lines = (s: string) => s.split("\n").filter(Boolean);

export class GitHub {
  private login = "";
  private branches = new Map<string, string>();
  private org: string;
  private exec: Exec;
  constructor(org: string, exec: Exec) {
    this.org = org;
    this.exec = exec;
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
  private me = async () => (this.login ||= (await this.exec(["gh", "api", "user", "--jq", ".login"])).trim());

  comment = async (repo: string, number: number, body: string) => {
    await this.write(["gh", "pr", "comment", String(number), "--repo", `${this.org}/${repo}`, "--body", body]);
  };
  /** Whether the user's account has posted this since then. Anybody else could write the same words. */
  commented = async (repo: string, number: number, body: string, since: string): Promise<boolean> => {
    const me = await this.me();
    const at = from(since);
    const path = `repos/${this.org}/${repo}/issues/${number}/comments?per_page=100&since=${at}`;
    const jq = `.[] | select(.created_at >= "${at}") | [.user.login, .body] | @json`;
    return lines(await this.exec(["gh", "api", "--paginate", path, "--jq", jq])).some((l) => {
      const [by, text] = JSON.parse(l) as [string, string];
      return by === me && text.trim() === body;
    });
  };

  askReview = async (repo: string, number: number, login: string) => {
    const path = `repos/${this.org}/${repo}/pulls/${number}/requested_reviewers`;
    await this.write(["gh", "api", "--silent", "--method", "POST", path, "-f", `reviewers[]=${login}`]);
  };
  /** Whether they are asked now, or were since then: a review takes the request off again. */
  asked = async (repo: string, number: number, login: string, since: string): Promise<boolean> => {
    const has = (out: string) => lines(out).some((l) => l.toLowerCase() === login.toLowerCase());
    const pull = `repos/${this.org}/${repo}/pulls/${number}/requested_reviewers`;
    if (has(await this.exec(["gh", "api", pull, "--jq", ".users[].login"]))) return true;
    const path = `repos/${this.org}/${repo}/issues/${number}/events?per_page=100`;
    const jq = `.[] | select(.event == "review_requested" and .created_at >= "${from(since)}") | .requested_reviewer.login // empty`;
    return has(await this.exec(["gh", "api", "--paginate", path, "--jq", jq]));
  };

  assign = async (repo: string, number: number, who: string) => {
    const login = await this.me();
    if (login.toLowerCase() !== who.toLowerCase()) throw new Error(`Naydra is signed in to GitHub as ${login}, not as ${who}`);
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
