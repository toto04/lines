/** `lines-box` as people get it: downloaded from their Lines, and run by Node on a machine with an empty home. */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { createLines } from "../src/server/lines";
import type { Person } from "../src/server/person";
import type { Store } from "../src/server/store";
import { BOX_FILE, BOX_VERSION, boxCommand } from "../src/shared/box";
import { browser, dir, fresh, open, until } from "./browser";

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
  const start = (...args: string[]) => begin(downloaded, home, args);
  return { home, start, command: (...args: string[]) => begin(installed, home, args), installed, file, about };
}
function begin(program: string, home: string, args: string[]) {
  const p = Bun.spawn(["node", program, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: home },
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
      const late = Date.now() + 10_000;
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
    expect(boxCommand(l.url, "link", "K7QF-29XM")).toBe(`npx ${l.url}/box-${BOX_VERSION}.tgz link K7QF-29XM`);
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
    expect(await l.marco.world()).toMatchObject({ box: "marco-mbp", dispatcher: { none: false, update: false, at: expect.any(String) } });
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
    writeFileSync(file, "{");
    expect(await said(start())).toContain("is broken");
    rmSync(file);
    // Somebody else's command stays.
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(installed, "theirs");
    const p = start("link", await l.code());
    await p.says("is something else, so it stays");
    expect(readFileSync(installed, "utf8")).toBe("theirs");
    await p.stop();
    await l.server.stop(true);
    expect(await said((await machine(l.lines, l.url)).start("link", "AAAA-AAAA"))).toContain("can't be reached");
  });

  test("is told about a newer version, and takes it with one command", async () => {
    const l = await ready();
    const { start, command, home, file } = await machine(l.lines, l.url);
    const p = start("link", await l.code());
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
    expect((await l.marco.world()).dispatcher).toMatchObject({ update: true, old: false, behind: false });

    const there = join(home, ".lines-box/app/lines-box.js");
    writeFileSync(there, `${program}\n// The one before.`);
    expect((await command("update").end()).text).toContain(`This is version ${BOX_VERSION}`);
    expect((await start("update").end()).code).toBe(0);
    expect(readFileSync(there, "utf8")).toBe(program);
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
