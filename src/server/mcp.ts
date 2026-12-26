/** The MCP server agents use to talk to the user. Few tools, each one a thing the user sees in the app. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { COMMIT_SHA, keyUrl, type Model, pullIn } from "../shared/logic";
import type { Key, Run } from "../shared/types";
import { checkPlan, PlanInput, setUpPlan } from "./plans";
import { Conflict, NotFound, type Store } from "./store";

const INSTRUCTIONS = `Lines is the user's overview of PoliNetwork's work: pull requests, issues, plans, and things to do outside GitHub. What you write here appears in their app at once, so use it instead of long chat messages.

- Start with lines_context to see an item's plan, what it blocks, open to-dos and what other agents already noted.
- lines_todo: something only a person can do or decide (ask the Direttivo, check with a real account, run something in production). One to-do per action. Include a message ready to send when somebody has to be asked. Check lines_context first so you don't add one twice.
- lines_plan: whenever you create or reorganise a roadmap, link its issues on GitHub first (sub-issues, and "blocked by" for their order), then call this with the roadmap issue. It gives the plan a short name, a colour and its scopes, and tells you which links are still missing. Use it too when a plan of somebody else looks wrong.
- lines_note: a fact worth keeping about an item, or progress on long work. Not every step.
- For a choice that is the user's, use your own question tool: Lines shows them that this thread waits. Without one, use lines_ask and end your turn: the answer arrives as a new message in this thread.
- lines_report: at the end, or at the end of each round if Lines watches a pull request for you. What changed and what is left, in a few plain sentences.

Texts are Markdown. Use links, lists and code blocks where they help, and write PRs and issues as repo#12: Lines turns them into links.

If your brief has a run id, pass it as "run" every time. Write for someone who was away for hours and has ten seconds. Never put secrets or personal data here.`;

const key = z
  .string()
  .regex(/^[\w.-]+#\d+$/, 'Use the form "repo#12", without the organization')
  .describe('A PR or issue, as "repo#12"');
const run = z.string().max(40).optional().describe("The run id from your brief, if it has one");
const link = z.object({ label: z.string().min(1).max(80), url: z.url({ protocol: /^https?$/ }) });

function context(m: Model, k: Key) {
  const i = m.byKey.get(k);
  if (!i) throw new NotFound(`${k} isn't in Lines. It may be old, closed long ago, or in a repo that Lines skips.`);
  const plan = m.plans.get(i.plan);
  const short = (x: Key) => ({ key: x, title: m.title(x), open: m.isOpen(x) });
  const need = i.type === "pull" ? m.need(i) : null;
  return {
    key: k,
    url: keyUrl(k),
    title: i.title,
    author: i.author,
    plan: plan && { id: plan.id, name: plan.name, root: plan.root, finished: m.finished(plan.id) ?? undefined },
    ...(i.type === "issue"
      ? { state: m.state(i), waitsOn: m.blockers(i).map(short), pullRequests: m.solving(k).map((p) => short(p.key)) }
      : {
          state: i.state,
          needs: need && { action: need.verb, why: need.why, from: need.by },
          closes: i.closes.map(short),
          codeRabbit: i.rabbit && {
            state: i.rabbit.state,
            open: i.rabbit.open,
            onlyInReviewText: i.rabbit.extra,
            nextReviewAt: i.rabbit.lifts,
            findings: i.rabbit.findings,
          },
          descriptionWarns: i.warning,
        }),
    opensTheWayTo: m.dependents(k).map(short),
    todos: m.tasksOn(k).map((t) => ({ id: t.id, title: t.title, who: t.who, state: t.state })),
    notes: m
      .notesOn(k)
      .slice(0, 10)
      .map((n) => ({ kind: n.kind, text: n.text, at: n.created })),
    otherRuns: m
      .runsOn(k)
      .filter((r) => r.state !== "cancelled")
      .slice(0, 5)
      .map((r) => ({ id: r.id, kind: r.kind, state: r.state, summary: r.summary })),
    userNote: m.w.mine[k] ?? null,
  };
}

interface Hooks {
  /** Reads GitHub again soon. */
  poke: () => unknown;
  /** Reads an issue and everything below it now. */
  look: (root: Key) => Promise<void>;
}
function build(store: Store, { poke, look }: Hooks): McpServer {
  const s = new McpServer({ name: "lines", version: "1.0.0" }, { instructions: INSTRUCTIONS });
  const ok = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 1) }] });
  /** Mistakes an agent can correct come back as text, not as a protocol error. */
  const safe =
    <A>(f: (a: A) => unknown) =>
    async (a: A) => {
      try {
        return ok(await f(a));
      } catch (e) {
        if (e instanceof NotFound || e instanceof Conflict) return { ...ok(e.message), isError: true };
        throw e;
      }
    };
  const theRun = (i?: string): Run | null => (i ? store.getRun(i) : null);
  const known = (k?: string | null) => {
    if (k && !store.model().byKey.has(k)) throw new NotFound(`${k} isn't in Lines. Check the repo name and number.`);
    return k ?? null;
  };
  const alive = (r: Run) => {
    if (r.state === "cancelled") throw new Conflict("The user cancelled this run. Stop working on it.");
  };

  s.registerTool(
    "lines_context",
    {
      title: "Read what Lines knows",
      description:
        "About one PR or issue: plan, what it waits on, what it opens the way to, CodeRabbit, open to-dos, notes. Without a key: what needs the user now, and which issues can start.",
      inputSchema: { key: key.optional() },
      annotations: { readOnlyHint: true },
    },
    safe(({ key: k }: { key?: string }) => {
      const m = store.model();
      if (k) return context(m, k);
      const d = m.duties(m.w.me);
      const line = (x: { key: string; verb: string; why: string }) => ({ key: x.key, title: m.title(x.key), action: x.verb, why: x.why });
      return {
        needsTheUser: d.todo.map(line),
        userWaitsOn: d.wait.map(line),
        canStart: m
          .ready()
          .slice(0, 15)
          .map((x) => ({ key: x.key, title: m.title(x.key), opens: x.weight })),
        plans: m.roads().going.map((p) => ({ id: p.id, name: p.name, root: p.root })),
        assignedToTheUser: m.board().mine.map(line),
        openTodos: m.w.tasks.filter((t) => t.state !== "done").map((t) => ({ id: t.id, title: t.title, who: t.who, state: t.state })),
      };
    }),
  );

  s.registerTool(
    "lines_todo",
    {
      title: "Add a to-do for the user",
      description:
        "Something outside the codebase that only a person can do or decide. It goes on the user's list next to their reviews and merges.",
      inputSchema: {
        run,
        title: z.string().min(4).max(120).describe('Starts with a verb: "Choose which group signals we may use"'),
        who: z.string().min(2).max(40).describe('Who has to act or answer: "You" (the user), "Direttivo", "DPO", a GitHub login'),
        why: z.string().max(160).describe("Why it matters or what it holds up, in one line"),
        detail: z
          .string()
          .max(6000)
          .default("")
          .describe("What they need to know to do it, in Markdown: numbered steps, links to the exact pages, commands in code blocks"),
        on: key.optional().describe("The PR or issue it comes from"),
        gates: z.array(key).max(20).default([]).describe("PRs and issues that can't move until this is done"),
        message: z
          .string()
          .max(4000)
          .optional()
          .describe("Text ready to send to whoever has to be asked, in their language (Italian for the Direttivo)"),
      },
    },
    safe((a: { run?: string; title: string; who: string; why: string; detail: string; on?: string; gates: string[]; message?: string }) => {
      const r = theRun(a.run);
      const from = known(a.on) ?? r?.on ?? null;
      a.gates.forEach(known);
      const m = store.model();
      const twin = m.w.tasks.find((t) => t.state !== "done" && t.from === from && t.title.toLowerCase() === a.title.toLowerCase());
      if (twin) throw new Conflict(`This to-do already exists: ${twin.id}`);
      const t = store.addTask({
        title: a.title,
        why: a.why,
        detail: a.detail,
        who: a.who,
        kind: a.who.toLowerCase() === "you" ? "hand" : "decide",
        plan: (from && m.planOf(from)) || "other",
        from,
        gates: a.gates,
        message: a.message ?? null,
        origin: "agent",
        run: r?.id ?? null,
      });
      return { id: t.id, status: "On the user's list" };
    }),
  );

  s.registerTool(
    "lines_update_todo",
    {
      title: "Change a to-do",
      description: "Improve a to-do, for example with a better message, or mark it done when you have evidence that it is.",
      inputSchema: {
        id: z.string().max(40),
        title: z.string().min(4).max(120).optional(),
        why: z.string().max(160).optional(),
        detail: z.string().max(6000).optional(),
        message: z.string().max(4000).optional(),
        gates: z.array(key).max(20).optional(),
        state: z.enum(["todo", "asked", "done"]).optional(),
      },
    },
    safe(({ id, ...p }: { id: string; gates?: string[] }) => {
      p.gates?.forEach(known);
      store.updateTask(id, Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)));
      return "Updated";
    }),
  );

  s.registerTool(
    "lines_plan",
    {
      title: "Set up a plan",
      description:
        "Changes how a plan looks in Lines and what belongs to it, at once. Without settings it only checks the plan. It reads the issues from GitHub first and answers with what is still missing there, such as sub-issues that aren't linked. What a plan contains and in which order comes from GitHub alone.",
      inputSchema: PlanInput.shape,
    },
    safe(async (a: z.infer<typeof PlanInput>) => checkPlan(store, await setUpPlan(store, look, a))),
  );

  s.registerTool(
    "lines_note",
    {
      title: "Leave a note",
      description: "A fact about a PR or issue that the user or another agent should know, or progress on long work.",
      inputSchema: {
        run,
        on: key.optional(),
        kind: z.enum(["progress", "finding", "warning"]).describe("warning: something that could go wrong if nobody reads this"),
        text: z.string().min(3).max(1200),
      },
    },
    safe((a: { run?: string; on?: string; kind: "progress" | "finding" | "warning"; text: string }) => {
      const r = theRun(a.run);
      if (r) alive(r);
      store.addNote({ run: r?.id ?? null, on: known(a.on) ?? r?.on ?? null, kind: a.kind, text: a.text });
      return "Saved";
    }),
  );

  s.registerTool(
    "lines_ask",
    {
      title: "Ask the user",
      description:
        "A choice only the user can make. They answer with one tap. After asking, end your turn: the answer arrives as a new message.",
      inputSchema: {
        run: z.string().max(40).describe("The run id from your brief"),
        question: z.string().min(5).max(800).describe("Must make sense alone, hours later"),
        options: z
          .array(z.string().min(1).max(80))
          .max(4)
          .default([])
          .describe("Short answers, your recommendation first. The user can also write their own."),
      },
    },
    safe((a: { run: string; question: string; options: string[] }) => {
      const r = store.getRun(a.run);
      alive(r);
      const q = store.ask(r, a.question, a.options);
      return {
        id: q.id,
        status: r.thread
          ? "Asked. End your turn now; the answer will arrive as a message here."
          : "Asked, but Lines doesn't know your thread yet. Check lines_answer later.",
      };
    }),
  );

  s.registerTool(
    "lines_answer",
    {
      title: "Read an answer",
      description: "Whether the user has answered a question. Only needed if the answer didn't arrive as a message.",
      inputSchema: { id: z.string().max(40) },
      annotations: { readOnlyHint: true },
    },
    safe(({ id }: { id: string }) => ({ answer: store.getQuestion(id).answer ?? null })),
  );

  s.registerTool(
    "lines_report",
    {
      title: "Report back",
      description:
        "The end of your work: what changed, what is left. Works without a run id too, if the user asked you directly in T3 Code.",
      inputSchema: {
        run,
        on: key.optional(),
        title: z.string().max(120).optional().describe("Only without a run id: what you worked on"),
        summary: z.string().min(10).max(2000),
        links: z.array(link).max(8).default([]),
        pr: key.optional().describe("The pull request you opened"),
        pushed: z
          .string()
          .regex(COMMIT_SHA, "Use the full commit SHA, as git rev-parse prints it")
          .optional()
          .describe(
            "The full SHA of the newest commit that you made and pushed to the pull request in this round. Leave it out if you pushed nothing, and never give somebody else's commit: Lines asks reviewers to look again because of it.",
          ),
        finished: z.boolean().default(false).describe("Only if Lines watches a pull request for you: stop watching, nothing is left to do"),
        failed: z.boolean().default(false).describe("You couldn't do it. The summary says why."),
      },
    },
    safe(
      (a: {
        run?: string;
        on?: string;
        title?: string;
        summary: string;
        links: z.infer<typeof link>[];
        pr?: string;
        pushed?: string;
        finished: boolean;
        failed: boolean;
      }) => {
        let r = theRun(a.run);
        if (r) alive(r);
        else {
          const on = known(a.on);
          r = store.addRun({
            kind: "custom",
            on,
            title: a.title ?? (on ? (store.model().title(on) ?? on) : "Work from T3 Code"),
            brief: "",
            state: "working",
          });
        }
        const wrote = r.kind === "review" ? null : (a.pr ?? a.links.map((l) => pullIn(l.url)).find((x) => x !== null));
        const done = store.report(r.id, {
          summary: a.summary,
          links: a.links,
          failed: a.failed,
          finished: a.finished,
          pr: wrote ?? null,
          pushed: a.pushed,
        });
        poke();
        return done.state === "watching"
          ? "The user has your report. End your turn: Lines writes to you here when something happens on the pull request."
          : "The user has your report";
      },
    ),
  );
  return s;
}

/** Every request gets its own server: nothing to clean up, and any replica can answer. */
export async function handleMcp(store: Store, req: Request, hooks: Hooks): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await build(store, hooks).connect(transport);
  return transport.handleRequest(req);
}
