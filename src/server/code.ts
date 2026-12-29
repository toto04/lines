/** `bun run code`, inside the container: a new code for the setup and "Status", for when nobody can sign in. */
import { existsSync } from "node:fs";
import { Codes } from "./codes";
import { env } from "./env";
import { openKv } from "./store";

if (env.auth === "off") console.log("This Lines doesn't use codes: nobody has to sign in.");
else if (!existsSync(env.db)) console.log("Lines hasn't been started yet. Its log shows the first code.");
else {
  const { kv, close } = openKv(env.db);
  console.log(`Type this code on the page within 10 minutes: ${new Codes(kv).make(10)}`);
  close();
}
