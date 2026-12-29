/** Puts the parts together: only the setup at first, and everything else as soon as Lines knows what it's about. */
import { createApp } from "./app";
import { auth as authOf } from "./auth";
import { Codes } from "./codes";
import type { Env } from "./env";
import { type Access, GitHubError, sourceOf, withToken } from "./github";
import { GitHubApp } from "./github-app";
import { createSetup, setupOnly } from "./setup";
import { statusOf } from "./status";
import { isBlank, type Kv, openKv, Store } from "./store";
import { Syncer } from "./sync";

export function createLines(env: Env, dist: string) {
  /** Until Lines is set up, its small facts are all there is. Afterwards they belong to the store. */
  let facts: Kv;
  const kv: Kv = { get: (k) => facts.get(k), set: (k, v) => facts.set(k, v) };
  const codes = env.auth === "code" ? new Codes(kv) : null;
  const auth = authOf(env, (req) => !!codes?.signedIn(req));
  const github = new GitHubApp(kv);
  let store: Store | null = null;
  let handle: (req: Request) => Promise<Response>;
  let close: () => void | Promise<void>;
  /** What to do once Lines can read GitHub. */
  let connected: () => void;
  const setup = createSetup({
    kv,
    github,
    auth,
    codes,
    settings: { org: env.org, me: env.me, url: env.url, token: env.githubToken },
    connected: () => connected(),
  });

  /** The App, as soon as it's installed. Until then the token, so that a Lines that moves over goes on in the meantime. */
  const access = (): Access => {
    if (github.saved?.ready)
      return {
        token: () => github.token(),
        renew: () => {
          github.forget();
          return true;
        },
        given: () => github.repos(),
      };
    if (env.githubToken) return withToken(env.githubToken);
    throw new GitHubError("Lines isn't connected to GitHub yet");
  };

  function run() {
    const s = new Store(env.db, { org: env.org, me: env.me });
    store = s;
    facts = s;
    const given = async () => {
      await setup.look();
      return access().given();
    };
    const source = sourceOf({
      org: s.org.name,
      // Asked each time, because the App can arrive while Lines runs.
      access: { token: async () => access().token(), renew: () => access().renew(), given },
      skipRepos: env.skipRepos,
      privateRepos: env.privateRepos,
    });
    const syncer = new Syncer(s, source, env.pollSeconds);
    connected = () => syncer.connected();
    handle = createApp({
      store: s,
      auth: async (req) => ({ role: await auth(req), user: s.first.id }),
      poke: () => syncer.now(),
      hooked: (ids) => syncer.soon(ids),
      look: (root) => syncer.look(root),
      dist,
      webhookSecret: () => [github.saved?.hook ?? "", env.webhookSecret],
      setup,
      status: () => statusOf({ store: s, source, github, token: !!env.githubToken, secret: !!env.webhookSecret }),
      open: env.auth === "code",
    });
    const stop = syncer.start();
    close = async () => {
      await stop();
      s.db.close();
    };
  }

  // With a token in the settings, the rest has to be there too, and the store says what is missing.
  if (!env.githubToken && isBlank(env.db, { org: env.org, me: env.me })) {
    const file = openKv(env.db);
    facts = file.kv;
    close = file.close;
    handle = setupOnly(setup, github, auth, dist, env.auth !== "access");
    connected = () => {
      run();
      file.close();
      console.log(`Lines is set up for ${store?.org.name}.`);
    };
  } else run();

  return {
    handle: (req: Request) => handle(req),
    close: async () => close(),
    codes,
    /** null: it isn't set up yet. */
    get store() {
      return store;
    },
  };
}
