/** A made-up GitHub with one organization, for everything around the App: creating it, installing it, reading with it. */
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import type { Raw } from "../src/server/raw";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
/** The older format, as GitHub hands it out. */
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

export class GitHub {
  org = "Acme";
  /** Whoever sits in front of the browser, and everybody's number. */
  login = "anna";
  ids: Record<string, number> = { anna: 11, marco: 12, luigi: 13, eve: 66 };
  members = ["anna", "marco", "luigi"];
  /** Invited, but they haven't said yes. */
  invited: string[] = [];
  /** GitHub leaves these out of the list, though they are members. */
  hidden: string[] = [];
  /** What the list of members, or a question about one, is answered with instead. */
  broken: number | null = null;
  /** GitHub stops answering at this page of the list. */
  brokenPage = 0;
  /** The verifiers that codes from signing in were made for: a code only counts with the right one. */
  private challenge: string | null = null;
  repos = [
    { name: "web", private: false },
    { name: "api", private: false },
    { name: "secret", private: true },
  ];
  raws: Raw[] = [];
  /** What the owner did on GitHub. */
  app: { hook: boolean } | null = null;
  installed: string[] | null = null;
  token = 0;
  /** Tokens before this one are refused. */
  valid = 0;
  personal = "a-personal-token";
  limit = 5000;
  deliveries: { delivered_at: string; event: string; status_code: number }[] = [];
  permissions: Record<string, string> = {
    metadata: "read",
    issues: "read",
    pull_requests: "read",
    checks: "read",
    statuses: "read",
    members: "read",
  };
  /** Its clock, compared with ours. */
  clock = 0;
  suspended = false;
  /** It wants no more codes, and says so with these headers. */
  tired: Record<string, string> | null = null;
  /** Repos whose new name only the REST API knows yet: from new to old. */
  behind: Record<string, string> = {};
  /** Repos that get another name right after they have been listed: from old to new. */
  moving: Record<string, string> = {};
  calls: string[] = [];
  /** How often each kind of GraphQL query came. */
  reads = { full: 0, minute: 0 };

  /** The owner presses "Create" and gets back to Lines with a code. */
  create(form: { action: string; manifest: string }) {
    const m = JSON.parse(form.manifest) as { redirect_url: string; hook_attributes?: unknown };
    this.app = { hook: !!m.hook_attributes };
    return `${m.redirect_url}?code=created&state=${new URL(form.action).searchParams.get("state")}`;
  }
  /** They choose repos and press "Install". */
  install(url: string, back: string, repos = this.repos.map((r) => r.name)) {
    this.installed = repos;
    return `${back}/auth/github?code=who&installation_id=7&setup_action=install&state=${new URL(url).searchParams.get("state")}`;
  }

  /** Somebody presses "Authorize". Returns the way back. */
  authorize(to: string) {
    const q = new URL(to).searchParams;
    this.challenge = q.get("code_challenge");
    return `${q.get("redirect_uri")}?code=who&state=${q.get("state")}`;
  }

  /** null: it's the App. As the real one: 404 for an App that isn't there, 401 for a signature that it doesn't accept. */
  private refuse(auth: string): Response | null {
    if (!this.app) return Response.json({ message: "Integration not found" }, { status: 404 });
    return this.isApp(auth) ? null : Response.json({ message: "Bad credentials" }, { status: 401 });
  }
  private isApp(auth: string) {
    const [head, body, signature] = auth.split(".");
    if (!signature) return false;
    const { iss, iat, exp } = JSON.parse(Buffer.from(body as string, "base64url").toString()) as { iss: string; iat: number; exp: number };
    const key = createPublicKey(publicKey.export({ type: "spki", format: "pem" }));
    return (
      iss === "Iv1.app" &&
      iat <= this.now() &&
      exp > this.now() &&
      exp <= this.now() + 600 &&
      verify("sha256", Buffer.from(`${head}.${body}`), key, Buffer.from(signature, "base64url"))
    );
  }

  private now = () => Math.floor((Date.now() + this.clock) / 1000);

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const at = `${method} ${url.pathname}`;
    this.calls.push(at);
    const auth = (new Headers(init.headers).get("authorization") ?? "").replace("Bearer ", "");
    const no = (status: number, message: string) => Response.json({ message }, { status });
    if (at === "POST /login/oauth/access_token") {
      if (this.tired) return Response.json({}, { status: 403, headers: this.tired });
      const { code, code_verifier: v, client_secret: s } = JSON.parse(String(init.body));
      const fits = !this.challenge || (v && createHash("sha256").update(v).digest("base64url") === this.challenge);
      this.challenge = null;
      if (code !== "who" || s !== "client-secret" || !fits) return Response.json({ error: "bad_verification_code" });
      return Response.json({ access_token: "of-a-person" });
    }
    if (at === "GET /user")
      return auth === "of-a-person" ? Response.json({ id: this.ids[this.login], login: this.login }) : no(401, "Bad credentials");
    if (at === "POST /app-manifests/created/conversions")
      return Response.json(
        {
          id: 1,
          slug: "lines-for-acme",
          name: "Lines for Acme",
          owner: { login: this.org },
          client_id: "Iv1.app",
          client_secret: "client-secret",
          webhook_secret: this.app?.hook ? "hook-secret" : null,
          pem: PEM,
        },
        { status: 201 },
      );
    if (url.pathname.toLowerCase() === `/orgs/${this.org.toLowerCase()}`) return Response.json({ login: this.org });
    if (at === "GET /app") return this.refuse(auth) ?? Response.json({ id: 1 });
    if (at === `GET /orgs/${this.org}/installation`) {
      const refused = this.refuse(auth);
      if (refused) return refused;
      if (!this.installed) return no(404, "Not Found");
      return Response.json({
        id: 7,
        html_url: "https://github.com/organizations/Acme/settings/installations/7",
        permissions: this.permissions,
      });
    }
    if (at === "GET /app/hook/deliveries") return this.refuse(auth) ?? Response.json(this.deliveries);
    if (at === "POST /app/installations/7/access_tokens") {
      const refused = this.refuse(auth);
      if (refused) return refused;
      if (this.suspended) return no(403, "This installation has been suspended");
      return Response.json({ token: `installed-${++this.token}`, expires_at: new Date(Date.now() + 36e5).toISOString() }, { status: 201 });
    }

    const n = /^installed-(\d+)$/.exec(auth)?.[1];
    if (auth !== this.personal && !(n && Number(n) > this.valid))
      return url.pathname.startsWith("/orgs/") ? no(404, "Not Found") : no(401, "Bad credentials");
    const person = (login: string) => ({ id: this.ids[login], login });
    if (at === `GET /orgs/${this.org}/members`) {
      if (this.broken) return no(this.broken, "Not now");
      const n = Number(url.searchParams.get("page"));
      if (n === this.brokenPage) return no(502, "Not now");
      return Response.json(
        this.members
          .filter((l) => !this.hidden.includes(l))
          .map(person)
          .slice((n - 1) * 100, n * 100),
      );
    }
    const asked = /^GET \/orgs\/[\w-]+\/memberships\/([\w-]+)$/.exec(at)?.[1];
    if (asked) {
      if (this.broken) return no(this.broken, "Not now");
      const state = this.members.includes(asked) ? "active" : this.invited.includes(asked) ? "pending" : null;
      return state ? Response.json({ state, user: person(asked) }) : no(404, "Not Found");
    }
    const number = /^GET \/user\/(\d+)$/.exec(at)?.[1];
    if (number) {
      const login = Object.keys(this.ids).find((l) => this.ids[l] === Number(number));
      return login ? Response.json(person(login)) : no(404, "Not Found");
    }
    if (at === "GET /installation/repositories") {
      const some = this.repos.filter((r) => this.installed?.includes(r.name));
      return Response.json({ total_count: some.length, repositories: some.map((r) => ({ node_id: `R_${r.name}`, ...r })) });
    }
    if (at === `GET /orgs/${this.org}/repos`)
      return Response.json(this.repos.filter((r) => !r.private || this.installed?.includes(r.name)));
    if (at === "GET /rate_limit")
      return Response.json({
        resources: { graphql: { limit: this.limit, remaining: this.limit - 100, reset: Math.floor(Date.now() / 1000) + 600 } },
      });
    if (url.pathname.endsWith("/assignees")) return Response.json([{ login: "anna", type: "User" }]);
    if (at === "POST /graphql") return Response.json({ data: this.graphql(String(init.body)) });
    return no(404, "Not Found");
  };

  private graphql(body: string): unknown {
    const { query, variables: v } = JSON.parse(body) as {
      query: string;
      variables: { r?: string; ids?: string[] } & Record<string, unknown>;
    };
    const page = <T>(nodes: T[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
    // An App sees every public repo, also those that nobody gave it.
    const repos = this.repos
      .filter((r) => !r.private)
      .map((r) => ({ id: `R_${r.name}`, name: this.behind[r.name] ?? r.name, isPrivate: r.private }));
    const of = (repo: string | undefined, type: string) =>
      this.raws.filter((x) => x.repository.name === repo && x.__typename === type && !this.moving[repo]);
    if (/organization\(login/.test(query) && query.includes("issues(first")) {
      this.reads.minute++;
      const nodes = repos.map((r) => ({
        ...r,
        issues: page(
          of(r.name, "Issue").map((x) => ({
            id: x.id,
            updatedAt: x.updatedAt,
            parent: null,
            subIssuesSummary: { total: 0 },
            issueDependenciesSummary: { totalBlockedBy: 0 },
          })),
        ),
        pullRequests: page(of(r.name, "PullRequest").map((x) => ({ id: x.id, updatedAt: x.updatedAt }))),
      }));
      return { organization: { repositories: page(nodes) } };
    }
    if (/organization\(login/.test(query)) {
      this.reads.full++;
      return { organization: { repositories: page(repos) } };
    }
    if (v.ids) return { nodes: v.ids.map((i) => this.raws.find((x) => x.id === i) ?? null) };
    if (query.includes("repository(owner")) {
      const type = query.includes("pullRequests(first") ? "PullRequest" : "Issue";
      const nodes = of(v.r, type).filter((x) => type === "Issue" || query.includes("states:[OPEN]") === (x.state === "OPEN"));
      return {
        repository: {
          id: `R_${v.r}`,
          name: v.r,
          isPrivate: false,
          owner: { login: this.org },
          [type === "Issue" ? "issues" : "pullRequests"]: page(nodes),
        },
      };
    }
    // Where records are now that a list has missed.
    return Object.fromEntries(
      Object.entries(v).map(([k, id]) => {
        const x = this.raws.find((y) => y.id === id);
        if (!x) return [k, null];
        const { name } = x.repository;
        const repository = { id: `R_${name}`, name: this.moving[name] ?? name, isPrivate: false, owner: { login: this.org } };
        return [k, { id, number: x.number, repository }];
      }),
    );
  }
}
