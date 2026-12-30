/** `lines-box` as people get it: downloaded from their Lines, and run by Node on a machine with an empty home. */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLines } from "../src/server/lines";
import type { Person } from "../src/server/person";
import type { Store } from "../src/server/store";
import { BOX_FILE, BOX_VERSION, boxCommand } from "../src/shared/box";
import { browser, dir, ENV, fresh, open, running, until } from "./browser";
import { house } from "./machine";

fresh();
let program: string;
beforeAll(async () => {
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "../src/dispatcher/box.ts")], target: "node" });
  program = await (built.outputs[0] as Blob).text();
});
const ends: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
});

/** Lines on a port of its own, with Anna and Marco, and machines that can download from it. */
async function ready() {
  const l = open();
  await l.signIn();
  await l.connect("acme");
  await l.read();
  writeFileSync(join(dir, "lines-box.js"), program);
  const marco = browser(l.lines);
  await marco.github("marco");
  const { url, server } = listen(l.lines);
  const store = l.lines.store as Store;
  const person = store.everybody().find((p) => p.login === "marco") as Person;
  const code = async () => ((await marco.call("POST", "/api/box/code")).data as { code: string }).code;
  return { ...l, marco, person, url, server, code, store };
}
/** Where a machine reaches Lines for real. */
function listen(lines: ReturnType<typeof createLines>) {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: lines.handle, idleTimeout: 60 });
  ends.push(() => server.stop(true));
  return { server, url: `http://127.0.0.1:${server.port}` };
}

/** A machine with an empty home. `from`: where its copy says that it is from. */
async function machine(lines: ReturnType<typeof createLines>, from: string, before?: string) {
  const it = house(before);
  const { home } = it;
  const got = mkdtempSync(join(tmpdir(), "lines-got-"));
  ends.push(() => {
    it.end();
    rmSync(got, { recursive: true });
  });
  const res = await lines.handle(new Request(`http://x${BOX_FILE}`));
  expect(res.status).toBe(200);
  writeFileSync(join(got, "box.tgz"), new Uint8Array(await res.arrayBuffer()));
  expect(Bun.spawnSync(["tar", "xzf", "box.tgz"], { cwd: got }).exitCode).toBe(0);
  const about = JSON.parse(readFileSync(join(got, "package/package.json"), "utf8")) as { lines: string; version: string };
  // The tests can't answer at https://lines.example.org.
  writeFileSync(join(got, "package/package.json"), JSON.stringify({ ...about, lines: from }));
  const downloaded = join(got, "package/lines-box.js");
  const installed = join(home, ".local/bin/lines-box");
  const file = join(home, ".lines-box/link.json");
  // Nobody else has this port, on this machine or in another test.
  const free = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = String(free.port);
  await free.stop(true);
  const env = { LINES_MCP_PORT: port };
  const start = Object.assign((...args: string[]) => begin(downloaded, home, args, env), {
    with:
      (more: Record<string, string>) =>
      (...args: string[]) =>
        begin(downloaded, home, args, { ...env, ...more }),
  });
  return { ...it, start, command: (...args: string[]) => begin(installed, home, args, env), installed, file, about, port };
}
/** Makes a program think that it's on this system, whichever one the tests run on. */
const on = (system: "linux" | "mac") => ({ NODE_OPTIONS: `--import=${join(import.meta.dir, `stand-ins/${system}.mjs`)}` });
function begin(program: string, home: string, args: string[], env: Record<string, string> = {}) {
  const bin = join(home, "bin");
  const p = Bun.spawn([join(bin, "node"), program, ...args], {
    env: { PATH: `${bin}:${join(home, ".local/bin")}`, HOME: home, ...on("linux"), ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  ends.push(async () => {
    p.kill();
    await p.exited;
  });
  let text = "";
  const read = async (s: ReadableStream<Uint8Array>) => {
    for await (const c of s.pipeThrough(new TextDecoderStream() as never) as unknown as AsyncIterable<string>) text += c;
  };
  const all = Promise.all([read(p.stdout), read(p.stderr)]);
  return {
    /** Waits until it has said this. */
    says: async (what: string) => {
      const late = Date.now() + 15_000;
      while (!text.includes(what) && p.exitCode === null && Date.now() < late) await new Promise((r) => setTimeout(r, 10));
      expect(text).toContain(what);
    },
    /** What it said until it ended, and how it did. */
    end: async () => {
      await all;
      return { code: await p.exited, text };
    },
    stop: async () => {
      p.kill();
      await all;
    },
  };
}

describe("the download", () => {
  test("is there for a machine that has no way in yet, and says where it's from", async () => {
    const l = await ready();
    const res = await l.lines.handle(new Request(`http://x${BOX_FILE}`));
    expect([res.status, res.headers.get("content-type"), res.headers.get("cache-control")]).toEqual([200, "application/gzip", "no-cache"]);
    const { about } = await machine(l.lines, l.url);
    expect(about).toMatchObject({
      name: "lines-box",
      version: `${BOX_VERSION}.0.0`,
      bin: "lines-box.js",
      lines: "https://lines.example.org",
    });
    // Only this version, and nothing in its place: npx would keep it under the wrong number.
    expect((await browser(l.lines).call("GET", "/box-1.tgz")).status).toBe(404);
  });

  test("is run by the command that the page shows", async () => {
    const l = await ready();
    const home = mkdtempSync(join(tmpdir(), "lines-npx-"));
    ends.push(() => rmSync(home, { recursive: true, force: true }));
    const command = boxCommand(l.url, BOX_VERSION, "--version");
    // Without the option, npm 12 refuses. The npm that runs here may be older.
    expect(command).toBe(`npx --allow-remote=root ${l.url}${BOX_FILE} --version`);
    const p = Bun.spawn(["sh", "-c", command], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        npm_config_cache: join(home, "npm"),
        npm_config_update_notifier: "false",
        npm_config_yes: "true",
      },
      stdin: "ignore",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    expect([await p.exited, out.trim().split("\n").at(-1), err.includes("npm error")]).toEqual([0, String(BOX_VERSION), false]);
  }, 30_000);

  test("says https when what is in front of Lines does, and nobody has said an address", async () => {
    writeFileSync(join(dir, "lines-box.js"), program);
    const lines = createLines({ ...ENV, db: join(dir, "lines.sqlite"), org: "Acme", me: "anna", githubToken: "a-token" }, dir);
    running.push(lines);
    const from = async (headers: Record<string, string>) => {
      const res = await lines.handle(new Request(`http://lines.test${BOX_FILE}`, { headers }));
      const files = await new Bun.Archive(await res.blob()).files();
      return (JSON.parse((await files.get("package/package.json")?.text()) ?? "{}") as { lines: string }).lines;
    };
    expect(await from({ "x-forwarded-proto": "https" })).toBe("https://lines.test");
    expect(await from({})).toBe("http://lines.test");
  });

  test("says when it wasn't built", async () => {
    const { signIn, connect, read, call } = open();
    await signIn();
    await connect("acme");
    await read();
    expect((await call("GET", BOX_FILE)).status).toBe(503);
  });
});

describe("a machine", () => {
  test("is linked with one command, works in the background, and starts again without a code", async () => {
    const l = await ready();
    const m = await machine(l.lines, l.url);
    m.clone("code/web", "git@github.com:Acme/web.git");
    // Whatever the folder is called.
    m.clone("code/acme/api", "https://github.com/acme/backend");
    m.clone("code/fork", "https://github.com/marco/web");
    m.clone("code/docs", "https://github.com/marco/docs");
    m.clone("code/site", "https://github.com/acme/site", false);
    const code = await l.code();
    expect(await m.start("link", code.toLowerCase(), "--name", "marco-mbp").end()).toEqual({
      code: 0,
      text: `✓ T3 Code is running
✓ gh is signed in as marco, the same account as in Lines
✓ 2 repos are ready: backend, web
! T3 Code doesn't know ${join(m.home, "code/site")} yet. Add each one you want with: t3 project add <folder>
✓ Claude Code and Codex can use Lines
Done. Lines calls this machine "marco-mbp".
`,
    });
    expect(l.person.dispatcher).toBe(BOX_VERSION);
    expect(await l.marco.world()).toMatchObject({ box: "marco-mbp", dispatcher: { none: false, update: null, at: expect.any(String) } });
    // The page knows them too, and nobody else's does.
    const repos = async (who: { world: typeof l.marco.world }) => (await who.world()).dispatcher.repos;
    await until(() => !!l.person.world().dispatcher.repos);
    expect([await repos(l.marco), await repos(l)]).toEqual([["backend", "web"], null]);
    // The token is only for this user.
    expect(statSync(m.file).mode & 0o777).toBe(0o600);
    expect(statSync(join(m.home, ".lines-box")).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(m.home, ".lines-box/app/lines-box.js"), "utf8")).toBe(program);
    expect(lstatSync(m.installed).isSymbolicLink()).toBe(true);

    // As the command, and with the same line again: neither needs a new code, or gets another token.
    const { token } = JSON.parse(readFileSync(m.file, "utf8")) as { token: string };
    const polls = watch(l.person);
    for (const again of [() => m.command("start"), () => m.start("link", code), () => m.command("link", code)]) {
      const before = polls();
      expect((await again().end()).text).toContain('Done. Lines calls this machine "marco-mbp".');
      expect(polls()).toBeGreaterThan(before);
    }
    expect(JSON.parse(readFileSync(m.file, "utf8"))).toMatchObject({ token, login: "marco", org: "Acme", url: l.url });
    // They were told once.
    expect(m.calls().filter((c) => c.includes("mcp add"))).toHaveLength(2);

    expect(await m.command("status").end()).toMatchObject({
      code: 0,
      text: expect.stringContaining(`✓ lines-box ${BOX_VERSION} works in the background. Lines calls this machine "marco-mbp"`),
    });
    expect(await m.command("stop").end()).toMatchObject({ code: 0, text: expect.stringContaining("doesn't work any more") });
    expect(existsSync(join(m.home, ".config/systemd/user/lines-box.service"))).toBe(false);
    expect(await m.command("status").end()).toMatchObject({ code: 1, text: expect.stringContaining("isn't working. Start it with") });
  }, 30_000);

  test("does the same with what macOS has for it", async () => {
    const l = await ready();
    const m = await machine(l.lines, l.url);
    m.app();
    m.clone("code/api", "git@github.com:acme/api.git");
    const mac = m.start.with({ ...on("mac"), SSH_AUTH_SOCK: "/terminal/agent" });
    const linked = await mac("link", await l.code(), "--name", "mac").end();
    expect(linked).toMatchObject({ code: 0, text: expect.stringContaining('Done. Lines calls this machine "mac".') });
    expect(m.calls().filter((c) => c.startsWith("systemctl"))).toEqual([]);
    // Git is tried with the agent that the background will have.
    expect(m.calls().filter((c) => c.startsWith("git fetches"))).toEqual(["git fetches with /launchd/agent"]);
    const plist = readFileSync(join(m.home, "Library/LaunchAgents/lines-box.plist"), "utf8");
    expect(plist).toContain(`${join(m.home, ".t3/bin")}</string>`);
    // It has another address after a reboot.
    expect(plist).not.toContain("SSH_AUTH_SOCK");
    expect((await mac("stop").end()).code).toBe(0);
    expect(existsSync(join(m.home, "Library/LaunchAgents/lines-box.plist"))).toBe(false);
  }, 30_000);

  test("keeps the code until it has what it needs, and goes on from there", async () => {
    const l = await ready();
    const m = await machine(l.lines, l.url);
    m.breaks("t3", "No running T3 Code server uses /x/.t3. Start T3 Code, then retry.");
    m.breaks("gh", "To get started with GitHub CLI, please run:  gh auth login");
    const code = await l.code();
    expect(await m.start("link", code).end()).toEqual({
      code: 1,
      text: `✗ T3 Code isn't running. Start it, or run: t3 up
✗ gh isn't signed in. Run: gh auth login
Then run the same command again. Its code is good for ten minutes, and it hasn't been used yet.
`,
    });
    expect(l.person.linked).toBe(null);
    m.breaks("t3", null);
    m.breaks("gh", null);
    // Somebody else's account: only Lines knows that, and by then the code is used.
    writeFileSync(join(m.bin, "gh"), "#!/bin/sh\necho anna\n");
    const { code: failed, text } = await m.start("link", code).end();
    expect([failed, text]).toEqual([1, expect.stringContaining("✗ gh is signed in as anna, but in Lines you are marco.")]);
    expect(text).toEndWith("Then run the same command again.\n");
    expect([!!l.person.linked?.since, l.person.linked?.at]).toEqual([true, null]);
    writeFileSync(join(m.bin, "gh"), "#!/bin/sh\necho Marco\n");
    expect((await m.start("link", code).end()).text).toContain("Done.");
  }, 30_000);

  test("works without what only some agents need, and says what that is", async () => {
    const l = await ready();
    const m = await machine(l.lines, l.url);
    m.clone("src/web", "https://github.com/acme/web", false);
    m.without("codex");
    m.knows("claude", "lines:\n  URL: https://lines.example.org/mcp\n");
    // Not in the background, so it doesn't count.
    const { code, text } = await m.start
      .with({ GH_TOKEN: "secret" })("link", await l.code())
      .end();
    expect(code).toBe(0);
    expect(text).toContain("! GH_TOKEN is only set in this terminal");
    expect(text).toContain(`! T3 Code doesn't know ${join(m.home, "src/web")} yet. Add each one you want with: t3 project add <folder>`);
    expect(text).toContain("! Claude Code has another MCP server with the name lines (https://lines.example.org/mcp)");
    expect(text).not.toContain("Codex");
    expect(readFileSync(join(m.home, ".config/systemd/user/lines-box.service"), "utf8")).not.toContain("secret");
    // The terminal's token would be in the way of signing in.
    m.breaks("gh", "To get started with GitHub CLI, please run:  gh auth login");
    const { text: signedOut } = await begin(m.installed, m.home, ["status"], { GITHUB_TOKEN: "secret" }).end();
    expect(signedOut).toContain("✗ gh isn't signed in. Run: env -u GH_TOKEN -u GITHUB_TOKEN gh auth login");
    m.breaks("gh", null);
    m.without("claude", "loginctl");
    rmSync(join(m.home, "src"), { recursive: true });
    const status = (await m.command("status").end()).text;
    expect(status).toContain("! No repo of Acme is here.");
    expect(status).toContain(
      `! Neither Claude Code nor Codex is here. Any other agent finds Lines at the MCP server http://127.0.0.1:${m.port}/mcp`,
    );
  }, 30_000);

  test("says when git can only fetch in a terminal", async () => {
    const l = await ready();
    const m = await machine(l.lines, l.url);
    m.clone("code/api", "git@github.com:acme/api.git");
    m.breaks("git", "git@github.com: Permission denied (publickey).");
    const { code, text } = await m.start("link", await l.code()).end();
    expect(code).toBe(0);
    expect(text).toContain("✓ 1 repo is ready: api\n! git can't fetch api in the background: git@github.com: Permission denied");
    expect(text).toContain(`git -C ${join(m.home, "code/api")} remote set-url origin https://github.com/Acme/api`);
  }, 30_000);

  test("works in the terminal where nothing looks after it", async () => {
    const l = await ready();
    const m = await machine(l.lines, l.url);
    m.breaks("systemctl", "Failed to connect to bus: No medium found");
    const p = m.start("link", await l.code());
    await p.says("It works as long as this runs.");
    await p.says(`MCP: http://127.0.0.1:${m.port}/mcp`);
    await until(() => l.person.dispatcher === BOX_VERSION);
    // `fetch` is GitHub's in here.
    const list = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const curl = Bun.spawn([
      "curl",
      "-s",
      "-H",
      "accept: application/json, text/event-stream",
      "-d",
      list,
      `http://127.0.0.1:${m.port}/mcp`,
    ]);
    expect(await new Response(curl.stdout).text()).toContain("lines_report");
    // Two of them would get the same jobs.
    expect(await m.command("run").end()).toMatchObject({ code: 1, text: expect.stringContaining("works here already") });
    expect((await m.command("status").end()).text).toContain("works in a terminal");
    expect(await m.command("stop").end()).toMatchObject({ code: 1, text: expect.stringContaining("Stop it there with Ctrl+C") });
    await p.stop();
    // What it left behind is in nobody's way.
    const next = m.command("run");
    await next.says("MCP: ");
    await next.stop();
  }, 30_000);

  test("does its jobs while something else has the port for its agents", async () => {
    const l = await ready();
    const m = await machine(l.lines, l.url);
    const theirs = Bun.serve({ port: Number(m.port), hostname: "127.0.0.1", fetch: () => new Response() });
    ends.push(() => theirs.stop(true));
    const { code, text } = await m.start("link", await l.code()).end();
    expect([code, text]).toEqual([
      0,
      expect.stringMatching(/! Agents here can't reach Lines: .*EADDRINUSE.*LINES_MCP_PORT=\d+ lines-box start\nDone\./),
    ]);
  }, 30_000);

  test("keeps the port that its agents know, until somebody asks for another", async () => {
    const l = await ready();
    const m = await machine(l.lines, l.url);
    expect((await m.start("link", await l.code()).end()).code).toBe(0);
    // Another terminal, which knows nothing about it.
    const { code, text } = await begin(m.installed, m.home, ["status"]).end();
    expect([code, text]).toEqual([0, expect.stringContaining("Claude Code and Codex can use Lines")]);
    await begin(m.installed, m.home, ["start"]).end();
    expect(m.journal().split(`MCP: http://127.0.0.1:${m.port}/mcp`)).toHaveLength(3);
    const other = (await begin(m.installed, m.home, ["status"], { LINES_MCP_PORT: "4999" }).end()).text;
    expect(other).toContain(`! Codex looks for Lines at http://127.0.0.1:${m.port}/mcp, but it's at http://127.0.0.1:4999/mcp now.`);
  }, 30_000);

  test("stops when it was disconnected, and says what to do", async () => {
    const l = await ready();
    const m = await machine(l.lines, l.url);
    const code = await l.code();
    expect((await m.start("link", code).end()).code).toBe(0);
    const { machine: x } = await l.marco.account();
    expect((await l.marco.call("POST", "/api/box/disconnect", { since: x?.since })).status).toBe(200);
    await until(() => m.journal().includes("Lines doesn't know this machine any more"));
    for (const what of ["status", "start", "run"])
      expect(await m.command(what).end()).toMatchObject({ code: 1, text: expect.stringContaining("Connect it again") });
    // The system may start it once more, at the next reboot. It has nothing to do then, and that is no failure.
    expect(await m.command("service").end()).toMatchObject({ code: 0, text: expect.stringContaining("Connect it again") });
    // The old code is good for nothing any more, and a new one is.
    expect((await m.start("link", code).end()).text).toContain("This code is wrong or too old");
    expect((await m.start("link", await l.code()).end()).text).toContain("Done.");
  }, 30_000);

  test("says at once that it was disconnected while it was stopped", async () => {
    const l = await ready();
    const m = await machine(l.lines, l.url);
    await m.start("link", await l.code()).end();
    await m.command("stop").end();
    const { machine: x } = await l.marco.account();
    await l.marco.call("POST", "/api/box/disconnect", { since: x?.since });
    const from = Date.now();
    expect(await m.command("start").end()).toMatchObject({ code: 1, text: expect.stringContaining("Connect it again") });
    expect(Date.now() - from).toBeLessThan(10_000);
  }, 30_000);

  test("works for no other organization than the one it was linked for", async () => {
    const l = await ready();
    const m = await machine(l.lines, l.url);
    expect((await m.start("link", await l.code()).end()).code).toBe(0);
    await m.command("stop").end();
    writeFileSync(m.file, JSON.stringify({ ...JSON.parse(readFileSync(m.file, "utf8")), org: "Umbrella" }));
    const run = (await l.marco.call("POST", "/api/runs", { kind: "custom", on: null, brief: "Go" })).data as { id: string };
    const p = m.command("run");
    await p.says("Lines is about Acme now, but this machine was linked for Umbrella. Get a new code on your page in Lines");
    await p.stop();
    expect(l.person.getRun(run.id).state).toBe("queued");
    expect(m.calls().filter((c) => c.includes("thread start"))).toEqual([]);
  }, 30_000);

  test("asks again when it's refused and Lines doesn't say that it's over", async () => {
    const l = await ready();
    // What Lines says when its database isn't there yet.
    const lost = createLines({ ...ENV, db: join(dir, "empty.sqlite") }, dir);
    running.push(lost);
    const poll = new Request("http://x/api/dispatch/poll?v=6", { headers: { authorization: "Bearer nobodys" } });
    const [early, late] = [await lost.handle(poll.clone()), await l.lines.handle(poll)];
    expect([early.status, await early.json()]).toEqual([401, { error: "Unknown token" }]);
    expect([late.status, await late.json()]).toEqual([401, { error: "Unknown token", revoked: true }]);
    // What a proxy says, and then Lines.
    let asked = 0;
    const fetch = (req: Request) => (asked++ ? l.lines.handle(req) : new Response("Who are you?", { status: 401 }));
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
    ends.push(() => server.stop(true));
    const url = `http://127.0.0.1:${server.port}`;
    const { start, file, home } = await machine(l.lines, url);
    mkdirSync(join(home, ".lines-box"));
    writeFileSync(file, JSON.stringify({ url, token: "nobodys", login: "marco", org: "Acme", code: "X" }));
    const { code, text } = await start("run").end();
    expect([code, asked, text.match(/Lines answered 401 \(next try in \ds\)/g)?.length]).toEqual([1, 2, 1]);
    expect(text).toContain("Lines doesn't know this machine any more");
  });

  test("says when Lines can't be asked for work, and goes on trying", async () => {
    const l = await ready();
    let up = true;
    const fetch = (req: Request) => (up || req.url.includes("/link") ? l.lines.handle(req) : new Response("", { status: 502 }));
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
    ends.push(() => server.stop(true));
    const m = await machine(l.lines, `http://127.0.0.1:${server.port}`);
    up = false;
    const { code, text } = await m.start("link", await l.code()).end();
    expect([code, text]).toEqual([1, expect.stringContaining("goes on trying, but Lines answered 502")]);
    expect(await m.command("status").end()).toMatchObject({ code: 1, text: expect.stringContaining("Lines answered 502") });
    up = true;
    await until(() => l.person.dispatcher === BOX_VERSION && !!l.person.linked?.at, 20_000);
  }, 30_000);

  test("works for a Lines that doesn't want to know its repos yet", async () => {
    const l = await ready();
    let asked = 0;
    const fetch = (req: Request) => {
      if (!req.url.endsWith("/api/dispatch/repos")) return l.lines.handle(req);
      asked++;
      return Response.json({ error: "Not found" }, { status: 404 });
    };
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
    ends.push(() => server.stop(true));
    const m = await machine(l.lines, `http://127.0.0.1:${server.port}`);
    expect((await m.start("link", await l.code()).end()).code).toBe(0);
    await until(() => asked > 0, 10_000);
    expect((await l.marco.call("POST", "/api/runs", { kind: "custom", on: null, brief: "Go" })).status).toBe(201);
    await until(() => m.calls().some((c) => c.includes("thread start")), 10_000);
    expect(l.person.world().dispatcher.repos).toBeNull();
  }, 30_000);

  test("doesn't take the place of another one without being told to", async () => {
    const l = await ready();
    const [old, other] = [await machine(l.lines, l.url), await machine(l.lines, l.url)];
    await old.start("link", await l.code(), "--name", "old").end();
    const code = await l.code();
    const asked = await other.start("link", code).end();
    expect(asked).toEqual({ code: 1, text: "old is connected already. Connect this machine instead? Say so with --replace.\n" });
    expect(l.person.box).toBe("old");
    expect((await other.start("link", code, "--name", "new", "--replace").end()).text).toContain('Done. Lines calls this machine "new".');
    await until(() => old.journal().includes("another one has its place"));
    expect(l.person.box).toBe("new");
  }, 30_000);

  test("says what is wrong, and changes nothing", async () => {
    const l = await ready();
    const { start, file, installed, home } = await machine(l.lines, l.url);
    const said = async (p: ReturnType<typeof start>) => {
      const { code, text } = await p.end();
      expect(code).toBe(1);
      expect(text).not.toContain("    at ");
      return text;
    };
    expect(await said(start("link", "AAAA-AAAA"))).toContain("This code is wrong or too old");
    expect(existsSync(installed)).toBe(false);
    for (const what of ["run", "start", "status", "update"]) expect(await said(start(what))).toContain("This machine isn't connected");
    expect(await said(start("lnk", "x"))).toContain("lines-box link <code>");
    expect(await said(start("lnk"))).toContain("lines-box link <code>");
    expect(await said(start("--nme"))).toContain("--nme");
    expect(await said(start.with({ LINES_MCP_PORT: "http" })("link", "AAAA-AAAA"))).toContain("LINES_MCP_PORT is http");
    expect(await start().end()).toMatchObject({ code: 0, text: expect.stringContaining("lines-box link <code>") });
    for (const text of ["{", "{}", "[]", "5", JSON.stringify({ url: l.url })]) {
      writeFileSync(file, text);
      expect([text, await said(start("run"))]).toEqual([text, expect.stringContaining("is broken")]);
    }
    rmSync(file);
    // Somebody else's command stays.
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(installed, "theirs");
    expect((await start("link", await l.code()).end()).text).toContain("is something else, so it stays");
    expect(readFileSync(installed, "utf8")).toBe("theirs");
    // Nor does it need a command.
    const strict = await machine(l.lines, l.url);
    writeFileSync(join(strict.home, ".local"), "not a folder");
    const { text } = await strict.start("link", await l.code(), "--replace").end();
    expect(text).toContain("There is no command lines-box");
    expect(text).toContain("Done.");
    await l.server.stop(true);
    expect(await said((await machine(l.lines, l.url)).start("link", "AAAA-AAAA"))).toContain("can't be reached");
  }, 60_000);

  test("is told about a newer version, and takes it with one command", async () => {
    const l = await ready();
    const m = await machine(l.lines, l.url);
    const { start, command, home, file } = m;
    const code = await l.code();
    await start("link", code).end();
    expect((await command("stop").end()).code).toBe(0);
    const { token } = JSON.parse(readFileSync(file, "utf8")) as { token: string };
    const poll = (v: number) =>
      l.lines.handle(
        new Request(`${l.url}/api/dispatch/poll?v=${v}`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(50),
        }),
      );
    await poll(BOX_VERSION - 1);
    expect((await l.marco.world()).dispatcher).toMatchObject({ update: BOX_VERSION, old: false, behind: false });

    const there = join(home, ".lines-box/app/lines-box.js");
    writeFileSync(there, `${program}\n// The one before.`);
    expect((await command("update").end()).text).toContain(`This is version ${BOX_VERSION}`);
    // It works right after.
    expect(await start("update").end()).toMatchObject({ code: 0, text: expect.stringContaining("Done.") });
    expect((await l.marco.world()).dispatcher.update).toBe(null);
    expect(readFileSync(there, "utf8")).toBe(program);
    // The first one doesn't answer anybody, so nobody knows whether it still works.
    writeFileSync(join(home, ".lines-box/app/package.json"), JSON.stringify({ version: "6.0.0", type: "module" }));
    expect((await start("update").end()).text).toContain("! lines-box 6 may still work in a terminal. Stop it there with Ctrl+C");
    // A command from before the update doesn't undo it.
    writeFileSync(join(home, ".lines-box/app/package.json"), JSON.stringify({ version: `${BOX_VERSION + 1}.0.0`, type: "module" }));
    writeFileSync(there, `${program}\n// The next one.`);
    const { text } = await start("link", code).end();
    expect(text).toContain(`lines-box ${BOX_VERSION + 1} is here already`);
    expect(text).toContain("Done.");
    expect((await start("update").end()).code).toBe(1);
    expect(readFileSync(there, "utf8")).toEndWith("// The next one.");
    // One from another Lines isn't for this machine.
    const { start: theirs } = await machine(l.lines, "https://other.example.org", home);
    expect((await theirs("update").end()).text).toContain("https://other.example.org");
    expect((await theirs("link", "AAAA-AAAA").end()).text).toContain(`This machine works for ${l.url}`);
  }, 60_000);
});

/** How often this person's machine has asked for work. */
function watch(person: Person) {
  const heard = person.heard.bind(person);
  let n = 0;
  person.heard = (...a) => (n++, heard(...a));
  return () => n;
}
