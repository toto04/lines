const e = process.env;
const list = (s: string | undefined, d: string[] = []) =>
  s === undefined
    ? d
    : s
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);

/** As browsers write it: small letters, and no port that goes without saying. Anything else stays wrong, for `checkEnv`. */
export const origin = (url: string) => (/^https?:\/\/[^/]+$/i.test(url) && URL.canParse(url) ? new URL(url).origin : url);
const access = !!(e.ACCESS_TEAM_DOMAIN || e.ACCESS_AUD);

export const env = {
  port: Number(e.PORT ?? 0),
  host: e.HOST ?? "127.0.0.1",
  db: e.LINES_DB ?? "data/lines.sqlite",
  /** The organization on GitHub, and the login of the person whose work this is. The setup page finds out both. */
  org: e.LINES_ORG?.trim() ?? "",
  me: e.LINES_ME?.trim() ?? "",
  /** Where people open Lines, if that isn't the address the setup page is opened at. */
  url: origin((e.LINES_URL ?? "").trim().replace(/\/+$/, "")),
  /** Read with until there is a GitHub App. */
  githubToken: e.GITHUB_TOKEN ?? "",
  /** Repos to leave out. Private ones are always left out unless LINES_PRIVATE_REPOS=1. */
  skipRepos: list(e.LINES_SKIP_REPOS),
  privateRepos: e.LINES_PRIVATE_REPOS === "1",
  pollSeconds: Number(e.LINES_POLL_SECONDS ?? 60),
  webhookSecret: e.LINES_WEBHOOK_SECRET ?? "",
  /**
   * "code": people sign in with GitHub, and whoever runs the server can get to the setup with a code from its log. "access":
   * the same, but every request must also carry a valid Cloudflare Access token. "off": everybody is the first person, for
   * local development only. Left out, it follows from the settings for Access.
   */
  auth: (e.LINES_AUTH || (access ? "access" : "code")) as "access" | "code" | "off",
  accessTeam: (e.ACCESS_TEAM_DOMAIN ?? "").replace(/^https?:\/\//, "").replace(/\/$/, ""),
  accessAud: e.ACCESS_AUD ?? "",
  /** People who may use the app. Empty: everybody the Access policy lets through. */
  emails: list(e.LINES_EMAILS).map((x) => x.toLowerCase()),
  /** For agents (MCP) and the dispatcher. */
  agentToken: e.LINES_AGENT_TOKEN ?? "",
  /** Read-only, for the phone and Mac widgets. */
  widgetToken: e.LINES_WIDGET_TOKEN ?? "",
};

export type Env = typeof env;

export function checkEnv() {
  const bad: string[] = [];
  if (!["access", "code", "off"].includes(env.auth)) bad.push("LINES_AUTH must be access, code or off");
  if (env.url && !/^https?:\/\/[^/]+$/.test(env.url))
    bad.push("LINES_URL must be an address without a path, such as https://lines.example.org");
  if (env.auth === "access" && !(env.accessTeam && env.accessAud))
    bad.push("ACCESS_TEAM_DOMAIN and ACCESS_AUD are needed with LINES_AUTH=access");
  if (env.auth === "off" && process.env.NODE_ENV === "production") bad.push("LINES_AUTH=off is for development only");
  if (env.agentToken && env.agentToken.length < 24) bad.push("LINES_AGENT_TOKEN is too short (24 characters or more)");
  if (env.widgetToken && env.widgetToken.length < 24) bad.push("LINES_WIDGET_TOKEN is too short (24 characters or more)");
  if (bad.length) throw new Error(`Configuration problem:\n- ${bad.join("\n- ")}`);
}
