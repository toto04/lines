/** A made-up GitHub with one organization, for everything around the App: creating it, installing it, reading with it. */
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import type { Raw } from "../src/server/raw";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
/** The older format, as GitHub hands it out. */
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

export class GitHub {
  org = "Acme";
  login = "anna";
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

  private isApp(auth: string) {
    const [head, body, signature] = auth.split(".");
    if (!this.app || !signature) return false;
    const { iss, iat, exp } = JSON.parse(Buffer.from(body as string, "base64url").toString()) as { iss: string; iat: number; exp: number };
    const key = createPublicKey(publicKey.export({ type: "spki", format: "pem" }));
    return (
      iss === "Iv1.app" && exp - iat <= 600 && verify("sha256", Buffer.from(`${head}.${body}`), key, Buffer.from(signature, "base64url"))
    );
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const at = `${method} ${url.pathname}`;
    this.calls.push(at);
    const auth = (new Headers(init.headers).get("authorization") ?? "").replace("Bearer ", "");
    const no = (status: number, message: string) => Response.json({ message }, { status });
    if (at === "POST /login/oauth/access_token") return Response.json({ access_token: "of-a-person" });
    if (at === "GET /user") return auth === "of-a-person" ? Response.json({ login: this.login }) : no(401, "Bad credentials");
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
    if (at === "GET /app") return this.isApp(auth) ? Response.json({ id: 1 }) : no(401, "A JSON web token could not be decoded");
    if (at === `GET /orgs/${this.org}/installation`) {
      if (!this.isApp(auth)) return no(401, "A JSON web token could not be decoded");
      if (!this.installed) return no(404, "Not Found");
      return Response.json({
        id: 7,
        html_url: "https://github.com/organizations/Acme/settings/installations/7",
        permissions: this.permissions,
      });
    }
    if (at === "GET /app/hook/deliveries") return this.isApp(auth) ? Response.json(this.deliveries) : no(401, "No");
    if (at === "POST /app/installations/7/access_tokens") {
      if (!this.isApp(auth)) return no(401, "No");
      return Response.json({ token: `installed-${++this.token}`, expires_at: new Date(Date.now() + 36e5).toISOString() }, { status: 201 });
    }

    const n = /^installed-(\d+)$/.exec(auth)?.[1];
    if (auth !== this.personal && !(n && Number(n) > this.valid))
      return url.pathname.startsWith("/orgs/") ? no(404, "Not Found") : no(401, "Bad credentials");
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
    const repos = this.repos.filter((r) => !r.private).map((r) => ({ id: `R_${r.name}`, name: r.name, isPrivate: r.private }));
    const of = (repo: string | undefined, type: string) => this.raws.filter((x) => x.repository.name === repo && x.__typename === type);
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
        return [
          k,
          x ? { id, number: x.number, repository: { name: x.repository.name, isPrivate: false, owner: { login: this.org } } } : null,
        ];
      }),
    );
  }
}
