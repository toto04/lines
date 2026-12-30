#!/usr/bin/env node
/**
 * `lines-box`: the dispatcher as people get it from their own Lines, as one file of JavaScript (`src/server/box-file.ts`). It
 * links this machine with a code, puts itself into a folder of its own, and works from there in the background.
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
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BOX_VERSION } from "../shared/box.ts";
import { agents, type Check, repos, signedIn, t3Runs } from "./checks.ts";
import { claim, type Now, working } from "./now.ts";
import { Gone, host, run } from "./run.ts";
import { asInBackground, environment, launchd, node, type Service, systemd, withT3 } from "./service.ts";
import { exec, T3, unattended } from "./t3.ts";

const HOME = join(homedir(), ".lines-box");
/** With the token in it, so it's only for this user. */
const LINK = join(HOME, "link.json");
/** The program, once it's here to stay. `npx` runs it from a folder that npm may empty at any time. */
const APP = join(HOME, "app");
const FILES = ["package.json", "lines-box.js"];
const BIN = join(homedir(), ".local", "bin");
const COMMAND = join(BIN, "lines-box");

/** The one that works answers here. */
const NOW = join(HOME, "now");
/** The code of a link that Lines doesn't know any more. Not in `link.json`: somebody may be writing a new one right then. */
const OVER = join(HOME, "over");
/** Only on macOS. On Linux the system keeps it. */
const LOG = join(HOME, "log");

/** For the MCP server, if nobody has another idea. */
const PORT = 4870;

const HELP = `lines-box ${BOX_VERSION}: gives your agents on this machine what you send them from Lines.

  lines-box link <code>  connect this machine. Lines shows the code under "Agents"
    --name <name>        what Lines calls it, if not ${host()}
    --replace            take the place of the machine you have, without asking
  lines-box status       check that everything is in place
  lines-box start        check, then work in the background, also after a reboot
  lines-box stop         don't, until the next start
  lines-box run          work in this terminal instead
  lines-box update       put the version you have just downloaded in place of the one here

  Agents here report to Lines and ask you there through http://127.0.0.1:${PORT}/mcp. For another port, set LINES_MCP_PORT
  when you start it.`;

interface Link {
  url: string;
  token: string;
  /** Who it works for, and about which organization. */
  login: string;
  org: string;
  /** The one it was linked with, which is good for nothing any more. The same command again goes on from there. */
  code: string;
  /** For the MCP server. The agents here know it, so it stays until somebody asks for another. */
  port?: number;
}

/** Said without a stack: it's for whoever typed the command. */
class Stop extends Error {}
/** This machine's place in Lines is gone, so there is nothing to try again. */
class Over extends Stop {}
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

const save = (way: Link | null) => put(LINK, (to) => writeFileSync(to, JSON.stringify(way), { mode: 0o600 }));

/** Whether Lines has said that it doesn't know this link any more. */
const over = (way: Link) => existsSync(OVER) && readFileSync(OVER, "utf8") === way.code;
const OVER_SAID =
  'Lines doesn\'t know this machine any more: it was disconnected, or another one has its place. Connect it again under "Agents".';
/** The link that this machine works with. */
function linked(): Link {
  const way = saved();
  if (!way) throw new Stop('This machine isn\'t connected. Lines shows the command for that under "Agents".');
  if (over(way)) throw new Stop(OVER_SAID);
  return way;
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

/** Puts this copy into its own folder, and `lines-box` where commands are. Says only what isn't as expected. */
function install() {
  mkdirSync(APP, { recursive: true, mode: 0o700 });
  // An old command that somebody runs again doesn't undo an update.
  const had = installed();
  const newer = had > BOX_VERSION;
  if (newer) say(`! lines-box ${had} is here already, so it stays. This is ${BOX_VERSION}.`);
  else if (!settled()) {
    for (const f of FILES) put(join(APP, f), (to) => copyFileSync(join(here, f), to));
    chmodSync(join(APP, "lines-box.js"), 0o755);
  }
  // The first one works in a terminal, and nothing can ask it whether it still does.
  if (had > 0 && had < 7) say(`! lines-box ${had} may still work in a terminal. Stop it there with Ctrl+C, or there are two.`);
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
  if (!(process.env.PATH ?? "").split(delimiter).includes(BIN)) say(`! ${BIN} isn't in your PATH, so the command lines-box is ${COMMAND}`);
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
  if (was?.url === url && was.code === plain(code) && !over(was)) return was;
  if (
    was &&
    was.url !== url &&
    !o.replace &&
    !(await sure(`This machine works for ${was.url}. Connect it to ${url} instead?`, "--replace"))
  )
    throw new Stop("Nothing has changed.");
  // A code is good for one token. So it isn't used before there is a place for that.
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  save(was);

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
  const now: Link = { url, token, login, org, code: plain(code), port: was?.port };
  save(now);
  return now;
}

/** The port that this terminal asks for. */
const asked = process.env.LINES_MCP_PORT;
const port = (way?: Link) => {
  const n = Number(asked || way?.port || PORT);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Stop(`LINES_MCP_PORT is ${asked}, which isn't a port.`);
  return n;
};
/** What looks after `lines-box` here, or null if nothing can. */
const service = async (): Promise<Service | null> => {
  const place = { command: [node(), join(APP, "lines-box.js"), "service"] };
  return process.platform === "darwin" ? launchd({ ...place, log: LOG }) : systemd(place);
};

const MARK = { yes: "✓", but: "!", no: "✗" };
const show = (c: Check) => say(`${MARK[c.is]} ${c.text}`);
/** Shows what this machine has and what it lacks. False: it can't work like this. */
async function check(way: Link, tell: boolean): Promise<boolean> {
  const t3 = new T3({ org: way.org });
  const runs = await t3Runs(t3);
  show(runs);
  const me = await signedIn(exec, way.login, signIn);
  show(me);
  if (runs.is === "yes") (await repos(unattended, t3, way.org)).forEach(show);
  (await agents(exec, `http://127.0.0.1:${port(way)}/mcp`, tell)).forEach(show);
  return runs.is === "yes" && me.is === "yes";
}

/** Until Lines doesn't know this machine any more. */
async function work(way: Link) {
  const now: Now = { pid: process.pid, version: BOX_VERSION };
  if (!(await claim(NOW, now)))
    throw new Stop("lines-box works here already. `lines-box status` says how it goes, and `lines-box stop` stops it.");
  const { url, token, org, login } = way;
  await run({ url, token, org, login, linked: true, mcp: port(way), tell: (news) => Object.assign(now, news) }).catch((e) => {
    if (!(e instanceof Gone)) throw e;
    writeFileSync(OVER, way.code, { mode: 0o600 });
    throw new Over(OVER_SAID);
  });
}
/** What the system starts. It starts it again whenever it fails, but not when there is nothing left to do. */
async function serve() {
  if (process.platform === "darwin") {
    if ((statSync(LOG, { throwIfNoEntry: false })?.size ?? 0) > 1_000_000) truncateSync(LOG);
    for (const k of ["log", "error"] as const) {
      const was = console[k];
      console[k] = (...a: unknown[]) => was(new Date().toISOString(), ...a);
    }
  }
  const way = saved();
  if (!way || over(way)) return say(OVER_SAID);
  await work(way).catch((e) => {
    if (!(e instanceof Over)) throw e;
    say(e.message);
  });
  process.exit(0);
}

/** A token in the terminal has to be out of the way: with one, `gh` doesn't sign anybody in. */
let signIn = "gh auth login";
/** From here on this process has what the background will have, so what is checked is what works there. */
async function prepare(): Promise<Service | null> {
  const s = await service();
  if (!s) return null;
  const token = ["GH_TOKEN", "GITHUB_TOKEN"].find((k) => process.env[k]);
  if (token) {
    say(`! ${token} is only set in this terminal, so it doesn't count: lines-box works in the background.`);
    signIn = "env -u GH_TOKEN -u GITHUB_TOKEN gh auth login";
  }
  asInBackground(process.env);
  const agent = await s.agent?.();
  if (agent) process.env.SSH_AUTH_SOCK = agent;
  return s;
}
/** Checks everything, and lets it work. `again`: what to run once something that was missing is there. */
async function start(link: Link, s: Service | null, again: string) {
  const way = { ...link, port: port(link) };
  if (way.port !== link.port) save(way);
  if (!(await check(way, true))) throw new Stop(`Then ${again}.`);
  if (!s) {
    say("! No systemd looks after your user here, so lines-box can't work in the background. It works as long as this runs.");
    return work(way);
  }
  await s.stop().catch(() => {});
  if (!(await until(async () => !(await working(NOW)), 10_000)))
    throw new Stop("lines-box works in another terminal. Stop it there with Ctrl+C, then run: lines-box start");
  try {
    await s.start(environment(process.env));
  } catch (e) {
    throw new Stop(`✗ It can't work in the background: ${(e as Error).message.trim()}\nIn a terminal it can, with: lines-box run`);
  }
  let now: Now | null = null;
  const heard = await until(async () => {
    now = await working(NOW);
    return !!now?.name || !!now?.trouble || over(way);
  }, 30_000);
  if (over(way)) throw new Stop(OVER_SAID);
  const { name, trouble, mcp } = (now ?? {}) as Partial<Now>;
  if (trouble) throw new Stop(`✗ It works in the background and goes on trying, but ${trouble}`);
  if (!heard) throw new Stop(`✗ It doesn't come up. This shows why: ${s.log}`);
  const note = await s.note();
  if (note) say(`! ${note}`);
  if (mcp) show(taken(mcp, way));
  say(`Done. Lines calls this machine "${name}".`);
}
const taken = (why: string, way: Link): Check => ({
  is: "but",
  text: `Agents here can't reach Lines: ${why}. If something else needs that port, start with another: LINES_MCP_PORT=${port(way) + 1} lines-box start`,
});
async function until(is: () => Promise<boolean>, ms: number): Promise<boolean> {
  for (const late = Date.now() + ms; ; await sleep(200)) {
    if (await is()) return true;
    if (Date.now() > late) return false;
  }
}

async function status() {
  const way = linked();
  const s = await prepare();
  const fine = await check(way, false);
  const now = await working(NOW);
  if (!now)
    throw new Stop(`✗ lines-box isn't working. Start it with: lines-box start${s?.there() ? `\nThis shows what it said: ${s.log}` : ""}`);
  if (now.trouble) throw new Stop(`✗ lines-box works and goes on trying, but ${now.trouble}`);
  if (now.mcp) show(taken(now.mcp, way));
  const where = s?.there() ? "in the background" : "in a terminal";
  done(`lines-box ${now.version} works ${where}${now.name ? `. Lines calls this machine "${now.name}"` : ""}`);
  if (!fine) process.exitCode = 1;
}

async function stop() {
  const s = await service();
  const there = !!s?.there();
  await s?.stop();
  if (!(await until(async () => !(await working(NOW)), there ? 10_000 : 0)))
    throw new Stop("lines-box works in another terminal. Stop it there with Ctrl+C.");
  say("lines-box doesn't work any more, also not after a reboot. Start it again with: lines-box start");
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
  if (values.help || !what) return say(HELP);
  if (process.platform === "win32") throw new Stop("lines-box runs on macOS and Linux. On Windows, use it inside WSL.");
  // The folder that this was typed in has settings of its own for some commands, and may be gone tomorrow.
  process.chdir(homedir());
  process.env.PATH = withT3(process.env);
  if (what === "link" && code && !more.length) {
    port();
    const s = await prepare();
    // A code is only good once, so what nothing works without comes first.
    const before = await Promise.all([t3Runs(new T3({ org: "" })), signedIn(exec, undefined, signIn)]);
    const lacks = before.filter((c) => c.is === "no");
    if (lacks.length) {
      lacks.forEach(show);
      throw new Stop(`Then run the same command again.${saved() ? "" : " Its code is good for ten minutes, and it hasn't been used yet."}`);
    }
    const way = await link(code, values);
    install();
    return start(way, s, "run the same command again");
  }
  if (code) throw new Stop(HELP);
  if (what === "status") return status();
  if (what === "start") return start(linked(), await prepare(), "run: lines-box start");
  if (what === "stop") return stop();
  if (what === "run") return work(linked());
  if (what === "service") return serve();
  if (what === "update") {
    const way = linked();
    if (settled()) throw new Stop(`This is version ${BOX_VERSION}. If there is a newer one, "Agents" in Lines shows the command for it.`);
    if (origin() !== way.url) throw new Stop(`This copy is from ${origin()}, and the machine works for ${way.url}.`);
    if (installed() > BOX_VERSION) throw new Stop(`lines-box ${installed()} is here already, and this is ${BOX_VERSION}.`);
    install();
    done(`lines-box ${BOX_VERSION} is here`);
    return start(way, await prepare(), "run: lines-box start");
  }
  throw new Stop(HELP);
}

await main().catch((e: Error & { code?: string }) => {
  console.error(e instanceof Stop || e.code?.startsWith("ERR_PARSE_ARGS") ? e.message : e);
  process.exit(1);
});
