/** The dispatcher's own program, with a made-up Lines and a made-up `gh`. */
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job } from "../src/server/app";
import { BOX_VERSION } from "../src/shared/box";

const dir = mkdtempSync(join(tmpdir(), "lines-"));
afterAll(() => rmSync(dir, { recursive: true }));

test("does each job for the organization that its poll names", async () => {
  const log = join(dir, "gh.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$@" >> "${log}"\necho me\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const assign = (id: string): Job => ({ type: "assign", id, run: id, repo: "web", number: 3, text: "me" });
  const ask: Job = { type: "ask-review", id: "o0", run: "o0", repo: "web", number: 3, text: "anna" };
  // The second one is for somebody else than who `gh` is signed in as here. The last one is a server from before it said which
  // organization it is about.
  const polls = [
    { org: "Acme", jobs: [assign("o1")], watch: [] },
    { org: "acme", login: "marco", jobs: [ask], watch: [] },
    { org: "acme", login: "Me", jobs: [assign("o2")], watch: [] },
    { org: "Umbrella", jobs: [assign("o3")], watch: [] },
    { jobs: [assign("o4")], watch: [] },
  ];
  const asked: string[] = [];
  const failed: string[] = [];
  const done = Promise.withResolvers<void>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/dispatch/attempt") return Response.json({ go: true });
      if (url.pathname === "/api/dispatch/update") failed.push(((await req.json()) as { error: string }).error);
      if (url.pathname !== "/api/dispatch/poll") return Response.json({ ok: true });
      asked.push(url.search);
      const next = polls.shift();
      if (next) return Response.json(next);
      done.resolve();
      return new Promise<Response>(() => {});
    },
  });
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/dispatcher/index.ts")], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      LINES_URL: `http://127.0.0.1:${server.port}`,
      LINES_AGENT_TOKEN: "x".repeat(24),
      LINES_BOX: "Test box",
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  await Promise.race([done.promise, p.exited]);
  p.kill();
  await p.exited;
  await server.stop(true);
  expect(asked[0]).toBe(`?v=${BOX_VERSION}&name=Test+box`);
  expect(failed).toEqual([expect.stringContaining("gh is signed in as me on this machine, but in Lines you are marco.")]);
  const posts = [...(existsSync(log) ? readFileSync(log, "utf8") : "").matchAll(/repos\/\S+/g)].map((m) => m[0]);
  expect(posts).toEqual(["Acme", "Acme", "Umbrella", "Umbrella"].map((o) => `repos/${o}/web/issues/3/assignees`));
});
