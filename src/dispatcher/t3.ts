/** Starts and reads T3 Code threads with the `t3 thread` command. It runs as the same user as T3 Code, so it needs no credential. */
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Refused, type Seen } from "./outcome.ts";

export interface Launch {
  title: string;
  message: string;
  /** Without a repo, the thread runs in T3 Code's scratch project. */
  repo?: string;
  /** The branch new work starts from, without the remote. */
  base?: string;
  run: string;
}
export interface ThreadStatus {
  /** Still busy, or waiting for something inside T3 Code. */
  running: boolean;
  /** It shows a question or a confirmation. */
  waiting: boolean;
  latestRunId?: string | null;
  /** Opens it in T3 Code. */
  link: string | null;
  failed: boolean;
  last: string | null;
}
/** What is known about a thread that may have been started. */
export type Lost = Pick<Launch, "title" | "repo" | "run"> & { created?: string };
export interface Threads {
  launch(l: Launch): Promise<string>;
  /** The thread that was started for this run, if there is one. */
  find(l: Lost): Promise<string | null>;
  say(thread: string, text: string): Promise<void>;
  /** Whether a message with this text in it has arrived. */
  heard(thread: string, mark: string, previousRun?: string | null): Promise<Seen>;
  status(thread: string): Promise<ThreadStatus>;
  /** Takes it off the active list. False if this version of T3 Code can't. */
  settle(thread: string): Promise<boolean>;
}
/** Runs a command and returns what it printed. Throws with its error text when it fails. */
export type Exec = (cmd: string[], stdin?: string) => Promise<string>;

export const exec: Exec = (cmd, stdin) =>
  new Promise((resolve, reject) => {
    const p = spawn(cmd[0] as string, cmd.slice(1), { stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"], timeout: 120_000 });
    let out = "";
    let err = "";
    p.stdout?.setEncoding("utf8").on("data", (d: string) => {
      out += d;
    });
    p.stderr?.setEncoding("utf8").on("data", (d: string) => {
      err += d;
    });
    p.on("error", reject);
    p.on("close", (code) => {
      if (code === 0) resolve(out);
      // T3 Code prints its help before what went wrong, so the end counts.
      else reject(new Error((err.trim() || out.trim() || `${cmd[0]} stopped with ${code}`).slice(-400)));
    });
    // A command that ends early closes its input. Its exit code says what went wrong.
    p.stdin?.on("error", () => {}).end(stdin);
  });

/**
 * What `t3 thread send` and `start` say when they certainly didn't do anything. Not in here: "Could not reach the T3 Code server",
 * which it also says when the connection breaks after the message is through.
 */
const NOT_SENT =
  /\bENOENT\b|No running T3 Code server|This T3 Code server has no|The server refused|was not found|is no longer available|is waiting on|is not a thread id|The message is empty/i;
const refuse = (e: unknown): never => {
  throw NOT_SENT.test(String(e)) ? new Refused(e instanceof Error ? e.message : String(e)) : e;
};
const GONE = /\bthread(?: \S+)? (?:was not found|is no longer available)/i;
/** The line of the first message that names the run. Agents can quote a run's id elsewhere. */
export const signature = (run: string) => `The user sent this from Lines, their overview app. Run id: ${run}\n`;
/** The server's clock and this one can differ by this much. */
const SLACK = 10 * 60_000;
/** How many messages back a lost one is looked for. An agent can write a lot in one turn. */
const LOOK_BACK = 500;

interface Shown {
  thread: { status: string; activeRunId: string | null; latestRunId?: string | null; pendingRequestCount: number; link?: string };
  messages: { role: string; text: string }[];
}
interface Listed {
  threadId: string;
  title: string;
  createdAt: string;
  parentThreadId?: string | null;
}
const busy = ({ thread: t }: Shown) =>
  !!t.activeRunId || t.pendingRequestCount > 0 || !["completed", "failed", "error", "interrupted", "cancelled"].includes(t.status);

/** Where people keep their clones: ~/code/web, or ~/code/acme/web. */
const PLACES = ["code", "projects", "src", "dev", "repos"];
function usualRoots(): string[] {
  const inside = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((e) => !e.isFile() && !e.name.startsWith("."))
        .map((e) => join(dir, e.name))
        .sort();
    } catch {
      return [];
    }
  };
  return [...PLACES.map((p) => join(homedir(), p)).flatMap((p) => [...inside(p), p]), homedir()];
}

export interface T3Options {
  /** The organization its repos belong to. */
  org: string;
  /** Folders that hold clones, in order of preference. */
  roots?: string[];
  scratch?: string;
  exec?: Exec;
}
export class T3 implements Threads {
  private org: string;
  private roots: () => string[];
  private scratch: string;
  private exec: Exec;
  constructor(o: T3Options) {
    this.org = o.org;
    // Read each time: a clone can be added while the dispatcher runs.
    this.roots = () => o.roots ?? usualRoots();
    this.scratch = o.scratch ?? join(process.env.T3CODE_HOME ?? join(homedir(), ".t3"), "scratch");
    this.exec = o.exec ?? exec;
  }

  /** A folder with the right name can be somebody else's repo, or a fork. */
  private async isClone(path: string, repo: string): Promise<boolean> {
    const from = await this.exec(["git", "-C", path, "remote", "get-url", "origin"]).catch(() => "");
    const [, name] = /[:/]([^:/]+\/[^:/]+?)(?:\.git)?\/?$/.exec(from.trim()) ?? [];
    return name?.toLowerCase() === `${this.org}/${repo}`.toLowerCase();
  }
  /** The first clone of the repo that T3 Code knows as a project. */
  private async project(repo: string): Promise<string> {
    const clones: string[] = [];
    for (const path of this.roots().map((r) => join(r, repo)))
      if (existsSync(join(path, ".git")) && (await this.isClone(path, repo))) clones.push(path);
    for (const path of clones) {
      const known = await this.exec(["t3", "thread", "list", "--project", path, "--json"]).then(
        () => true,
        (e: Error) => {
          if (/No T3 Code project matches/.test(e.message)) return false;
          throw e;
        },
      );
      if (known) return path;
    }
    throw new Refused(
      clones.length
        ? `Add ${clones[0]} as a project in T3 Code first.`
        : `Clone ${this.org}/${repo} on the machine that runs your agents, for example into ~/code, and add it as a project in T3 Code first.`,
    );
  }

  async launch(l: Launch) {
    const args = ["--title", l.title, "--json"];
    let where = this.scratch;
    if (l.repo) {
      where = await this.project(l.repo);
      const base = l.base ?? "main";
      await this.exec(["git", "-C", where, "fetch", "--quiet", "origin", base]).catch((e: unknown) => {
        throw new Refused(String(e));
      });
      // The branch carries the run's id, so the same run can never start twice.
      args.push("--worktree", `origin/${base}`, "--branch", `lines/${l.run}`);
    }
    const out = JSON.parse(await this.exec(["t3", "thread", "start", ...args, where, "-"], l.message).catch(refuse)) as {
      threadId?: string;
      thread?: { threadId?: string };
    };
    const id = out.threadId ?? out.thread?.threadId;
    if (!id) throw new Error("T3 Code didn't say which thread it started");
    return id;
  }
  async find(l: Lost) {
    const where = l.repo ? await this.project(l.repo) : this.scratch;
    const list = JSON.parse(await this.exec(["t3", "thread", "list", "--project", where, "--json"])) as Listed[];
    const since = l.created ? +new Date(l.created) - SLACK : 0;
    const candidates = list.filter((t) => !t.parentThreadId && Date.parse(t.createdAt) >= since);
    const likely = (t: Listed) => t.title.trim() === l.title.trim();
    // The user can have renamed it, so the other recent ones get a look too.
    const ordered = [...candidates.filter(likely), ...candidates.filter((t) => !likely(t))];
    let incomplete = false;
    for (const t of ordered) {
      const shown = await this.show(t.threadId, LOOK_BACK).catch((e: unknown) => {
        if (GONE.test(String(e))) return null;
        throw e;
      });
      if (!shown) continue;
      if (shown.messages.length === LOOK_BACK) {
        incomplete ||= likely(t);
        continue;
      }
      const first = shown.messages.find((m) => m.role === "user");
      if (first?.text.includes(`\n---\n${signature(l.run)}Use the lines MCP tools with this run id:`)) return t.threadId;
    }
    if (incomplete) throw new Error("T3 Code didn't show the first message of a possible match");
    return null;
  }
  async say(thread: string, text: string) {
    await this.exec(["t3", "thread", "send", thread, "-"], text).catch(refuse);
  }
  private show = async (thread: string, messages: number) =>
    JSON.parse(await this.exec(["t3", "thread", "show", thread, "--messages", String(messages), "--json"])) as Shown;
  /**
   * T3 Code doesn't show a message that still waits behind another turn, so a busy thread proves nothing. When the thread
   * is free, everything that was queued has had its turn.
   */
  async heard(thread: string, mark: string, previousRun?: string | null): Promise<Seen> {
    const d = await this.show(thread, LOOK_BACK);
    if (d.messages.some((m) => m.role === "user" && m.text.trimEnd().endsWith(`\n\nMessage id: ${mark}`))) return "yes";
    if (busy(d)) return "later";
    // A turn that started after the status check may have asked a question that this message answered.
    if (previousRun !== undefined && d.thread.latestRunId !== previousRun) return "never";
    return d.messages.length < LOOK_BACK ? "no" : "never";
  }
  async settle(thread: string) {
    try {
      await this.exec(["t3", "thread", "settle", thread]);
      return true;
    } catch (e) {
      // The command came with T3 Code 0.1.18.
      if (/unknown subcommand/i.test(String(e))) return false;
      throw e;
    }
  }
  async status(thread: string): Promise<ThreadStatus> {
    const d = await this.show(thread, 4);
    const { status, pendingRequestCount } = d.thread;
    return {
      running: busy(d),
      waiting: pendingRequestCount > 0,
      latestRunId: d.thread.latestRunId,
      link: d.thread.link?.startsWith("https://") ? d.thread.link : null,
      failed: status !== "completed",
      last: d.messages.filter((m) => m.role === "assistant").at(-1)?.text ?? null,
    };
  }
}
