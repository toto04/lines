import { resolve } from "node:path";
import { createApp } from "./app";
import { auth } from "./auth";
import { checkEnv, env } from "./env";
import { Store } from "./store";
import { Syncer } from "./sync";

checkEnv();
const store = new Store(env.db, env.me);
const syncer = new Syncer(store);
const app = createApp({
  store,
  auth: auth(),
  poke: () => void syncer.now(),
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
console.log(`Lines on http://${server.hostname}:${server.port} (${store.size} issues and PRs stored)`);
syncer.start();
