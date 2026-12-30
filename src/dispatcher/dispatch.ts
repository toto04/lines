/** Takes jobs from Lines and gives them to T3 Code. It connects outward only, so its machine needs no open port. */
import type { Job, Watched } from "../server/app";
import { Changed, Refused, type Seen } from "./outcome.ts";
import { signature, type Threads } from "./t3.ts";

export interface Lines {
  /** `name`: what Lines calls this machine. `login` and `github`: whose it is, and their number on GitHub. */
  poll(): Promise<{ jobs: Job[]; watch: Watched[]; org?: string; name?: string; login?: string; github?: number | null }>;
  /**
   * Puts an attempt on record right before it's made. False: it isn't wanted any more. `asks`: the message may answer a
   * question that T3 Code won't show in history.
   */
  attempt(id: string, asks?: boolean, previous?: string, observed?: Observation): Promise<boolean>;
  /** An attempt may have worked. `later`: worth another look. `never`: nobody can tell any more. */
  unclear(id: string, how: "later" | "never"): Promise<void>;
  update(u: {
    run: string;
    state?: "working" | "reported" | "failed";
    thread?: string;
    summary?: string;
    error?: string;
    waiting?: boolean;
    /** With `failed`: the pull request isn't what Lines saw, so nobody was asked. */
    changed?: boolean;
    link?: string;
    reviewBase?: string;
  }): Promise<void>;
  /** `busy`: try again later, and `error` says why if somebody has to do something. An error without `busy` is a confirmed refusal. */
  sent(id: string, busy?: boolean, error?: string, reviewBase?: string): Promise<void>;
}
/** Lines doesn't answer at all, so there is no use in going on with the next job. */
export class Unreachable extends Error {}
export type Comment = (repo: string, number: number, body: string) => Promise<void>;
export type AskReview = (repo: string, number: number, login: string) => Promise<void>;
/** `requested`: that reviewer is asked now. `taken`: anybody is, or a team, or somebody has reviewed it. */
export type ReadReviewPull = (
  repo: string,
  number: number,
  reviewer?: string,
) => Promise<{
  head: string;
  open: boolean;
  draft: boolean;
  updated: string;
  reviewedAt?: string;
  requested?: boolean;
  blocked?: boolean;
  taken?: boolean;
}>;
/** Gives an issue to the account that `gh` is signed in with, which has to be `me`. Nobody else can be assigned this way. */
export type AssignMe = (repo: string, number: number, me: string) => Promise<void>;

/** Finds out if something that may have happened did. */
export interface Lookup {
  priorComments(repo: string, number: number, body: string, since: string): Promise<string[]>;
  commented(repo: string, number: number, body: string, since: string, prior?: string[]): Promise<boolean>;
  asked(repo: string, number: number, login: string, since: string): Promise<boolean>;
}
/** What the dispatcher remembers about an attempt that Lines has on record. After a restart it's `unknown`. */
interface Attempt {
  run: string;
  state: "none" | "done" | "unknown";
  since: string;
  asks: boolean;
  /** The commit an author's round starts from, read right before this attempt. */
  base?: string;
  /** Nothing was tried before it. Otherwise a message that is found later can be from an earlier attempt. */
  first: boolean;
  /** When it last mattered. An attempt that Lines has dropped isn't offered again, so it gets old. */
  seen: number;
}
export interface Observation {
  priorComments?: string[];
  threadRun?: string | null;
}
interface Ready extends Observation {
  asks: boolean;
  base?: string;
}

/** The only comments the dispatcher posts by itself. Anything else goes through an agent. */
const RABBIT_COMMANDS = new Set(["@coderabbitai review", "@coderabbitai resume"]);

const LOGIN = /^[a-z\d](?:[a-z\d-]{0,38})$/i;
const REPO = /^(?!\.\.?$)[\w.-]+$/;
/** T3 Code would take one that begins with a dash for an option. */
const THREAD = /^[^\s-]\S*$/;
/** Everything that this version can do. It never guesses what another job could mean. */
const DOES: Record<Job["type"], true> = {
  launch: true,
  find: true,
  say: true,
  wake: true,
  stop: true,
  comment: true,
  "ask-review": true,
  assign: true,
  settle: true,
};
/** Why this machine doesn't do a job, whatever Lines says. What it names ends up in commands and in addresses at GitHub. */
function unfit(j: Job): string | null {
  if (!Object.hasOwn(DOES, j.type)) return `This version of lines-box doesn't know the job "${String(j.type).slice(0, 40)}".`;
  if (j.repo !== undefined && !REPO.test(j.repo)) return "This isn't the name of a repo.";
  if (j.number !== undefined && !(Number.isSafeInteger(j.number) && j.number > 0)) return "This isn't an issue or a pull request.";
  // Lines leaves it empty for a job that needs none.
  if (j.thread && !THREAD.test(j.thread)) return "This isn't a thread.";
  return null;
}
/** A thread that was deleted would hold up everything behind it forever. A T3 Code that restarts is back sooner than this. */
const TRIES = 5;
/** GitHub and T3 Code can take a moment to show what they accepted. Before that, "it isn't there" proves nothing. */
const SHOWN_AFTER = 60_000;
/** After this long, nobody waits for the outcome any more. */
const GIVE_UP = 6 * 36e5;
/** What T3 Code says about a deleted thread: `show` the second, `settle` the first. */
const GONE = /\bthread(?: \S+)? (?:was not found|is no longer available)/i;

export function message(j: Job): string {
  return `${j.text}

---
${signature(j.run)}Use the lines MCP tools with this run id: lines_context for background, lines_todo for anything only a person can do or decide, and lines_report at the end. When a choice is the user's, ask with your question tool in this thread: Lines tells them that you wait. If you open a pull request, open it from this thread's branch, so Lines can tell that it's yours. If those tools aren't available, end with a short summary instead: Lines will show your last message.`;
}

const title = (j: Job) => `Lines: ${j.title ?? "task"}`.slice(0, 120);

export class Dispatcher {
  private idle = new Map<string, number>();
  /** Threads already started, in case Lines couldn't be told at once and hands out the job again. */
  private started = new Map<string, { thread: string; reviewBase?: string; told?: boolean }>();
  private failed = new Map<string, number>();
  private attempts = new Map<string, Attempt>();
  private refused = new Set<string>();
  private lines: Lines;
  private t3: Threads;
  private comment: Comment;
  private defaultBranch: (repo: string) => Promise<string>;
  private askReview: AskReview;
  private assignMe: AssignMe;
  private readReviewPull?: ReadReviewPull;
  private lookup: Lookup;
  private isOwner: () => Promise<void>;
  constructor(
    lines: Lines,
    t3: Threads,
    comment: Comment,
    defaultBranch: (repo: string) => Promise<string> = async () => "main",
    askReview: AskReview = async () => {},
    assignMe: AssignMe = async () => {},
    readReviewPull?: ReadReviewPull,
    lookup: Lookup = { priorComments: async () => [], commented: async () => false, asked: async () => false },
    /** Throws `Refused` if `gh` on this machine is signed in as somebody else than the user. */
    isOwner: () => Promise<void> = async () => {},
  ) {
    this.lines = lines;
    this.t3 = t3;
    this.comment = comment;
    this.defaultBranch = defaultBranch;
    this.askReview = askReview;
    this.assignMe = assignMe;
    this.readReviewPull = readReviewPull;
    this.lookup = lookup;
    this.isOwner = isOwner;
  }

  /** Does every job, also when one before it fails. Only later jobs for the same agent wait, to stay in order. */
  async batch(jobs: Job[]): Promise<void> {
    let first: unknown;
    const held = new Set<string>();
    // The agent may have asked, reported or been cancelled since, and then its launch isn't handed out again.
    for (const [run, s] of this.started) {
      if (s.told) continue;
      await this.register(run).catch((e: unknown) => {
        if (e instanceof Unreachable) throw e;
        console.error("register:", say(e));
        held.add(run);
      });
    }
    for (const j of jobs) {
      if (j.type !== "stop" && (held.has(j.run) || (j.thread && held.has(j.thread)))) continue;
      try {
        await this.run(j);
      } catch (e) {
        if (e instanceof Unreachable) throw e;
        first ??= e;
        held.add(j.run);
        if (j.thread) held.add(j.thread);
      }
    }
    if (first) throw first;
  }

  /**
   * Does something that can't be taken back, at most once. True: it's done, and Lines has to be told. False: there is
   * nothing to do now, and Lines knows. Throws `Refused` if it certainly didn't happen.
   */
  private async deliver(
    j: Job,
    o: {
      send(): Promise<void>;
      look(a: Attempt): Promise<Seen>;
      /**
       * The last check before every attempt, also before a repeat. False: not now, and Lines knows. `asks`: the thread shows
       * a question.
       */
      ready?(): Promise<false | Ready>;
    },
  ): Promise<boolean> {
    // Without an attempt on record at Lines, whatever is remembered here is about an earlier one.
    const known = j.tried ? this.attempts.get(j.id) : undefined;
    if (known?.state === "done") return true;
    if (j.tried && (known?.state !== "none" || j.checkOnly)) {
      const a: Attempt = known ?? { run: j.run, state: "unknown", since: j.tried, asks: !!j.asks, first: false, seen: 0 };
      a.seen = Date.now();
      this.attempts.set(j.id, a);
      const seen = await o.look(a).catch((e: unknown): Seen => {
        if (e instanceof Refused) throw e;
        console.error("look:", say(e));
        return "later";
      });
      if (seen === "yes") {
        a.state = "done";
        // The base has to be the one from right before this very message.
        if (!a.first) a.base = undefined;
        return true;
      }
      if (j.checkOnly) {
        await this.lines.unclear(j.id, "later");
        return false;
      }
      const age = Date.now() - +new Date(a.since);
      if (seen === "never" || (seen === "later" && age > GIVE_UP)) {
        await this.lines.unclear(j.id, "never");
        this.attempts.delete(j.id);
        return false;
      }
      if (seen === "later" || age < SHOWN_AFTER) {
        await this.lines.unclear(j.id, "later");
        return false;
      }
      // It didn't happen, so it can be done again. Not forever, though.
      if ((j.tries ?? 0) >= TRIES) throw new Refused(`It didn't arrive in ${j.tries} attempts.`);
    }
    const ready = o.ready ? await o.ready() : { asks: false };
    if (!ready) return false;
    const a: Attempt = {
      run: j.run,
      state: "none",
      since: new Date().toISOString(),
      asks: ready.asks,
      base: ready.base,
      first: !j.tried,
      seen: Date.now(),
    };
    this.attempts.set(j.id, a);
    // If the answer gets lost, Lines has an attempt on record that was never made. `none` remembers that.
    if (!(await this.lines.attempt(j.id, ready.asks, j.tried, { priorComments: ready.priorComments, threadRun: ready.threadRun }))) {
      this.attempts.delete(j.id);
      return false;
    }
    a.state = "unknown";
    try {
      await o.send();
    } catch (e) {
      if (e instanceof Refused) {
        a.state = "none";
        throw e;
      }
      console.error(`${j.type}:`, say(e));
      await this.lines.unclear(j.id, "later");
      return false;
    }
    a.state = "done";
    return true;
  }

  /** One of the two things that other people see on GitHub. */
  private async command(j: Job, failed: string, valid: boolean, o: Parameters<Dispatcher["deliver"]>[1], done: () => Promise<void>) {
    try {
      if (!valid) throw new Refused(j.type === "comment" ? "This isn't a CodeRabbit command" : "This isn't a GitHub login");
      if (!(await this.deliver(j, o))) return;
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      await this.lines.update({
        run: j.run,
        state: "failed",
        error: `${failed} ${say(e)}`,
        ...(e instanceof Changed && { changed: true }),
      });
      this.attempts.delete(j.id);
      return;
    }
    await done();
    this.attempts.delete(j.id);
  }

  private async prepare(j: Job, read: () => Promise<Ready>): Promise<Ready | false> {
    try {
      return await read();
    } catch (e) {
      if (e instanceof Refused) throw e;
      console.error("look:", say(e));
      await this.lines.unclear(j.id, "later");
      return false;
    }
  }

  /** Tells Lines which thread the agent has. */
  private async register(run: string) {
    const s = this.started.get(run);
    if (!s) return;
    await this.lines.update({ run, state: "working", thread: s.thread, reviewBase: s.reviewBase });
    s.told = true;
  }
  private find = (j: Job) => this.t3.find({ title: title(j), repo: j.repo, run: j.run, created: j.created });

  /** Tells Lines that a job won't be done here. */
  private async refuse(j: Job, why: string): Promise<void> {
    if (j.type === "launch") return this.launchFailed(j, why);
    // Lines asks again about these, less and less often.
    if (j.type === "find") return this.lines.unclear(j.id, "never");
    if (j.type === "assign" || j.type === "settle") return this.lines.sent(j.id, true, why);
    // It comes again although Lines was told. An error makes the next poll wait, and the other jobs are done all the same.
    if (this.refused.has(j.id)) throw new Error(why);
    this.refused.add(j.id);
    return j.thread ? this.lines.sent(j.id, false, why) : this.lines.update({ run: j.run, state: "failed", error: why });
  }

  async run(j: Job): Promise<void> {
    const text = j.text ?? "";
    const wrong = unfit(j);
    if (wrong) return this.refuse(j, wrong);
    if (j.type === "find") {
      if (!this.started.has(j.run)) {
        let thread: string | null;
        try {
          thread = await this.find(j);
        } catch (e) {
          // It says nothing about the thread, and the jobs behind this one don't need it.
          console.error("find:", say(e));
          return this.lines.unclear(j.id, "later");
        }
        if (!thread) return this.lines.unclear(j.id, "never");
        this.started.set(j.run, { thread });
      }
      await this.register(j.run);
    } else if (j.type === "launch") {
      if (!this.started.has(j.run)) {
        let before: string | null;
        try {
          // The dispatcher can have started it and then stopped before it could tell Lines.
          before = await this.find(j);
        } catch (e) {
          if (e instanceof Refused && !j.tried) return this.launchFailed(j, say(e));
          console.error("find:", say(e));
          return this.lines.unclear(j.id, "later");
        }
        if (before) this.started.set(j.run, { thread: before });
        else {
          if (j.tried && Date.now() - Date.parse(j.tried) < SHOWN_AFTER) return this.lines.unclear(j.id, "later");
          if ((j.tries ?? 0) >= TRIES) return this.launchFailed(j, `No thread appeared after ${j.tries} attempts.`);
          let base: string | undefined;
          try {
            await this.isOwner().catch((e: unknown) => {
              // Without a repo it doesn't need GitHub.
              if (j.repo || e instanceof Refused) throw e;
            });
            base = j.repo && (await this.defaultBranch(j.repo));
          } catch (e) {
            if (e instanceof Refused) return this.launchFailed(j, say(e));
            // GitHub can be down for a moment. A repo that can't be read at all has to be said.
            const n = (this.failed.get(j.id) ?? 0) + 1;
            this.failed.set(j.id, n);
            if (n < TRIES) return this.lines.unclear(j.id, "later");
            this.failed.delete(j.id);
            return this.launchFailed(j, say(e));
          }
          this.failed.delete(j.id);
          const reviewBase = await this.readRoundBase(j);
          if (!(await this.lines.attempt(j.id, undefined, j.tried))) return;
          try {
            const thread = await this.t3.launch({ title: title(j), message: message(j), repo: j.repo, base, run: j.run });
            this.started.set(j.run, { thread, reviewBase });
          } catch (e) {
            if (e instanceof Refused) return this.launchFailed(j, say(e));
            console.error("launch:", say(e));
            return this.lines.unclear(j.id, "later");
          }
        }
      }
      await this.register(j.run);
    } else if (j.type === "comment") {
      const [repo, number] = [j.repo ?? "", j.number ?? 0];
      await this.command(
        j,
        "The comment wasn't posted.",
        RABBIT_COMMANDS.has(text) && !!repo && !!number,
        {
          ready: () =>
            this.prepare(j, async () => {
              await this.isOwner();
              const now = new Date().toISOString();
              return { asks: false, priorComments: j.tried ? undefined : await this.lookup.priorComments(repo, number, text, now) };
            }),
          send: () => this.comment(repo, number, text),
          look: async (a) => {
            // Only the user's own account can tell whether it's there.
            if (await this.notOwner()) return "later";
            return (await this.lookup.commented(repo, number, text, a.since, j.priorComments)) ? "yes" : "no";
          },
        },
        () => this.lines.sent(j.id),
      );
    } else if (j.type === "ask-review") {
      const [repo, number] = [j.repo ?? "", j.number ?? 0];
      await this.command(
        j,
        `${text} wasn't asked.`,
        LOGIN.test(text) && !!repo && !!number,
        {
          ready: () =>
            this.prepare(j, async () => {
              await this.isOwner();
              await this.unchanged(j);
              return { asks: false };
            }),
          send: () => this.askReview(repo, number, text),
          look: async (a) => ((await this.lookup.asked(repo, number, text, a.since)) ? "yes" : "no"),
        },
        () => this.lines.update({ run: j.run, state: "reported", summary: `Asked ${text} for a review.` }),
      );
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
    } else if (j.thread && (j.type === "say" || j.type === "wake" || j.type === "stop")) {
      this.idle.delete(j.run);
      try {
        if (!(await this.tell(j, j.thread, text))) return;
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        const n = (this.failed.get(j.id) ?? 0) + 1;
        this.failed.set(j.id, n);
        if (n < TRIES) throw e;
        await this.lines.sent(j.id, false, `The thread in T3 Code doesn't answer. ${say(e)}`);
        this.forget(j.id);
        return;
      }
      await this.lines.sent(j.id, false, undefined, this.attempts.get(j.id)?.base);
      this.forget(j.id);
    }
  }
  private forget(id: string) {
    this.failed.delete(id);
    this.attempts.delete(id);
  }

  /** Why this isn't the user's account, only when that is certain: GitHub can be down for a moment. */
  private notOwner = () =>
    this.isOwner().then(
      () => undefined,
      (e: unknown) => {
        if (!(e instanceof Refused)) return;
        console.error("gh:", say(e));
        return say(e);
      },
    );
  private launchFailed(j: Job, error: string) {
    return this.lines.update({ run: j.run, state: "failed", error: `The agent couldn't be started. ${error}` });
  }

  /** False: not now. The user may still be talking to it, or this T3 Code can't settle threads yet. */
  private async settle(thread: string): Promise<boolean> {
    const { running } = await this.t3.status(thread);
    return !running && (await this.t3.settle(thread));
  }

  /** True: the message is there, or isn't needed. False: Lines knows what comes next. */
  private async tell(j: Job, thread: string, text: string): Promise<boolean> {
    const status = () =>
      this.t3.status(thread).catch((e: unknown) => {
        throw new Refused(say(e));
      });
    if (j.type === "stop") {
      // The command can't interrupt a turn, so a busy agent reads this next. The Lines tools also turn it away from now on.
      // It may arrive twice: that only says the same again, and a look would have to wait until the agent has stopped.
      if ((await status()).running)
        await this.t3
          .say(thread, "The user cancelled this in Lines. Stop here, change nothing more, and don't report.")
          .catch((e: unknown) => {
            throw new Refused(say(e));
          });
      return true;
    }
    return this.deliver(j, {
      ready: async () => {
        const { running, waiting, latestRunId } = await status();
        // The user may be talking to it, and a message to a thread that shows a question would answer the question.
        // Another round pushes and answers on GitHub. That can wait until `gh` is the user's own again, and Lines tells them.
        const other = j.type === "wake" && !running ? await this.notOwner() : undefined;
        if (j.type === "wake" && (running || other)) {
          await this.lines.sent(j.id, true, other);
          this.forget(j.id);
          return false;
        }
        return { asks: running || waiting, threadRun: latestRunId, base: await this.readRoundBase(j) };
      },
      send: () => this.t3.say(thread, text),
      look: async (a) => {
        // Lines puts the job's id into the text.
        const seen = await this.t3.heard(thread, j.id, j.threadRun).catch((e: unknown): Seen => {
          if (GONE.test(say(e))) return "never";
          throw e;
        });
        // T3 Code took it as the answer to its own question, and doesn't show those among the messages.
        return seen === "no" && a.asks ? "never" : seen;
      },
    });
  }

  /** An automatic request is only right for the pull request that Lines saw. Throws if it isn't that any more. */
  private async unchanged(j: Job): Promise<void> {
    const want = j.reviewRequest;
    if (!want || !j.repo || !j.number) return;
    const current = await this.readReviewPull?.(j.repo, j.number, j.text);
    if (
      !current?.open ||
      current.draft ||
      current.blocked ||
      current.head !== want.head ||
      current.requested ||
      (want.first && current.taken !== false) ||
      +new Date(current.updated) !== +new Date(want.updated) ||
      (!want.first && +new Date(current.reviewedAt ?? "") !== +new Date(want.at))
    )
      throw new Changed("The pull request changed since Lines prepared the request.");
  }

  private async readRoundBase(j: Job): Promise<string | undefined> {
    if (!j.reviewRound || !j.repo || !j.number || !this.readReviewPull) return;
    const current = await this.readReviewPull(j.repo, j.number).catch(() => undefined);
    if (current?.open && /^[0-9a-f]{40}$/i.test(current.head)) return current.head;
  }
  /** Whether nobody knows yet if a message for this run arrived. Lines asks to look every half minute, until somebody does. */
  private unsettled = (run: string) =>
    [...this.attempts.values()].some((a) => a.run === run && a.state !== "done" && Date.now() - a.seen < 2 * 60_000);

  /** An agent that stops without reporting shouldn't look busy forever. Two looks in a row, so an answer has time to arrive. */
  async watch(list: Watched[]): Promise<void> {
    for (const { run, thread, waiting, link, delivering } of list) {
      if (!THREAD.test(thread)) continue;
      try {
        const s = await this.t3.status(thread);
        if (s.waiting !== waiting || (s.link && !link)) await this.lines.update({ run, waiting: s.waiting, link: s.link ?? undefined });
        if (s.running || delivering) {
          this.idle.delete(run);
          continue;
        }
        // It may look idle only because a message for it hasn't arrived.
        if (this.unsettled(run)) continue;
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
