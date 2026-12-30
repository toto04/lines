/**
 * Lines' own GitHub App. The organization creates it from Lines' setup page (GitHub's manifest flow), so nobody copies a
 * token. It can only read. Its keys are in the database and never leave the server.
 */
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { Conflict } from "./errors";
import { GitHubError } from "./github";
import type { Kv, Someone } from "./store";

const API = "https://api.github.com";
/** No code, and nothing to write. */
export const PERMISSIONS = {
  metadata: "read",
  issues: "read",
  pull_requests: "read",
  checks: "read",
  statuses: "read",
  members: "read",
} as const;
const EVENTS = [
  "issues",
  "issue_comment",
  "issue_dependencies",
  "sub_issues",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "pull_request_review_thread",
  "check_run",
  "check_suite",
  "status",
  "repository",
];
/** Where GitHub sends people back to. The App keeps these addresses, so changing them means changing every App by hand. */
export const CREATED = "/setup/created";
export const BACK = "/auth/github";
export const HOOK = "/webhooks/github";
const TICKET = 36e5;

interface Saved {
  org: string;
  id: number;
  slug: string;
  name: string;
  clientId: string;
  clientSecret: string;
  key: string;
  /** null: GitHub can't reach this Lines, so the App was made without a webhook. */
  hook: string | null;
  /** It has been installed, so Lines reads with it. */
  ready?: boolean;
}
export interface Repo {
  id: string;
  name: string;
  isPrivate: boolean;
}
export interface Delivery {
  at: string;
  event: string;
  code: number;
}

/** Can GitHub send something to this address? */
export function reachable(url: string): boolean {
  const { protocol, hostname: h } = new URL(url);
  const inside =
    !h.includes(".") ||
    /\.(local|localhost|internal|lan|home|test|home\.arpa)$/.test(h) ||
    /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(h);
  // An IPv6 address is in brackets and has no dots.
  return protocol === "https:" && !inside;
}

export async function rest(path: string, token?: string, method = "GET"): Promise<{ status: number; data: unknown }> {
  try {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), accept: "application/vnd.github+json", "user-agent": "lines" },
      signal: AbortSignal.timeout(20_000),
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  } catch (e) {
    throw new GitHubError(`GitHub can't be reached. ${e instanceof Error ? e.message : e}`);
  }
}
const failed = (what: string, r: { status: number; data: unknown }) =>
  new GitHubError(`${what} (${(r.data as { message?: string } | null)?.message ?? "no reason given"}, HTTP ${r.status})`);

/**
 * How often Lines asks GitHub who somebody is. Anybody can come back with a made-up code, and only GitHub can tell. It allows
 * 2,000 of these an hour and may block an App that goes on after that, which would also end the reading. This stays below: so
 * many at once, and one more every `EACH` milliseconds.
 */
const AT_ONCE = 30;
const EACH = 3000;
/** How long Lines leaves GitHub alone when it says no without saying for how long. It doubles each time, up to an hour. */
const PAUSE = 60_000;
const LONGEST = 3600_000;

export class GitHubApp {
  private cached: { token: string; until: number } | null = null;
  /** When all of `AT_ONCE` can be asked again. */
  private askedUntil = 0;
  /** GitHub wants to be left alone until then. */
  private quietUntil = 0;
  private pause = 0;
  constructor(private kv: Kv) {}

  get saved(): Saved | null {
    return JSON.parse(this.kv.get("app") || "null") as Saved | null;
  }
  private save(s: Saved) {
    this.kv.set("app", JSON.stringify(s));
    this.cached = null;
  }
  private need(): Saved {
    const s = this.saved;
    if (!s) throw new GitHubError("Lines has no GitHub App yet");
    return s;
  }

  /* Who came back from GitHub has to be who left for it. */
  private ticket(kind: "create" | "install"): string {
    const old = JSON.parse(this.kv.get(`ticket-${kind}`) || "null") as { state: string; until: number } | null;
    const t =
      old && old.until > Date.now() + TICKET / 2 ? old : { state: randomBytes(24).toString("base64url"), until: Date.now() + TICKET };
    this.kv.set(`ticket-${kind}`, JSON.stringify(t));
    return t.state;
  }
  private use(kind: "create" | "install", state: string | null) {
    const t = JSON.parse(this.kv.get(`ticket-${kind}`) || "null") as { state: string; until: number } | null;
    if (!t || t.state !== state || t.until < Date.now()) throw new Conflict("This way back from GitHub is too old. Start again from here.");
    this.kv.set(`ticket-${kind}`, "");
  }

  /** What the page sends to GitHub so that it offers to create the App. */
  async begin(org: string, url: string): Promise<{ action: string; manifest: string }> {
    if (!/^[a-z\d](?:[a-z\d-]{0,38})$/i.test(org)) throw new Conflict("Type only the name, as in github.com/<name>.");
    if (this.saved && !(await this.gone())) throw new Conflict(`There is a GitHub App already: ${this.saved.name}`);
    const found = await rest(`/orgs/${org}`);
    if (found.status === 404)
      throw new Conflict(`GitHub knows no organization called ${org}. A personal account isn't one: Lines needs an organization.`);
    // Without an answer the form still works. GitHub checks the name itself.
    const name = (found.status === 200 && (found.data as { login?: string }).login) || org;
    const manifest = {
      name: `Lines for ${name}`.slice(0, 34),
      url,
      description: "Shows this organization's pull requests, issues and plans. It only reads.",
      public: false,
      redirect_url: url + CREATED,
      callback_urls: [url + BACK],
      request_oauth_on_install: true,
      default_permissions: PERMISSIONS,
      ...(reachable(url) && { hook_attributes: { url: url + HOOK, active: true }, default_events: EVENTS }),
    };
    return {
      action: `https://github.com/organizations/${name}/settings/apps/new?state=${this.ticket("create")}`,
      manifest: JSON.stringify(manifest),
    };
  }

  /** GitHub has created the App, and gives its keys away once. */
  async created(code: string | null, state: string | null, org: string | null): Promise<Saved> {
    this.use("create", state);
    const r = await rest(`/app-manifests/${encodeURIComponent(code ?? "")}/conversions`, undefined, "POST");
    if (r.status !== 201) throw failed("GitHub didn't hand over the App's keys", r);
    const a = r.data as {
      id: number;
      slug: string;
      name: string;
      owner: { login: string };
      client_id: string;
      client_secret: string;
      webhook_secret: string | null;
      pem: string;
    };
    if (org && a.owner.login.toLowerCase() !== org.toLowerCase())
      throw new Conflict(`That App belongs to ${a.owner.login}, and this Lines is about ${org}. Delete it on GitHub and start again.`);
    const s: Saved = {
      org: a.owner.login,
      id: a.id,
      slug: a.slug,
      name: a.name,
      clientId: a.client_id,
      clientSecret: a.client_secret,
      key: a.pem,
      hook: a.webhook_secret || null,
    };
    this.save(s);
    return s;
  }

  installUrl = () => `https://github.com/apps/${this.need().slug}/installations/new?state=${this.ticket("install")}`;
  /** `way`: how this browser proves on its way back that it's the one that left (door.ts). In the setup there is one for all. */
  signInUrl = (url: string, way?: { state: string; challenge: string }) =>
    `https://github.com/login/oauth/authorize?${new URLSearchParams({
      client_id: this.need().clientId,
      redirect_uri: url + BACK,
      state: way?.state ?? this.ticket("install"),
      ...(way && { code_challenge: way.challenge, code_challenge_method: "S256" }),
    })}`;
  /** The App's own page, for its owners. */
  get settingsUrl() {
    const s = this.need();
    return `https://github.com/organizations/${s.org}/settings/apps/${s.slug}`;
  }

  /** Somebody comes back from installing it. */
  installedBy(state: string | null) {
    this.use("install", state);
  }
  /** Counts one more question, unless there have been too many. */
  private mayAsk(): boolean {
    const at = Date.now();
    const next = Math.max(this.askedUntil, at) + EACH;
    if (at < this.quietUntil || next > at + AT_ONCE * EACH) return false;
    this.askedUntil = next;
    return true;
  }
  /**
   * GitHub said no to a question from `asked`. It says until when in one of two ways, or not at all:
   * https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit
   */
  private leaveAlone({ headers }: Response, asked: number) {
    const at = Date.now();
    const wait = Number(headers.get("retry-after"));
    const reset = headers.get("x-ratelimit-remaining") === "0" ? Number(headers.get("x-ratelimit-reset")) * 1000 : 0;
    let until = wait > 0 ? at + wait * 1000 : reset;
    if (!(until > at)) {
      // Several were on their way at once. That's one no, not many.
      if (asked < this.quietUntil) return;
      this.pause = Math.min(Math.max(this.pause * 2, PAUSE), LONGEST);
      until = at + this.pause;
    }
    this.quietUntil = Math.max(this.quietUntil, until);
  }
  /** Who came back. Their token is used for this one question and then thrown away. */
  async who(code: string | null, verifier?: string): Promise<Someone> {
    const s = this.need();
    if (!code) throw new Conflict("GitHub didn't say who you are. Try again.");
    // Without a verifier it's somebody who sets Lines up, and no stranger gets that far.
    if (verifier && !this.mayAsk()) throw new Conflict("Too many sign-ins at once. Try again in a minute.");
    let token: string | undefined;
    const asked = Date.now();
    try {
      const res = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", "user-agent": "lines" },
        body: JSON.stringify({
          client_id: s.clientId,
          client_secret: s.clientSecret,
          code,
          ...(verifier && { code_verifier: verifier }),
        }),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 403 || res.status === 429) this.leaveAlone(res, asked);
      else this.pause = 0;
      token = ((await res.json()) as { access_token?: string }).access_token;
    } catch {
      // Said below.
    }
    const me = token ? await rest("/user", token) : null;
    const { id, login } = (me?.data ?? {}) as Partial<Someone>;
    if (me?.status !== 200 || !Number.isInteger(id) || !login) throw new Conflict("GitHub didn't say who you are. Try again.");
    return { id: id as number, login };
  }

  /** Who has this login in the organization. Somebody who was only invited isn't active yet. */
  async member(login: string): Promise<{ id: number; active: boolean } | null> {
    const r = await rest(`/orgs/${this.need().org}/memberships/${encodeURIComponent(login)}`, await this.token());
    if (r.status === 401) this.forget();
    if (r.status === 404) return null;
    const { state, user } = (r.data ?? {}) as { state?: string; user?: { id?: number } };
    // Half an answer isn't a no.
    if (r.status !== 200 || (state !== "active" && state !== "pending") || !Number.isInteger(user?.id))
      throw failed("GitHub didn't say who is a member", r);
    return { id: user?.id as number, active: state === "active" };
  }
  async isMember({ id, login }: Someone): Promise<boolean> {
    const m = await this.member(login);
    return !!m?.active && m.id === id;
  }
  /** Everybody in the organization: their login by their number. */
  async members(): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    for (let page = 1; ; page++) {
      const r = await rest(`/orgs/${this.need().org}/members?per_page=100&page=${page}`, await this.token());
      if (r.status === 401) this.forget();
      if (r.status !== 200 || !Array.isArray(r.data)) throw failed("GitHub didn't list the members", r);
      for (const m of r.data as Someone[]) out.set(m.id, m.login);
      if (r.data.length < 100) return out;
    }
  }
  /** For somebody who isn't on that list. Their login may be another one by now, or there is no such account any more. */
  async hasLeft(id: number): Promise<boolean> {
    const r = await rest(`/user/${id}`, await this.token());
    if (r.status === 404) return true;
    const u = r.data as Partial<Someone> | null;
    if (r.status !== 200 || !u?.login || u.id !== id) throw failed("GitHub didn't say who that is", r);
    return !(await this.isMember({ id, login: u.login }));
  }

  /** What the App shows to speak for itself. */
  private jwt(): string {
    const s = this.need();
    const now = Math.floor(Date.now() / 1000);
    const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    // The two clocks may be five minutes apart. GitHub allows ten between the two times.
    const text = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 300, exp: now + 300, iss: s.clientId })}`;
    return `${text}.${sign("sha256", Buffer.from(text), createPrivateKey(s.key)).toString("base64url")}`;
  }
  /** GitHub says 404 for an App that isn't there, and 401 when it doesn't accept the signature. Then the App is fine. */
  private refused() {
    return new GitHubError(`GitHub refused the key of the App "${this.need().name}". Check that the server's clock is right.`);
  }
  /** Somebody has deleted it on GitHub. */
  async gone(): Promise<boolean> {
    const r = await rest("/app", this.jwt());
    if (r.status === 401) throw this.refused();
    if (r.status !== 200 && r.status !== 404) throw failed("GitHub didn't say if the App is still there", r);
    return r.status === 404;
  }
  async installation(): Promise<{ id: number; url: string; permissions: Record<string, string> } | null> {
    const s = this.need();
    const r = await rest(`/orgs/${s.org}/installation`, this.jwt());
    if (r.status === 404) return null;
    if (r.status === 401) throw this.refused();
    if (r.status !== 200) throw failed("GitHub didn't say if the App is installed", r);
    const i = r.data as { id: number; html_url: string; permissions: Record<string, string> };
    return { id: i.id, url: i.html_url, permissions: i.permissions };
  }
  /** From now on Lines reads with it. */
  ready(ready: boolean) {
    this.save({ ...this.need(), ready });
  }

  /** For reading. GitHub gives them out for an hour. */
  async token(): Promise<string> {
    if (this.cached && this.cached.until > Date.now() + 5 * 60_000) return this.cached.token;
    const s = this.need();
    const i = await this.installation();
    if (!i) throw new GitHubError(`The GitHub App "${s.name}" isn't installed on ${s.org} any more, or somebody deleted it`);
    const r = await rest(`/app/installations/${i.id}/access_tokens`, this.jwt(), "POST");
    if (r.status !== 201) throw failed(`GitHub didn't let the App "${s.name}" in`, r);
    const { token, expires_at } = r.data as { token: string; expires_at: string };
    this.cached = { token, until: Date.parse(expires_at) };
    return token;
  }
  /** GitHub refused the token, so the next read needs another one. */
  forget() {
    this.cached = null;
  }

  /** The repos that an admin chose on GitHub when they installed the App. */
  async repos(): Promise<Repo[]> {
    const out: Repo[] = [];
    for (let page = 1; ; page++) {
      const r = await rest(`/installation/repositories?per_page=100&page=${page}`, await this.token());
      if (r.status === 401) this.forget();
      if (r.status !== 200) throw failed("GitHub didn't list the App's repos", r);
      const d = r.data as { total_count: number; repositories: { node_id: string; name: string; private: boolean }[] };
      out.push(...d.repositories.map((x) => ({ id: x.node_id, name: x.name, isPrivate: x.private })));
      if (out.length >= d.total_count) break;
      // What is missing here would be removed from Lines' copy.
      if (!d.repositories.length) throw new GitHubError("GitHub didn't list all of the App's repos");
    }
    if (!out.length) throw new GitHubError("The GitHub App wasn't given any repos. Choose them on GitHub.");
    return out;
  }

  /** The last webhooks, as GitHub saw them, newest first. */
  async deliveries(): Promise<Delivery[]> {
    const r = await rest("/app/hook/deliveries?per_page=20", this.jwt());
    if (r.status !== 200) return [];
    return (r.data as { delivered_at: string; event: string; status_code: number }[]).map((d) => ({
      at: d.delivered_at,
      event: d.event,
      code: d.status_code,
    }));
  }
}
