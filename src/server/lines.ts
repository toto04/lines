/** Puts the parts together: only the setup at first, and everything else as soon as Lines knows what it's about. */
import { createApp } from "./app";
import { createAuth, frontOf } from "./auth";
import { Codes } from "./codes";
import { Door } from "./door";
import type { Env } from "./env";
import { type Access, GitHubError, sourceOf, withToken } from "./github";
import { GitHubApp } from "./github-app";
import { guarded } from "./http";
import { checkMembers, MEMBERS_EVERY } from "./members";
import { createSetup, setupOnly } from "./setup";
import { statusOf } from "./status";
import { isBlank, type Kv, openKv, Store } from "./store";
import { Syncer } from "./sync";

export function createLines(env: Env, dist: string) {
  /** Until Lines is set up, its small facts are all there is. Afterwards they belong to the store. */
  let facts: Kv;
  const kv: Kv = { get: (k) => facts.get(k), set: (k, v) => facts.set(k, v) };
  const codes = env.auth === "off" ? null : new Codes(kv);
  const github = new GitHubApp(kv);
  let store: Store | null = null;
  const front = frontOf(env);
  const address = () => env.url || kv.get("url") || "";
  const door = new Door(address, () => store?.sessions ?? null);
  const auth = createAuth({ front, door, codes, store: () => store });
  let handle: (req: Request) => Promise<Response>;
  let close: () => void | Promise<void>;
  /** What to do once Lines can read GitHub. */
  let connected: () => void;
  const setup = createSetup({
    kv,
    github,
    front,
    auth,
    door,
    codes,
    store: () => store,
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
    });
    const syncer = new Syncer(s, source, env.pollSeconds);
    connected = () => syncer.connected();
    handle = createApp({
      store: s,
      auth,
      front,
      signOut: codes
        ? (req, user, everywhere) => {
            if (everywhere) s.sessions.endAll(user);
            return door.close(req);
          }
        : undefined,
      poke: () => syncer.now(),
      hooked: (ids) => syncer.soon(ids),
      look: (root) => syncer.look(root),
      dist,
      address,
      access: env.auth === "access",
      webhookSecret: () => [github.saved?.hook ?? "", env.webhookSecret],
      setup,
      status: () => statusOf({ store: s, source, github, token: !!env.githubToken, secret: !!env.webhookSecret }),
    });
    const stop = syncer.start();
    const look = () => {
      if (github.saved?.ready) checkMembers(s, github).catch((e) => console.error("members:", e instanceof Error ? e.message : e));
    };
    look();
    const members = setInterval(look, MEMBERS_EVERY);
    close = async () => {
      clearInterval(members);
      await stop();
      s.db.close();
    };
  }

  // With a token in the settings, the rest has to be there too, and the store says what is missing.
  if (!env.githubToken && isBlank(env.db, { org: env.org, me: env.me })) {
    const file = openKv(env.db);
    facts = file.kv;
    close = file.close;
    handle = setupOnly(setup, github, front, dist);
    connected = () => {
      run();
      file.close();
      console.log(`Lines is set up for ${store?.org.name}.`);
    };
  } else run();

  return {
    handle: async (req: Request) => guarded(await handle(req), address().startsWith("https:")),
    close: async () => close(),
    codes,
    /** null: it isn't set up yet. */
    get store() {
      return store;
    },
  };
}
