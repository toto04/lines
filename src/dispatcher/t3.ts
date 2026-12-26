/** Starts and reads T3 Code threads with the `t3 thread` command. It runs as the same user as T3 Code, so it needs no credential. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
  /** Opens it in T3 Code. */
  link: string | null;
  failed: boolean;
  last: string | null;
}
export interface Threads {
  launch(l: Launch): Promise<string>;
  say(thread: string, text: string): Promise<void>;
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

export interface T3Options {
  /** Folders that hold clones, in order of preference. */
  roots?: string[];
  scratch?: string;
  exec?: Exec;
}
export class T3 implements Threads {
  private roots: string[];
  private scratch: string;
  private exec: Exec;
  constructor(o: T3Options = {}) {
    this.roots = o.roots ?? [join(homedir(), "code/polinetwork"), homedir()];
    this.scratch = o.scratch ?? join(process.env.T3CODE_HOME ?? join(homedir(), ".t3"), "scratch");
    this.exec = o.exec ?? exec;
  }

  /** The first clone of the repo that T3 Code knows as a project. */
  private async project(repo: string): Promise<string> {
    const clones = this.roots.map((r) => join(r, repo)).filter((p) => existsSync(join(p, ".git")));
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
    throw new Error(
      clones.length
        ? `Add ${clones[0]} as a project in T3 Code first.`
        : `Clone ${repo} on Naydra and add it as a project in T3 Code first.`,
    );
  }

  async launch(l: Launch) {
    const args = ["--title", l.title, "--json"];
    let where = this.scratch;
    if (l.repo) {
      where = await this.project(l.repo);
      const base = l.base ?? "main";
      await this.exec(["git", "-C", where, "fetch", "--quiet", "origin", base]);
      // The branch carries the run's id, so the same run can never start twice.
      args.push("--worktree", `origin/${base}`, "--branch", `lines/${l.run}`);
    }
    const out = JSON.parse(await this.exec(["t3", "thread", "start", ...args, where, "-"], l.message)) as {
      threadId?: string;
      thread?: { threadId?: string };
    };
    const id = out.threadId ?? out.thread?.threadId;
    if (!id) throw new Error("T3 Code didn't say which thread it started");
    return id;
  }
  async say(thread: string, text: string) {
    await this.exec(["t3", "thread", "send", thread, "-"], text);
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
    const d = JSON.parse(await this.exec(["t3", "thread", "show", thread, "--messages", "4", "--json"])) as {
      thread: { status: string; activeRunId: string | null; pendingRequestCount: number; link?: string };
      messages: { role: string; text: string }[];
    };
    const { status, activeRunId, pendingRequestCount } = d.thread;
    return {
      running: !!activeRunId || pendingRequestCount > 0 || !["completed", "failed", "error", "interrupted", "cancelled"].includes(status),
      waiting: pendingRequestCount > 0,
      link: d.thread.link?.startsWith("https://") ? d.thread.link : null,
      failed: status !== "completed",
      last: d.messages.filter((m) => m.role === "assistant").at(-1)?.text ?? null,
    };
  }
}
