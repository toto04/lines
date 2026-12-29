/** What the page "Status" says: how Lines gets into GitHub, what it reads, and what is in the way. */
import type { StatusInfo } from "../shared/types";
import { type Source, wanted } from "./github";
import { type Delivery, type GitHubApp, HOOK, PERMISSIONS, reachable, rest } from "./github-app";
import type { Store } from "./store";

/** What the last webhooks say about the way from GitHub to Lines. */
export function hookProblem(last: Delivery | undefined): string | null {
  if (!last || (last.code >= 200 && last.code < 300)) return null;
  if ([302, 303, 307, 401, 403].includes(last.code))
    return last.code === 401
      ? `Lines refused GitHub’s last webhook, because its signature didn’t fit (HTTP 401).`
      : `Something in front of Lines stops GitHub’s webhooks (HTTP ${last.code}). Let ${HOOK} through without a sign-in. Lines checks GitHub’s signature on it.`;
  return `GitHub’s last webhook didn’t arrive (${last.code ? `HTTP ${last.code}` : "no answer"}).`;
}

interface Listed {
  name: string;
  private: boolean;
}
async function everyRepo(org: string, token: string): Promise<Listed[]> {
  const out: Listed[] = [];
  for (let page = 1; ; page++) {
    const r = await rest(`/orgs/${org}/repos?per_page=100&page=${page}`, token);
    if (r.status !== 200) throw new Error(`GitHub didn’t list the repos (HTTP ${r.status}).`);
    const some = r.data as Listed[];
    out.push(...some);
    if (some.length < 100) return out;
  }
}

export async function statusOf(o: {
  store: Store;
  source: Source;
  github: GitHubApp;
  /** GITHUB_TOKEN and LINES_WEBHOOK_SECRET are set. */
  token: boolean;
  secret: boolean;
}): Promise<StatusInfo> {
  const { store, source, github } = o;
  const saved = github.saved;
  const by = saved?.ready ? "app" : o.token ? "token" : "nothing";
  const problems: string[] = [];
  /** One thing that GitHub doesn't answer must not hide the others. */
  const ask = async <T>(work: () => Promise<T>, or: T): Promise<T> => {
    try {
      return await work();
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      if (!problems.includes(text)) problems.push(text);
      return or;
    }
  };
  const [installed, gone, deliveries] = await Promise.all([
    // undefined: GitHub didn't say.
    saved ? ask<Awaited<ReturnType<GitHubApp["installation"]>> | undefined>(() => github.installation(), undefined) : null,
    saved ? ask(() => github.gone(), false) : false,
    saved?.hook ? ask(() => github.deliveries(), []) : [],
  ]);
  const token = by === "nothing" ? null : await ask(() => source.access.token(), null);
  const [quota, repos, given] = await Promise.all([
    token
      ? ask(async () => {
          const { data } = await rest("/rate_limit", token);
          const g = (data as { resources?: { graphql?: { remaining: number; limit: number; reset: number } } } | null)?.resources?.graphql;
          return g ? { left: g.remaining, limit: g.limit, resets: new Date(g.reset * 1000).toISOString() } : null;
        }, null)
      : null,
    token ? ask(() => everyRepo(source.org, token), []) : [],
    token ? ask(() => source.access.given(), null) : null,
  ]);
  if (installed)
    for (const p of Object.keys(PERMISSIONS))
      if (!installed.permissions[p]) problems.push(`The App may not read “${p.replaceAll("_", " ")}”. An owner can allow it on GitHub.`);

  const now = { ...source, given: given && new Map(given.map((r) => [r.name, r.isPrivate])) };
  const why = (r: Listed) =>
    source.skipRepos.includes(r.name)
      ? "LINES_SKIP_REPOS leaves it out"
      : r.private && !source.privateRepos
        ? "it’s private"
        : "the App wasn’t given it";
  const sorted = repos.map((r) => ({ ...r, ok: wanted(now, { name: r.name, isPrivate: r.private }) }));
  sorted.sort((a, b) => a.name.localeCompare(b.name));

  const url = store.get("url");
  return {
    by,
    app: saved && {
      name: saved.name,
      settings: github.settingsUrl,
      repos: installed?.url ?? null,
      install: installed === null && !gone ? github.installUrl() : null,
      gone,
    },
    leftover: by === "app" && o.token,
    read: { at: store.sync.at, error: store.sync.error, full: store.get("fullAt") },
    hooks: {
      on: !!saved?.hook || o.secret,
      at: store.get("hookAt"),
      problem:
        hookProblem(deliveries[0]) ??
        (saved && !saved.hook && url && !reachable(url)
          ? `GitHub can’t reach ${url} from the internet, so changes show up within a minute instead of at once.`
          : null),
    },
    quota,
    repos: {
      read: sorted.filter((r) => r.ok).map((r) => r.name),
      left: sorted.filter((r) => !r.ok).map((r) => ({ name: r.name, why: why(r) })),
    },
    problems,
  };
}
