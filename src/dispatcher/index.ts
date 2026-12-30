/**
 * The dispatcher with everything from the environment, for a machine that has the token in the settings of Lines. People get
 * `lines-box` instead (`box.ts`).
 *
 * Runs on plain Node as well as Bun: no dependencies, only syntax Node can strip, and imports with their extension.
 */
import { run } from "./run.ts";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};
await run({
  url: need("LINES_URL").replace(/\/$/, ""),
  token: need("LINES_AGENT_TOKEN"),
  name: process.env.LINES_BOX?.trim(),
  access: process.env.ACCESS_CLIENT_ID
    ? { "cf-access-client-id": process.env.ACCESS_CLIENT_ID, "cf-access-client-secret": need("ACCESS_CLIENT_SECRET") }
    : undefined,
  // Optional.
  mcp: process.env.LINES_MCP_PORT ? Number(process.env.LINES_MCP_PORT) : undefined,
});
