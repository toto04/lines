/** What a machine needs before it can take work from Lines. Each line says what is there, or what to do about it. */
import { basename } from "node:path";
import type { Exec, T3 } from "./t3.ts";

export interface Check {
  /** `no`: nothing works without it. `but`: the rest does. */
  is: "yes" | "but" | "no";
  text: string;
}
const yes = (text: string): Check => ({ is: "yes", text });
const but = (text: string): Check => ({ is: "but", text });
const no = (text: string): Check => ({ is: "no", text });

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
/** The last thing a command said, which is what went wrong. */
const said = (e: unknown) => (e instanceof Error ? e.message : String(e)).trim().split("\n").at(-1) ?? "";
const list = (l: string[]) => (l.length > 12 ? `${l.slice(0, 10).join(", ")} and ${l.length - 10} more` : l.join(", "));
/** For a shell. */
const quoted = (path: string) => (/^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);

export async function t3Runs(t3: T3): Promise<Check> {
  try {
    await t3.reach();
    return yes("T3 Code is running");
  } catch (e) {
    if (missing(e)) return no("T3 Code isn't here, or its command t3 isn't. Install its app, or run: npm install -g t3");
    if (/No running T3 Code server/i.test(String(e))) return no("T3 Code isn't running. Start it, or run: t3 up");
    if (/unknown subcommand/i.test(String(e))) return no("This T3 Code is too old. Update it with: t3 update");
    return no(`T3 Code doesn't answer: ${said(e)}`);
  }
}

/** `login`: who this machine works for, once that is known. `signIn`: the command for that. */
export async function signedIn(exec: Exec, login?: string, signIn = "gh auth login"): Promise<Check> {
  let me: string;
  try {
    me = (await exec(["gh", "api", "user", "--jq", ".login"])).trim();
  } catch (e) {
    if (missing(e)) return no(`There is no command gh here. Install it from https://cli.github.com, then run: ${signIn}`);
    if (/gh auth login|HTTP 401/i.test(String(e))) return no(`gh isn't signed in. Run: ${signIn}`);
    return no(`gh can't ask GitHub who you are: ${said(e)}`);
  }
  if (!login) return yes(`gh is signed in as ${me}`);
  return me.toLowerCase() === login.toLowerCase()
    ? yes(`gh is signed in as ${me}, the same account as in Lines`)
    : no(`gh is signed in as ${me}, but in Lines you are ${login}. Run: ${signIn} (or gh auth switch, if it knows ${login})`);
}

/** An agent starts from what is on GitHub now, so each repo is fetched first. One for each way that git gets there is enough. */
async function fetching(exec: Exec, paths: string[], org: string): Promise<Check[]> {
  const ways = new Map<string, string>();
  for (const path of paths) {
    const from = await exec(["git", "-C", path, "remote", "get-url", "origin"]);
    const way = /^https:/i.test(from) ? "https" : "ssh";
    if (!ways.has(way)) ways.set(way, path);
  }
  const all = [...ways].map(async ([way, path]) => {
    try {
      await exec(["git", "-C", path, "ls-remote", "--quiet", "origin", "HEAD"]);
      return [];
    } catch (e) {
      const how =
        way === "https"
          ? "Run: gh auth setup-git"
          : `lines-box can't type a passphrase or use an SSH agent that only this terminal has. To use gh instead, run: gh auth setup-git && git -C ${quoted(path)} remote set-url origin https://github.com/${org}/${basename(path)}`;
      return [but(`git can't fetch ${basename(path)} in the background: ${said(e)}. ${how}`)];
    }
  });
  return (await Promise.all(all)).flat();
}
/** Agents can also be sent without a repo, so none of this is in the way of anything else. */
export async function repos(exec: Exec, t3: T3, org: string): Promise<Check[]> {
  try {
    const { ready, unknown } = await t3.repos();
    const out: Check[] = [];
    if (ready.length)
      out.push(yes(`${ready.length === 1 ? "1 repo is" : `${ready.length} repos are`} ready: ${list(ready.map((p) => basename(p)))}`));
    out.push(...(await fetching(exec, ready, org)));
    if (unknown.length)
      out.push(but(`T3 Code doesn't know ${list(unknown.map(quoted))} yet. Add each one you want with: t3 project add <folder>`));
    if (!out.length) out.push(but(`No repo of ${org} is here. Clone one, for example into ~/code, then run: t3 project add <folder>`));
    return out;
  } catch (e) {
    return [but(`The repos here can't be read: ${said(e)}`)];
  }
}

/** The programs that agents are, and how each gets to know an MCP server. */
const AGENTS = [
  {
    name: "Claude Code",
    get: ["claude", "mcp", "get", "lines"],
    url: (out: string) => /^\s*URL:\s*(\S+)/m.exec(out)?.[1],
    add: (url: string) => ["claude", "mcp", "add", "--scope", "user", "--transport", "http", "lines", url],
    remove: "claude mcp remove lines",
  },
  {
    name: "Codex",
    get: ["codex", "mcp", "get", "lines", "--json"],
    url: (out: string) => (JSON.parse(out) as { transport?: { url?: string } }).transport?.url,
    add: (url: string) => ["codex", "mcp", "add", "lines", "--url", url],
    remove: "codex mcp remove lines",
  },
];
/** Whether agents know the MCP server of Lines at `url`. `tell`: tells those that don't. */
export async function agents(exec: Exec, url: string, tell: boolean): Promise<Check[]> {
  const know: string[] = [];
  const out: Check[] = [];
  for (const a of AGENTS) {
    let there: string | undefined;
    try {
      const got = await exec(a.get);
      try {
        there = a.url(got) ?? "something else";
      } catch {
        there = "something else";
      }
    } catch (e) {
      if (missing(e)) continue;
    }
    if (there === undefined && tell)
      try {
        await exec(a.add(url));
        there = url;
      } catch (e) {
        out.push(but(`${a.name} can't use Lines yet: ${said(e)}. Try it with: ${a.add(url).join(" ")}`));
        continue;
      }
    if (there === url) know.push(a.name);
    else if (there === undefined) out.push(but(`${a.name} can't use Lines yet. Run: lines-box start`));
    // From before somebody asked for another port, most likely.
    else if (/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(there))
      out.push(but(`${a.name} looks for Lines at ${there}, but it's at ${url} now. Run: ${a.remove} && lines-box start`));
    // Somebody put it there, so it's theirs to take away.
    else
      out.push(
        but(`${a.name} has another MCP server with the name lines (${there}). To use this one, run: ${a.remove} && lines-box start`),
      );
  }
  if (know.length) out.unshift(yes(`${know.join(" and ")} can use Lines`));
  if (!out.length) out.push(but(`Neither Claude Code nor Codex is here. Any other agent finds Lines at the MCP server ${url}`));
  return out;
}
