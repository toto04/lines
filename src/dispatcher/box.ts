#!/usr/bin/env node
/**
 * `lines-box`: the dispatcher as people get it from their own Lines, as one file of JavaScript (`src/server/box-file.ts`). It
 * links this machine with a code, puts itself into a folder of its own, and works from there.
 *
 * Runs on plain Node: no dependencies, and only syntax Node can strip.
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BOX_VERSION } from "../shared/box.ts";
import { Gone, host, run } from "./run.ts";

const HOME = join(homedir(), ".lines-box");
/** With the token in it, so it's only for this user. */
const LINK = join(HOME, "link.json");
/** The program, once it's here to stay. `npx` runs it from a folder that npm may empty at any time. */
const APP = join(HOME, "app");
const FILES = ["package.json", "lines-box.js"];
const BIN = join(homedir(), ".local", "bin");
const COMMAND = join(BIN, "lines-box");

/** For the MCP server, if nobody has another idea. */
const PORT = 4870;

const HELP = `lines-box ${BOX_VERSION}: gives your agents on this machine what you send them from Lines.

  lines-box              work, until you stop it
  lines-box link <code>  connect this machine. Lines shows the code under "Agents"
    --name <name>        what Lines calls it, if not ${host()}
    --replace            take the place of the machine you have, without asking
  lines-box update       put the version you have just downloaded in place of the one here

  LINES_MCP_PORT=${PORT}    in the environment: agents here can report to Lines and ask you there. Claude Code and Codex
                         have to know http://127.0.0.1:${PORT}/mcp as an MCP server`;

interface Link {
  url: string;
  token: string;
  /** Who it works for, and about which organization. */
  login: string;
  org: string;
  /** The one it was linked with, which is good for nothing any more. The same command again goes on from there. */
  code: string;
}

/** Said without a stack: it's for whoever typed the command. */
class Stop extends Error {}
const say = (text: string) => console.log(text);
const done = (text: string) => say(`✓ ${text}`);
const plain = (code: string) => code.toUpperCase().replace(/[^A-Z\d]/g, "");

const here = dirname(fileURLToPath(import.meta.url));
/** This is the copy in its own folder, not one that was just downloaded. */
const settled = () => existsSync(APP) && here === realpathSync(APP);
/** The Lines that this copy was downloaded from. */
function origin(): string {
  const { lines } = JSON.parse(readFileSync(join(here, "package.json"), "utf8")) as { lines?: string };
  if (!lines) throw new Stop('This copy doesn\'t know its Lines. Get the command from "Agents" there.');
  return lines;
}

function saved(): Link | null {
  let text: string;
  try {
    text = readFileSync(LINK, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const broken = new Stop(`${LINK} is broken. Delete it and connect this machine again.`);
  let link: Partial<Link> | null;
  try {
    link = JSON.parse(text) as Partial<Link> | null;
  } catch {
    throw broken;
  }
  if (link && (typeof link.url !== "string" || typeof link.token !== "string")) throw broken;
  return link as Link | null;
}

/** Whole or not at all, also when the machine goes off in the middle. */
function put(file: string, write: (to: string) => void) {
  const next = `${file}.new`;
  write(next);
  renameSync(next, file);
}

/** The version in its own folder, or 0. */
function installed(): number {
  try {
    return Number.parseInt((JSON.parse(readFileSync(join(APP, "package.json"), "utf8")) as { version: string }).version, 10) || 0;
  } catch {
    return 0;
  }
}

/** Puts this copy into its own folder, and `lines-box` where commands are. */
function install() {
  mkdirSync(APP, { recursive: true, mode: 0o700 });
  // An old command that somebody runs again doesn't undo an update.
  const newer = installed() > BOX_VERSION;
  if (newer) say(`! lines-box ${installed()} is here already, so it stays. This is ${BOX_VERSION}.`);
  else if (!settled()) {
    for (const f of FILES) put(join(APP, f), (to) => copyFileSync(join(here, f), to));
    chmodSync(join(APP, "lines-box.js"), 0o755);
  }
  const target = join(APP, "lines-box.js");
  try {
    mkdirSync(BIN, { recursive: true });
    const there = lstatSync(COMMAND, { throwIfNoEntry: false });
    if (!there) symlinkSync(target, COMMAND);
    else if (!there.isSymbolicLink() || readlinkSync(COMMAND) !== target)
      return say(`! ${COMMAND} is something else, so it stays. Start this one with ${target}`);
  } catch (e) {
    // It works without the command, too.
    return say(`! There is no command lines-box: ${(e as Error).message}. Start it with ${target}`);
  }
  if (newer) return;
  if ((process.env.PATH ?? "").split(delimiter).includes(BIN)) done(`lines-box ${BOX_VERSION} is here, as the command lines-box`);
  else done(`lines-box ${BOX_VERSION} is here. Its folder isn't in your PATH, so start it with ${COMMAND}`);
}

async function sure(question: string, flag: string): Promise<boolean> {
  if (!process.stdin.isTTY) throw new Stop(`${question} Say so with ${flag}.`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // Without an answer it's a no, also when somebody closes the input.
  const answer = await new Promise<string>((ok) => {
    rl.once("close", () => ok(""));
    void rl.question(`${question} [y/N] `).then(ok, () => ok(""));
  });
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function link(code: string, o: { name?: string; replace?: boolean }) {
  const url = origin();
  const was = saved();
  if (was?.url === url && was.code === plain(code)) return was;
  if (
    was &&
    was.url !== url &&
    !o.replace &&
    !(await sure(`This machine works for ${was.url}. Connect it to ${url} instead?`, "--replace"))
  )
    throw new Stop("Nothing has changed.");
  // A code is good for one token. So it isn't used before there is a place for that.
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  put(LINK, (to) => writeFileSync(to, JSON.stringify(was), { mode: 0o600 }));

  const ask = async (replace: boolean) => {
    const res = await fetch(`${url}/api/box/link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name: o.name ?? host(), replace }),
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    }).catch((e: Error) => {
      throw new Stop(`${url} can't be reached. ${e.message}`);
    });
    const said = (await res.json().catch(() => ({}))) as Partial<Link> & { error?: string; machine?: string };
    return { status: res.status, said };
  };
  let { status, said } = await ask(!!o.replace);
  if (status === 409 && said.machine) {
    if (!(await sure(`${said.error}. Connect this machine instead?`, "--replace"))) throw new Stop("Nothing has changed.");
    ({ status, said } = await ask(true));
  }
  if (status !== 201 || !said.token) throw new Stop(said.error ?? `${url} answered ${status}.`);
  const { token, login = "", org = "" } = said;
  const now: Link = { url, token, login, org, code: plain(code) };
  put(LINK, (to) => writeFileSync(to, JSON.stringify(now), { mode: 0o600 }));
  return now;
}

async function work(way: Link) {
  const port = process.env.LINES_MCP_PORT;
  if (!port)
    say(
      `! Agents here can't report to Lines or ask you there yet. For that, give Claude Code and Codex the MCP server http://127.0.0.1:${PORT}/mcp, and start lines-box with LINES_MCP_PORT=${PORT}`,
    );
  await run({ url: way.url, token: way.token, linked: true, mcp: port ? Number(port) : undefined }).catch((e) => {
    if (e instanceof Gone)
      throw new Stop(`${e.message}: it was disconnected, or another one has its place. Connect it again under "Agents".`);
    throw e;
  });
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      name: { type: "string" },
      replace: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean" },
    },
  });
  const [what = "", code, ...more] = positionals;
  if (values.version) return say(String(BOX_VERSION));
  if (values.help) return say(HELP);
  if (process.platform === "win32") throw new Stop("lines-box runs on macOS and Linux. On Windows, use it inside WSL.");
  if (what === "link" && code && !more.length) {
    const way = await link(code, values);
    done(`This machine works for ${way.login} in ${way.org}`);
    install();
    say("It takes work from Lines as long as this runs.");
    return work(way);
  }
  if (what === "update" && !code) {
    const way = saved();
    if (!way) throw new Stop('This machine isn\'t connected. Lines shows the command for that under "Agents".');
    if (settled()) throw new Stop(`This is version ${BOX_VERSION}. If there is a newer one, "Agents" in Lines shows the command for it.`);
    if (origin() !== way.url) throw new Stop(`This copy is from ${origin()}, and the machine works for ${way.url}.`);
    if (installed() > BOX_VERSION) throw new Stop(`lines-box ${installed()} is here already, and this is ${BOX_VERSION}.`);
    install();
    return say("If the one before still runs, stop it and start it again.");
  }
  if (what) throw new Stop(HELP);
  const way = saved();
  if (!way) throw new Stop('This machine isn\'t connected. Lines shows the command for that under "Agents".');
  return work(way);
}

await main().catch((e: Error & { code?: string }) => {
  console.error(e instanceof Stop || e.code?.startsWith("ERR_PARSE_ARGS") ? e.message : e);
  process.exit(1);
});
