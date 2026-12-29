import { resolve } from "node:path";
import { checkEnv, env } from "./env";
import { createLines } from "./lines";

checkEnv();
// The database has the keys of the GitHub App in it, so the files that this process creates are nobody else's business.
process.umask(0o077);
const lines = createLines(env, resolve(import.meta.dir, "../../dist"));
const { hostname, port } = Bun.serve({
  port: env.port,
  hostname: env.host,
  // Events and the dispatcher's poll stay open for longer than any idle limit.
  idleTimeout: 0,
  fetch: lines.handle,
});
if (lines.store) {
  console.log(`Lines for ${lines.store.org.name} on http://${hostname}:${port} (${lines.store.size} issues and PRs stored)`);
  if (lines.codes) console.log("To sign in another browser, run `bun run code` in the container.");
} else {
  console.log(`Lines on http://${hostname}:${port} isn't set up yet. Open it in a browser.`);
  if (lines.codes) console.log(`The page asks for this code: ${lines.codes.make()}`);
}

// The server is the container's first process, which ignores these signals unless it asks for them. Docker would wait 30
// seconds and then kill it.
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, async () => {
    // A read of GitHub that hangs must not hold it up. SQLite can take a sudden end.
    await Promise.race([lines.close(), Bun.sleep(3000)]);
    process.exit(0);
  });
