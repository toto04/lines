/** Takes jobs from Lines and gives them to T3 Code. It connects outward only, so Naydra needs no open port. */
import type { Job } from "../server/app";
import type { Threads } from "./t3.ts";

export interface Lines {
  poll(): Promise<{ jobs: Job[]; watch: { run: string; thread: string }[] }>;
  update(u: { run: string; state?: "working" | "reported" | "failed"; thread?: string; summary?: string; error?: string }): Promise<void>;
  sent(id: string): Promise<void>;
}
export type Comment = (repo: string, number: number, body: string) => Promise<void>;

/** The only comments the dispatcher posts by itself. Anything else goes through an agent. */
const RABBIT_COMMANDS = new Set(["@coderabbitai review", "@coderabbitai resume"]);

export function message(j: Job): string {
  return `${j.text}

---
The user sent this from Lines, their overview app. Run id: ${j.run}
Use the lines MCP tools with this run id: lines_context for background, lines_todo for anything only a person can do or decide, lines_ask when you need the user's choice, and lines_report once at the end. If those tools aren't available, end with a short summary instead: Lines will show your last message.`;
}

export class Dispatcher {
  private idle = new Map<string, number>();
  /** Threads already started, in case Lines couldn't be told at once and hands out the job again. */
  private started = new Map<string, string>();
  private lines: Lines;
  private t3: Threads;
  private comment: Comment;
  private defaultBranch: (repo: string) => Promise<string>;
  constructor(lines: Lines, t3: Threads, comment: Comment, defaultBranch: (repo: string) => Promise<string> = async () => "main") {
    this.lines = lines;
    this.t3 = t3;
    this.comment = comment;
    this.defaultBranch = defaultBranch;
  }

  async run(j: Job): Promise<void> {
    const text = j.text ?? "";
    if (j.type === "launch") {
      let thread = this.started.get(j.run);
      if (!thread) {
        try {
          thread = await this.t3.launch({
            title: `Lines: ${j.title ?? "task"}`.slice(0, 120),
            message: message(j),
            repo: j.repo,
            base: j.repo && (await this.defaultBranch(j.repo)),
            run: j.run,
          });
        } catch (e) {
          await this.lines.update({ run: j.run, state: "failed", error: `Naydra couldn't start the agent. ${say(e)}` });
          return;
        }
        this.started.set(j.run, thread);
      }
      await this.lines.update({ run: j.run, state: "working", thread });
    } else if (j.type === "comment") {
      try {
        if (!RABBIT_COMMANDS.has(text) || !j.repo || !j.number) throw new Error("This isn't a CodeRabbit command");
        await this.comment(j.repo, j.number, text);
      } catch (e) {
        await this.lines.update({ run: j.run, state: "failed", error: `The comment wasn't posted. ${say(e)}` });
      }
    } else if (j.thread) {
      this.idle.delete(j.run);
      if (j.type === "say") await this.t3.say(j.thread, text);
      // The command can't interrupt a turn, so a busy agent reads this next. The Lines tools also turn it away from now on.
      else if ((await this.t3.status(j.thread)).running)
        await this.t3.say(j.thread, "The user cancelled this in Lines. Stop here, change nothing more, and don't report.");
      await this.lines.sent(j.id);
    }
  }

  /** An agent that stops without reporting shouldn't look busy forever. Two looks in a row, so an answer has time to arrive. */
  async watch(list: { run: string; thread: string }[]): Promise<void> {
    for (const { run, thread } of list) {
      try {
        const s = await this.t3.status(thread);
        if (s.running) {
          this.idle.delete(run);
          continue;
        }
        const n = (this.idle.get(run) ?? 0) + 1;
        this.idle.set(run, n);
        if (n < 2) continue;
        this.idle.delete(run);
        await this.lines.update(
          s.failed
            ? { run, state: "failed", error: "The agent stopped before it finished. Open the thread in T3 Code." }
            : { run, state: "reported", summary: s.last?.slice(0, 3500) ?? "Finished without a report." },
        );
      } catch (e) {
        console.error("watch:", say(e));
      }
    }
  }
}
const say = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 600);
