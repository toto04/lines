/** Takes jobs from Lines and gives them to T3 Code. It connects outward only, so Naydra needs no open port. */
import type { Job, Watched } from "../server/app";
import type { Threads } from "./t3.ts";

export interface Lines {
  poll(): Promise<{ jobs: Job[]; watch: Watched[] }>;
  update(u: {
    run: string;
    state?: "working" | "reported" | "failed";
    thread?: string;
    summary?: string;
    error?: string;
    waiting?: boolean;
    link?: string;
    reviewBase?: string;
  }): Promise<void>;
  /** `busy`: not sent, because the agent is doing something else. Lines tries again later. */
  sent(id: string, busy?: boolean, error?: string, reviewBase?: string): Promise<void>;
}
export type Comment = (repo: string, number: number, body: string) => Promise<void>;
export type AskReview = (repo: string, number: number, login: string) => Promise<void>;
export type ReadReviewPull = (
  repo: string,
  number: number,
  reviewer?: string,
) => Promise<{ head: string; open: boolean; draft: boolean; updated: string; reviewedAt?: string; requested?: boolean; blocked?: boolean }>;
/** Gives an issue to the account that `gh` is signed in with, which has to be `me`. Nobody else can be assigned this way. */
export type AssignMe = (repo: string, number: number, me: string) => Promise<void>;

/** The only comments the dispatcher posts by itself. Anything else goes through an agent. */
const RABBIT_COMMANDS = new Set(["@coderabbitai review", "@coderabbitai resume"]);

const LOGIN = /^[a-z\d](?:[a-z\d-]{0,38})$/i;
/** A thread that was deleted would hold up everything behind it forever. A T3 Code that restarts is back sooner than this. */
const TRIES = 5;
/** What T3 Code says about a deleted thread: `show` the second, `settle` the first. */
const GONE = /\bthread(?: \S+)? (?:was not found|is no longer available)/i;

export function message(j: Job): string {
  return `${j.text}

---
The user sent this from Lines, their overview app. Run id: ${j.run}
Use the lines MCP tools with this run id: lines_context for background, lines_todo for anything only a person can do or decide, and lines_report at the end. When a choice is the user's, ask with your question tool in this thread: Lines tells them that you wait. If you open a pull request, open it from this thread's branch, so Lines can tell that it's yours. If those tools aren't available, end with a short summary instead: Lines will show your last message.`;
}

export class Dispatcher {
  private idle = new Map<string, number>();
  /** Threads already started, in case Lines couldn't be told at once and hands out the job again. */
  private started = new Map<string, { thread: string; reviewBase?: string }>();
  private failed = new Map<string, number>();
  private lines: Lines;
  private t3: Threads;
  private comment: Comment;
  private defaultBranch: (repo: string) => Promise<string>;
  private askReview: AskReview;
  private assignMe: AssignMe;
  private readReviewPull?: ReadReviewPull;
  constructor(
    lines: Lines,
    t3: Threads,
    comment: Comment,
    defaultBranch: (repo: string) => Promise<string> = async () => "main",
    askReview: AskReview = async () => {},
    assignMe: AssignMe = async () => {},
    readReviewPull?: ReadReviewPull,
  ) {
    this.lines = lines;
    this.t3 = t3;
    this.comment = comment;
    this.defaultBranch = defaultBranch;
    this.askReview = askReview;
    this.assignMe = assignMe;
    this.readReviewPull = readReviewPull;
  }

  async run(j: Job): Promise<void> {
    const text = j.text ?? "";
    if (j.type === "launch") {
      let started = this.started.get(j.run);
      if (!started) {
        try {
          const base = j.repo && (await this.defaultBranch(j.repo));
          const reviewBase = await this.readRoundBase(j);
          const thread = await this.t3.launch({
            title: `Lines: ${j.title ?? "task"}`.slice(0, 120),
            message: message(j),
            repo: j.repo,
            base,
            run: j.run,
          });
          started = { thread, reviewBase };
        } catch (e) {
          await this.lines.update({ run: j.run, state: "failed", error: `Naydra couldn't start the agent. ${say(e)}` });
          return;
        }
        this.started.set(j.run, started);
      }
      await this.lines.update({ run: j.run, state: "working", ...started });
    } else if (j.type === "comment") {
      try {
        if (!RABBIT_COMMANDS.has(text) || !j.repo || !j.number) throw new Error("This isn't a CodeRabbit command");
        await this.comment(j.repo, j.number, text);
      } catch (e) {
        await this.lines.update({ run: j.run, state: "failed", error: `The comment wasn't posted. ${say(e)}` });
      }
    } else if (j.type === "ask-review") {
      try {
        if (!LOGIN.test(text) || !j.repo || !j.number) throw new Error("This isn't a GitHub login");
        if (j.reviewRequest) {
          const current = await this.readReviewPull?.(j.repo, j.number, text);
          if (
            !current?.open ||
            current.draft ||
            current.blocked ||
            current.head !== j.reviewRequest.head ||
            current.requested ||
            +new Date(current.updated) !== +new Date(j.reviewRequest.updated) ||
            +new Date(current.reviewedAt ?? "") !== +new Date(j.reviewRequest.at)
          )
            throw new Error("The pull request changed since Lines prepared the request.");
        }
        await this.askReview(j.repo, j.number, text);
        await this.lines.update({ run: j.run, state: "reported", summary: `Asked ${text} for a review.` });
      } catch (e) {
        await this.lines.update({ run: j.run, state: "failed", error: `${text} wasn't asked. ${say(e)}` });
      }
    } else if (j.type === "assign" || j.type === "settle") {
      // Neither may hold up the agents behind it, so Lines decides when to try again.
      let busy = false;
      try {
        if (j.type === "settle") busy = !j.thread || !(await this.settle(j.thread));
        else if (j.repo && j.number) await this.assignMe(j.repo, j.number, text);
        else throw new Error("This isn't an issue");
      } catch (e) {
        // A thread that was deleted is as good as settled.
        if (j.type === "assign" || !GONE.test(say(e))) return this.lines.sent(j.id, true, say(e));
      }
      await this.lines.sent(j.id, busy);
    } else if (j.thread) {
      this.idle.delete(j.run);
      try {
        await this.tell(j, j.thread, text);
        this.failed.delete(j.id);
      } catch (e) {
        const n = (this.failed.get(j.id) ?? 0) + 1;
        this.failed.set(j.id, n);
        if (n < TRIES) throw e;
        this.failed.delete(j.id);
        await this.lines.sent(j.id);
        await this.lines.update({ run: j.run, state: "failed", error: `The thread in T3 Code doesn't answer. ${say(e)}` });
      }
    }
  }

  /** False: not now. The user may still be talking to it, or this T3 Code can't settle threads yet. */
  private async settle(thread: string): Promise<boolean> {
    const { running } = await this.t3.status(thread);
    return !running && (await this.t3.settle(thread));
  }

  private async tell(j: Job, thread: string, text: string) {
    if (j.type === "say") await this.t3.say(thread, text);
    else {
      const { running } = await this.t3.status(thread);
      // The user may be talking to it, and a message to a thread that shows a question would answer the question.
      if (j.type === "wake") {
        if (running) return this.lines.sent(j.id, true);
        const reviewBase = await this.readRoundBase(j);
        await this.t3.say(thread, text);
        return this.lines.sent(j.id, false, undefined, reviewBase);
      }
      // The command can't interrupt a turn, so a busy agent reads this next. The Lines tools also turn it away from now on.
      else if (j.type === "stop" && running)
        await this.t3.say(thread, "The user cancelled this in Lines. Stop here, change nothing more, and don't report.");
    }
    await this.lines.sent(j.id);
  }

  private async readRoundBase(j: Job): Promise<string | undefined> {
    if (!j.reviewRound || !j.repo || !j.number || !this.readReviewPull) return;
    const current = await this.readReviewPull(j.repo, j.number).catch(() => undefined);
    if (current?.open && /^[0-9a-f]{40}$/i.test(current.head)) return current.head;
  }

  /** An agent that stops without reporting shouldn't look busy forever. Two looks in a row, so an answer has time to arrive. */
  async watch(list: Watched[]): Promise<void> {
    for (const { run, thread, waiting, link } of list) {
      try {
        const s = await this.t3.status(thread);
        if (s.waiting !== waiting || (s.link && !link)) await this.lines.update({ run, waiting: s.waiting, link: s.link ?? undefined });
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
        // T3 Code can be restarting. Only a thread that it says it doesn't know is gone, and twice, to be sure.
        if (!GONE.test(say(e))) {
          console.error("watch:", say(e));
          continue;
        }
        const n = (this.idle.get(run) ?? 0) + 1;
        this.idle.set(run, n);
        if (n < 2) continue;
        this.idle.delete(run);
        await this.lines.update({ run, state: "failed", error: "Its thread was deleted in T3 Code." });
      }
    }
  }
}
const say = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 600);
