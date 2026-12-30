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
async function machine(lines: ReturnType<typeof createLines>, from: string, home = mkdtempSync(join(tmpdir(), "lines-home-"))) {
  const got = mkdtempSync(join(tmpdir(), "lines-got-"));
  ends.push(() => {
    rmSync(home, { recursive: true, force: true });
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
  const start = Object.assign((...args: string[]) => begin(downloaded, home, args), {
    with:
      (env: Record<string, string>) =>
      (...args: string[]) =>
        begin(downloaded, home, args, env),
  });
  return { home, start, command: (...args: string[]) => begin(installed, home, args), installed, file, about };
}
function begin(program: string, home: string, args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn(["node", program, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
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
      const late = Date.now() + 4000;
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
  test("is linked with one command, works, and starts again without a code", async () => {
    const l = await ready();
    const { start, command, home, installed, file } = await machine(l.lines, l.url);
    const code = await l.code();
    const first = start("link", code.toLowerCase(), "--name", "marco-mbp");
    await first.says("It takes work from Lines as long as this runs.");
    await until(() => l.person.dispatcher === BOX_VERSION);
    expect(await l.marco.world()).toMatchObject({ box: "marco-mbp", dispatcher: { none: false, update: null, at: expect.any(String) } });
    await first.stop();
    // The token is only for this user.
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".lines-box")).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(home, ".lines-box/app/lines-box.js"), "utf8")).toBe(program);
    expect(lstatSync(installed).isSymbolicLink()).toBe(true);

    // As the command, and with the same line again: neither needs a new code, or gets another token.
    const { token } = JSON.parse(readFileSync(file, "utf8")) as { token: string };
    const polls = watch(l.person);
    for (const again of [() => command(), () => start("link", code), () => command("link", code)]) {
      const before = polls();
      const p = again();
      await until(() => polls() > before);
      await p.stop();
    }
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ token, login: "marco", org: "Acme", url: l.url });
  });

  test("gives its agents what Lines has for them, or says that it doesn't", async () => {
    const l = await ready();
    const { start } = await machine(l.lines, l.url);
    const code = await l.code();
    const without = start("link", code);
    await without.says("Agents here can't report to Lines");
    await without.stop();
    const free = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = String(free.port);
    await free.stop(true);
    const p = start.with({ LINES_MCP_PORT: port })("link", code);
    await p.says(`MCP: http://127.0.0.1:${port}/mcp`);
    // `fetch` is GitHub's in here.
    const list = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const curl = Bun.spawn(["curl", "-s", "-H", "accept: application/json, text/event-stream", "-d", list, `http://127.0.0.1:${port}/mcp`]);
    expect(await new Response(curl.stdout).text()).toContain("lines_report");
    await p.stop();
    expect((await p.end()).text).not.toContain("can't report");
  });

  test("stops when it was disconnected, and says what to do", async () => {
    const l = await ready();
    const { start, command } = await machine(l.lines, l.url);
    const first = start("link", await l.code());
    await until(() => l.person.dispatcher === BOX_VERSION && !!l.person.linked?.at);
    const { machine: m } = await l.marco.account();
    expect((await l.marco.call("POST", "/api/box/disconnect", { since: m?.since })).status).toBe(200);
    const gone = await first.end();
    expect(gone.code).toBe(1);
    expect(gone.text).toContain("Lines doesn't know this machine any more");
    expect((await command().end()).text).toContain("Connect it again");
  });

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
    const { code, text } = await start().end();
    expect([code, asked, text.match(/Lines answered 401 \(next try in \ds\)/g)?.length]).toEqual([1, 2, 1]);
    expect(text).toContain("Lines doesn't know this machine any more");
  });

  test("doesn't take the place of another one without being told to", async () => {
    const l = await ready();
    const [old, other] = [await machine(l.lines, l.url), await machine(l.lines, l.url)];
    const first = old.start("link", await l.code(), "--name", "old");
    await until(() => l.person.dispatcher === BOX_VERSION);
    const code = await l.code();
    const asked = await other.start("link", code).end();
    expect(asked).toEqual({ code: 1, text: "old is connected already. Connect this machine instead? Say so with --replace.\n" });
    expect(l.person.box).toBe("old");
    const second = other.start("link", code, "--name", "new", "--replace");
    expect((await first.end()).text).toContain("another one has its place");
    await second.says("It takes work");
    expect(l.person.box).toBe("new");
  });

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
    expect(await said(start())).toContain("This machine isn't connected");
    expect(await said(start("update"))).toContain("This machine isn't connected");
    expect(await said(start("lnk", "x"))).toContain("lines-box link <code>");
    expect(await said(start("--nme"))).toContain("--nme");
    for (const text of ["{", "{}", "[]", "5", JSON.stringify({ url: l.url })]) {
      writeFileSync(file, text);
      expect([text, await said(start())]).toEqual([text, expect.stringContaining("is broken")]);
    }
    rmSync(file);
    // Somebody else's command stays.
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(installed, "theirs");
    const p = start("link", await l.code());
    await p.says("is something else, so it stays");
    expect(readFileSync(installed, "utf8")).toBe("theirs");
    await p.stop();
    // Nor does it need a command.
    const strict = await machine(l.lines, l.url);
    writeFileSync(join(strict.home, ".local"), "not a folder");
    const works = strict.start("link", await l.code(), "--replace");
    await works.says("There is no command lines-box");
    await works.says("It takes work");
    await works.stop();
    await l.server.stop(true);
    expect(await said((await machine(l.lines, l.url)).start("link", "AAAA-AAAA"))).toContain("can't be reached");
  });

  test("is told about a newer version, and takes it with one command", async () => {
    const l = await ready();
    const { start, command, home, file } = await machine(l.lines, l.url);
    const code = await l.code();
    const p = start("link", code);
    await until(() => l.person.dispatcher === BOX_VERSION);
    await p.stop();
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
    expect((await start("update").end()).code).toBe(0);
    expect(readFileSync(there, "utf8")).toBe(program);
    // A command from before the update doesn't undo it.
    writeFileSync(join(home, ".lines-box/app/package.json"), JSON.stringify({ version: `${BOX_VERSION + 1}.0.0` }));
    writeFileSync(there, "the next one");
    const old = start("link", code);
    await old.says(`lines-box ${BOX_VERSION + 1} is here already`);
    await old.says("It takes work");
    await old.stop();
    expect((await start("update").end()).code).toBe(1);
    expect(readFileSync(there, "utf8")).toBe("the next one");
    // One from another Lines isn't for this machine.
    const { start: theirs } = await machine(l.lines, "https://other.example.org", home);
    expect((await theirs("update").end()).text).toContain("https://other.example.org");
    expect((await theirs("link", "AAAA-AAAA").end()).text).toContain(`This machine works for ${l.url}`);
  });
});

/** How often this person's machine has asked for work. */
function watch(person: Person) {
  const heard = person.heard.bind(person);
  let n = 0;
  person.heard = (...a) => (n++, heard(...a));
  return () => n;
}
