import { resolve } from "node:path";
import { createApp } from "./app";
import { auth } from "./auth";
import { checkEnv, env } from "./env";
import { sourceOf } from "./github";
import { Store } from "./store";
import { Syncer } from "./sync";

checkEnv();
const store = new Store(env.db, { org: env.org, me: env.me });
const syncer = new Syncer(
  store,
  sourceOf({ org: store.org.name, token: env.githubToken, skipRepos: env.skipRepos, privateRepos: env.privateRepos }),
  env.pollSeconds,
);
const app = createApp({
  store,
  auth: auth(),
  poke: () => syncer.now(),
  look: (root) => syncer.look(root),
  dist: resolve(import.meta.dir, "../../dist"),
  webhookSecret: env.webhookSecret,
});

const server = Bun.serve({
  port: env.port,
  hostname: env.host,
  // Events and the dispatcher's poll stay open for longer than any idle limit.
  idleTimeout: 0,
  fetch: app,
});
console.log(`Lines for ${store.org.name} on http://${server.hostname}:${server.port} (${store.size} issues and PRs stored)`);
syncer.start();

// The server is the container's first process, which ignores these signals unless it asks for them. Docker would wait 30
// seconds and then kill it.
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => {
    store.db.close();
    process.exit(0);
  });
