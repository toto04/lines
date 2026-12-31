/** What isn't over stays, however much has happened since. Only what is over is limited. */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server/app";
import { follow, followTick } from "../src/server/follow";
import { Store } from "../src/server/store";
import { rabbitTick } from "../src/server/sync";
import type { Note, Question, Run, Task } from "../src/shared/types";
import { dispatcher, issue, pull, signedIn, store } from "./helpers";

/** Past every limit there is. */
const MANY = 700;
const T0 = Date.now() - 30 * 864e5;
/** Records are written as an older version left them, `n` minutes after the first. */
const at = (n: number) => new Date(T0 + n * 60_000).toISOString();
const run = (id: string, n: number, o: Partial<Run> = {}): Run => ({
  id,
  kind: "custom",
  on: null,
  title: id,
  brief: "x",
  state: "reported",
  notBefore: null,
  thread: null,
  link: null,
  waiting: false,
  pr: null,
  follow: null,
  summary: "Done.",
  links: [],
  error: null,
  seen: true,
  created: at(n),
  updated: at(n),
  ...o,
});
const task = (id: string, n: number, o: Partial<Task> = {}): Task => ({
  id,
  title: id,
  why: "",
  detail: "",
  assignee: "me",
  asks: null,
  by: "me",
  plan: "other",
  from: null,
  gates: [],
  message: null,
  state: "done",
  origin: "agent",
  run: null,
  created: at(n),
  updated: at(n),
  ...o,
});
const question = (id: string, n: number, o: Partial<Question> = {}): Question => ({
  id,
  run: "other",
  on: null,
  text: id,
  options: [],
  answer: "Yes",
  created: at(n),
  ...o,
});
const note = (id: string, n: number, o: Partial<Note> = {}): Note => ({
  id,
  run: null,
  on: null,
  kind: "finding",
  text: id,
  created: at(n),
  ...o,
});
type Doc = { id: string; created: string };
/** They belong to the first person, if the table says whose they are. */
const write = (db: Database, table: string, ...docs: Doc[]) => {
  const owned = !!db.query("SELECT 1 FROM pragma_table_info(?) WHERE name='owner'").get(table);
  const sql = owned
    ? `INSERT INTO ${table}(id,created,json,owner) SELECT ?,?,?,id FROM users ORDER BY created LIMIT 1`
    : `INSERT INTO ${table}(id,created,json) VALUES(?,?,?)`;
  db.transaction(() => {
    for (const d of docs) db.query(sql).run(d.id, d.created, JSON.stringify(d));
  })();
};
const later = <T>(make: (id: string, n: number) => T, n = MANY) => Array.from({ length: n }, (_, i) => make(`new${i}`, 1000 + i));
const ids = (l: { id: string }[]) => l.map((x) => x.id);

const app = (s: Store) => {
  const handle = createApp({
    store: s,
    auth: signedIn(s, (r) => (/dispatch|mcp/.test(r.url) ? "agent" : "user")),
    poke: () => {},
    look: async () => {},
    dist: "/no",
    webhookSecret: "",
    pollMs: 0,
  });
  return async (method: string, path: string, body?: unknown) => {
    const res = await handle(
      new Request(`http://x/${path === "mcp" ? "" : "api/"}${path}`, {
        method,
        headers: { "x-lines": "1", "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
    return {
      status: res.status,
      body: (await res.json()) as {
        jobs: { id: string; type: string; run: string; thread: string }[];
        watch: { run: string }[];
        result: { isError?: boolean };
      },
    };
  };
};

/** An agent adds a to-do. */
async function todo(s: Store, title: string) {
  const params = { name: "lines_todo", arguments: { title, why: "" } };
  const { body } = await app(s)("POST", "mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params });
  return body.result;
}

describe("an old run that isn't over", () => {
  test("is still dispatched, watched and in the world", async () => {
    const s = store(issue("web#1"), issue("web#2"));
    write(
      s.db,
      "runs",
      run("waits", 0, { kind: "work", on: "web#1", state: "queued" }),
      run("works", 1, { kind: "work", on: "web#2", state: "working", thread: "th" }),
      ...later(run),
    );
    expect(ids(s.first.activeRuns()).sort()).toEqual(["waits", "works"]);
    expect(ids(s.first.world().runs)).toContain("works");
    const { body } = await app(s)("GET", "dispatch/poll?v=3");
    expect(body.jobs.map((j) => j.run)).toEqual(["waits"]);
    expect(body.watch.map((w) => w.run)).toEqual(["works"]);
  });
  test("keeps a second agent away from its issue and its pull request", async () => {
    const s = store(issue("web#1"), pull("web#2", { author: "anna" }));
    write(
      s.db,
      "runs",
      run("works", 0, { kind: "work", on: "web#1", state: "working", thread: "a" }),
      run("reviews", 1, { kind: "review", on: "web#2", pr: "web#2", state: "watching", thread: "b", follow: follow("reviewer") }),
      ...later(run),
    );
    const call = app(s);
    expect((await call("POST", "runs", { kind: "work", on: "web#1" })).status).toBe(409);
    expect((await call("POST", "runs", { kind: "review", on: "web#2" })).status).toBe(409);
  });
});

describe("what is over", () => {
  test("stays if an open issue or pull request depends on it", () => {
    const s = store(issue("web#1", { assignees: ["me"] }), pull("web#2", { author: "me" }), issue("web#3", { open: false }));
    write(
      s.db,
      "runs",
      run("first", 0, { kind: "work", on: "web#1", state: "failed", thread: "a" }),
      run("gaveBack", 1, { kind: "work", on: "web#1", state: "cancelled", thread: "b" }),
      run("wrote", 2, { kind: "work", on: "web#3", pr: "web#2", thread: "c" }),
      run("asked", 3, { kind: "ask-review", on: "web#2", brief: "anna" }),
      run("closed", 4, { kind: "work", on: "web#3" }),
      ...later(run),
    );
    const m = s.first.model();
    expect(ids(m.w.runs.slice(-4))).toEqual(["asked", "wrote", "gaveBack", "first"]);
    expect(m.gaveBack("web#1")?.id).toBe("gaveBack");
    expect(m.board().todo.find((d) => d.key === "web#1")).toMatchObject({ verb: "Still yours?" });
  });
  test("stays with the to-do that it prepared, until that is done", () => {
    const s = store();
    write(s.db, "tasks", task("choose", 0, { state: "todo" }));
    write(s.db, "runs", run("prepared", 0, { kind: "prepare", on: "task:choose" }), ...later(run));
    expect(ids(s.first.model().runsOn("task:choose"))).toEqual(["prepared"]);
    s.first.updateTask("choose", { state: "done" });
    expect(s.first.model().runsOn("task:choose")).toEqual([]);
  });
  test("is limited, and the limit doesn't count what isn't", () => {
    const s = store();
    write(s.db, "runs", ...later((id, n) => run(id, n, n % 2 ? { state: "working" } : {})));
    write(s.db, "tasks", ...later(task));
    write(s.db, "questions", ...later(question));
    write(s.db, "notes", ...later(note));
    const w = s.first.world();
    expect(w.runs.filter((r) => r.state === "working")).toHaveLength(MANY / 2);
    expect(w.runs.filter((r) => r.state === "reported")).toHaveLength(100);
    expect([w.tasks.length, w.questions.length, w.notes.length]).toEqual([500, 200, 300]);
    for (const l of [w.runs, w.tasks, w.questions, w.notes]) {
      expect(l[0]?.id).toBe(`new${MANY - 1}`);
      expect(l.map((x) => x.created)).toEqual(l.map((x) => x.created).sort((a, b) => (a < b ? 1 : -1)));
    }
  });
  test("notes of an unrelated completed run count toward the history limit", () => {
    const s = store();
    write(s.db, "runs", run("done", 0));
    write(s.db, "notes", ...later((id, n) => note(id, n, { run: "done" })));
    expect(s.first.world().notes).toHaveLength(300);
  });
  test("CodeRabbit commands from the same moment go out in the order they were asked for", () => {
    const s = store(pull("web#1", {}), pull("web#2", {}));
    const waits = (id: string, on: string) => run(id, 1, { kind: "rabbit-trigger", on, state: "scheduled" });
    write(s.db, "runs", waits("first", "web#1"), waits("second", "web#2"));
    rabbitTick(s.first);
    expect([s.first.getRun("first").state, s.first.getRun("second").state]).toEqual(["queued", "scheduled"]);
  });
  test("an open PR doesn't get a second request for the same review after a long history", () => {
    const s = store(
      pull("web#2", {
        author: "me",
        committed: at(4),
        reviews: [
          {
            author: { login: "anna" },
            state: "CHANGES_REQUESTED",
            submittedAt: at(1),
            url: "https://github.com/review",
            commit: { oid: "old" },
          },
        ],
      }),
    );
    s.setTeam(["anna"]);
    dispatcher(s, "5");
    // The agent has to name the commit it pushed: without that, nobody is asked anyway.
    const pushed = { sha: s.first.model().pull("web#2")?.head ?? "", from: at(3), until: at(5) };
    s.sync.at = new Date().toISOString();
    write(
      s.db,
      "runs",
      run("wrote", 2, { kind: "look-after", pr: "web#2", ended: at(5), pushed }),
      run("asked", 6, { kind: "ask-review", on: "web#2", brief: "anna" }),
      ...later(run).slice(1),
      // Older code could drop the request even when it still knew about the agent's work.
      run("other-fix", 1000, { kind: "look-after", pr: "web#2", ended: at(5), pushed }),
    );
    expect(
      s.first
        .model()
        .board()
        .todo.find((d) => d.key === "web#2")?.verb,
    ).toBe("Ask again");
    followTick(s.first);
    expect(s.first.activeRuns()).toEqual([]);
    s.db.query("DELETE FROM runs WHERE id=?").run("asked");
    followTick(s.first);
    expect(s.first.activeRuns()).toMatchObject([{ kind: "ask-review", on: "web#2", brief: "anna" }]);
  });
  test("isn't read again each time somebody asks who is active", () => {
    const s = store();
    write(s.db, "runs", run("works", 0, { state: "working" }), ...later(run));
    const parse = spyOn(JSON, "parse");
    try {
      s.first.activeRuns();
      expect(parse).toHaveBeenCalledTimes(1);
      parse.mockClear();
      // Nothing here is about a pull request or an issue, so the tick has only the run that works to look at.
      followTick(s.first);
      expect(parse.mock.calls.filter(([j]) => String(j).includes('"new0"'))).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });
});

test("a box that asks for work doesn't go through what others have done", () => {
  const s = store();
  const mine = s.first;
  const other = s.addUser("anna");
  const add = s.db.query("INSERT INTO runs(id,owner,created,json) VALUES(?,?,?,?)");
  s.db.transaction(() => {
    for (const r of [run("mine", 0), ...later(run)]) add.run(r.id, r.id === "mine" ? mine.id : other.id, r.created, JSON.stringify(r));
  })();
  // Also once SQLite has counted, and knows that nearly everything is Anna's.
  for (const counted of [false, true]) {
    if (counted) s.db.run("ANALYZE");
    const query = spyOn(s.db, "query");
    mine.withoutThread();
    mine.uncertainCommands();
    mine.outbox();
    const asked = [...new Set(query.mock.calls.map(([sql]) => sql))];
    query.mockRestore();
    const plan = asked.map((sql) => (s.db.query(`EXPLAIN QUERY PLAN ${sql}`).all("1", "[]") as { detail: string }[]).map((r) => r.detail));
    expect(plan).toHaveLength(3);
    for (const [n, index] of ["outbox_created", "runs_no_thread", "runs_unsure"].entries()) {
      expect(plan[n]).toContainEqual(expect.stringMatching(new RegExp(`^SEARCH \\w+ USING (COVERING )?INDEX ${index} \\(owner=\\?`)));
      expect(plan[n]?.filter((d) => /^SCAN (runs|outbox)/.test(d))).toEqual([]);
    }
  }
});

test("SQLite finds what is open by its index, without going through the rest", () => {
  const s = store(pull("web#1", { state: "MERGED" }));
  write(s.db, "runs", run("done", 0, { pr: "web#1", thread: "th" }), ...later(run));
  const query = spyOn(s.db, "query");
  s.first.activeRuns();
  s.first.world();
  s.first.unsettled();
  s.first.hasQuestion("done");
  const asked = [...new Set(query.mock.calls.map(([sql]) => sql))].filter((sql) =>
    /(?:FROM|SCAN) (?:tasks|runs|questions|notes)\b/.test(sql),
  );
  query.mockRestore();
  const plan = asked
    .flatMap((sql) => {
      const last = Math.max(1, ...[...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
      return s.db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(sql.includes("?") ? Array(last).fill("[]") : []));
    })
    .map((r) => (r as { detail: string }).detail);
  for (const how of [
    "SCAN tasks USING INDEX tasks_open",
    "SCAN tasks USING INDEX tasks_over",
    "SEARCH runs USING INDEX runs_active (owner=?)",
    "SEARCH runs USING INDEX runs_inactive (owner=?)",
    "SCAN questions USING INDEX questions_unanswered_run",
    "SEARCH questions USING INDEX questions_answered (owner=?)",
    "SEARCH notes USING COVERING INDEX notes_created (owner=?)",
  ])
    expect(plan).toContain(how);
  for (const t of ["tasks", "runs", "questions", "notes"]) expect(plan).not.toContain(`SCAN ${t}`);
  for (const index of ["runs_on", "runs_pr", "runs_thread", "runs_unsettled_target", "notes_on", "notes_run", "questions_unanswered_run"])
    expect(plan.some((detail) => detail.includes(`USING INDEX ${index} (`))).toBe(true);
});

describe("the oldest", () => {
  test("to-do is still to do, holds up its issue, and isn't added twice", async () => {
    const s = store(issue("web#1"));
    write(
      s.db,
      "tasks",
      task("decide", 0, { state: "todo", gates: ["web#1"] }),
      task("asked", 1, { state: "asked", asks: "anna" }),
      ...later(task),
    );
    const m = s.first.model();
    expect(m.board().todo.map((d) => d.key)).toEqual(["task:decide"]);
    expect(m.board().wait.map((d) => d.key)).toEqual(["task:asked"]);
    expect(m.issue("web#1") && m.state(m.issue("web#1") as never)).toBe("blocked");
    expect((await todo(s, "decide")).isError).toBe(true);
    expect((await todo(s, "Something else")).isError).toBeUndefined();
    s.db.run("DELETE FROM tasks WHERE json_extract(json,'$.title')='Something else'");
    expect((await app(s)("POST", "tasks/decide", { state: "done" })).status).toBe(200);
    expect(s.first.model().board().todo).toEqual([]);
  });
  test("question is shown, and its run goes on only when all of its questions have an answer", async () => {
    const s = store();
    write(s.db, "runs", run("asks", 0, { state: "question", thread: "th" }), ...later(run));
    write(
      s.db,
      "questions",
      question("one", 0, { run: "asks", answer: null }),
      question("two", 1, { run: "asks", answer: null }),
      ...later(question),
    );
    expect(s.first.model().board().todo).toMatchObject([{ key: "run:asks", why: "two" }]);
    await app(s)("POST", "questions/two/answer", { text: "Yes" });
    expect(s.first.getRun("asks").state).toBe("question");
    expect(s.first.model().board().todo).toMatchObject([{ key: "run:asks", why: "one" }]);
    await app(s)("POST", "questions/one/answer", { text: "Yes" });
    expect(s.first.getRun("asks").state).toBe("working");
  });
  test("question is taken back with its run", () => {
    const s = store();
    write(s.db, "runs", run("asks", 0, { state: "question" }));
    write(s.db, "questions", question("one", 0, { run: "asks", answer: null }), ...later(question));
    s.first.cancelRun("asks");
    expect(s.first.getQuestion("one").answer).toBe("(cancelled)");
  });
  test("question and its run are still actionable if the run has since reported", async () => {
    const s = store();
    const r = s.first.addRun({ kind: "custom", on: null, title: "Task", brief: "x", state: "working", thread: "th", created: at(0) });
    const q = s.first.ask(r, "Which option?", []);
    s.first.report(r.id, { summary: "Unrelated report" });
    write(s.db, "runs", ...later(run));
    expect(s.first.activeRuns()).toEqual([]);
    expect(s.first.model().board().todo).toMatchObject([{ key: `run:${r.id}`, why: "Which option?" }]);
    expect((await app(s)("POST", `questions/${q.id}/answer`, { text: "Yes" })).status).toBe(200);
    expect(s.first.model().board().todo).toEqual([]);
  });
  test("an unanswered question left by an older cancellation stays off the board", () => {
    const s = store();
    write(s.db, "runs", run("cancelled", MANY + 1001, { state: "cancelled" }), ...later(run));
    write(s.db, "questions", question("one", 0, { run: "cancelled", answer: null }), ...later(question));
    expect(s.first.world().questions.some((q) => q.id === "one")).toBe(true);
    expect(s.first.model().board().todo).toEqual([]);
  });
  test("note stays with what is open and with the agent that works", () => {
    const s = store(issue("web#1"), issue("web#2", { open: false }));
    write(s.db, "runs", run("works", 0, { state: "working" }), ...later(run));
    write(
      s.db,
      "notes",
      note("open", 0, { on: "web#1" }),
      note("closed", 1, { on: "web#2" }),
      note("progress", 2, { run: "works" }),
      ...later(note),
    );
    expect(ids(s.first.world().notes.slice(300))).toEqual(["progress", "open"]);
  });
  test("job for Naydra goes out first, and none is left behind", () => {
    const s = store();
    const job = (id: string, n: number) => ({ id, run: "r", thread: "th", type: "say", text: id, created: at(n) });
    write(s.db, "outbox", job("oldest", 0), ...later(job));
    expect(s.first.outbox()).toHaveLength(MANY + 1);
    expect(s.first.outbox()[0]?.id).toBe("oldest");
  });
  test("poll discards old answers to cancelled runs and wakes for long-closed PRs", async () => {
    const old = new Date(Date.now() - 90 * 864e5).toISOString();
    const s = store(pull("web#1", { state: "MERGED", merged: old }), pull("web#2"));
    write(
      s.db,
      "runs",
      run("cancelled", 0, { state: "cancelled", thread: "a" }),
      run("merged", 1, { pr: "web#1", state: "working", thread: "b" }),
      run("done", 2, { pr: "web#2", thread: "c" }),
    );
    // Each for its own thread: one thread gets one message at a time.
    const job = (id: string, n: number, patch = {}) => ({ id, run: "done", thread: id, type: "say", text: id, created: at(n), ...patch });
    write(
      s.db,
      "outbox",
      job("old-answer", 0, { run: "cancelled", thread: "a" }),
      job("old-wake", 1, { run: "merged", thread: "b", type: "wake" }),
      job("superseded-wake", 2, { type: "wake" }),
      job("first", 3),
      job("second", 3),
      ...later(job),
    );
    const { body } = await app(s)("GET", "dispatch/poll?v=3");
    expect(body.jobs.filter((j) => j.type !== "settle").map((j) => j.id)).toEqual(["first", "second", ...ids(later(job))]);
    expect(s.first.getRun("merged").state).toBe("reported");
    expect(s.first.outbox().map((j) => j.id)).not.toContain("old-answer");
  });
});

describe("an old run whose agent is done", () => {
  test("still finds the pull request from its branch", () => {
    const s = store(pull("web#5", { author: "me", branch: "lines/slow" }));
    s.sync.at = new Date().toISOString();
    write(s.db, "runs", run("slow", 0, { kind: "work", thread: "th", follow: follow("author") }), ...later(run));
    followTick(s.first);
    expect(s.first.getRun("slow")).toMatchObject({ pr: "web#5", state: "watching" });
  });
  test("still has its thread settled when its issue is closed, and brought back by a new message", () => {
    const s = store(issue("web#1"), pull("web#2", { author: "me" }));
    write(
      s.db,
      "runs",
      run("done", 0, { kind: "work", on: "web#1", thread: "a" }),
      run("wrote", 1, { kind: "work", pr: "web#2", thread: "b", settled: at(2) }),
      run("looks", 2, { kind: "look-after", on: "web#2", pr: "web#2", thread: "b", state: "watching", follow: follow("author") }),
      ...later(run),
    );
    followTick(s.first);
    expect(s.first.outbox()).toEqual([]);
    s.saveRaw([issue("web#1", { open: false })]);
    followTick(s.first);
    followTick(s.first);
    expect(s.first.outbox()).toMatchObject([{ type: "settle", thread: "a" }]);
    expect(s.first.getRun("done").settled).toBeTruthy();
    s.first.wake("looks", follow("author"), "News.");
    expect(s.first.getRun("wrote").settled).toBeNull();
  });
  test("old closed work drains three threads per poll and leaves open, active and unknown work alone", async () => {
    const old = new Date(Date.now() - 90 * 864e5).toISOString();
    const s = store(pull("web#1", { state: "MERGED", merged: old }), issue("web#2"), pull("web#3", { state: "CLOSED" }));
    const threads = Array.from({ length: 10 }, (_, n) => `closed-${n}`);
    write(
      s.db,
      "runs",
      ...threads.map((thread, n) => run(thread, n, { pr: "web#1", thread })),
      run("maybe-closed", 10, { pr: "web#3", thread: "open" }),
      run("open-issue", 11, { on: "web#2", thread: "open" }),
      run("previous", 12, { pr: "web#3", thread: "active" }),
      run("working", 13, { thread: "active", state: "working" }),
      run("outdated", 14, { pr: "web#3", thread: "unknown" }),
      run("missing", 15, { pr: "web#4", thread: "unknown" }),
      run("unanswered", 16, { pr: "web#3", thread: "asking" }),
      ...later(run),
    );
    write(s.db, "questions", question("ask", 16, { run: "unanswered", answer: null }), ...later(question));
    const call = app(s);
    const settled: string[] = [];
    for (const size of [3, 3, 3, 1, 0]) {
      const { body } = await call("GET", "dispatch/poll?v=3");
      expect(body.jobs).toHaveLength(size);
      for (const job of body.jobs) {
        expect(job.type).toBe("settle");
        settled.push(job.thread);
        await call("POST", "dispatch/sent", { id: job.id });
      }
    }
    expect(settled.sort()).toEqual(threads);
    expect(s.first.outbox()).toEqual([]);
  });
  test("a pending settlement is withdrawn when work reopens and can be queued again after closure", async () => {
    const s = store(pull("web#1", { state: "CLOSED" }));
    write(s.db, "runs", run("done", 0, { thread: "th", pr: "web#1" }), ...later(run));
    const call = app(s);
    expect((await call("GET", "dispatch/poll?v=2")).body.jobs).toEqual([]);
    expect(s.first.outbox()).toMatchObject([{ type: "settle", thread: "th" }]);
    s.saveRaw([pull("web#1")]);
    expect((await call("GET", "dispatch/poll?v=3")).body.jobs).toEqual([]);
    expect(s.first.outbox()).toEqual([]);
    s.saveRaw([pull("web#1", { state: "CLOSED" })]);
    expect((await call("GET", "dispatch/poll?v=3")).body.jobs).toMatchObject([{ type: "settle", thread: "th" }]);
  });
  test("an approval that is taken back before the box heard of it keeps the thread", async () => {
    const said = (state: string) =>
      pull("web#1", { author: "anna", reviews: [{ author: { login: "me" }, state, submittedAt: at(5), url: "", commit: { oid: "c1" } }] });
    const s = store(said("APPROVED"));
    write(s.db, "runs", run("done", 0, { kind: "review", thread: "th", pr: "web#1" }), ...later(run));
    const call = app(s);
    expect((await call("GET", "dispatch/poll?v=2")).body.jobs).toEqual([]);
    expect(s.first.outbox()).toMatchObject([{ type: "settle", thread: "th" }]);
    s.saveRaw([said("DISMISSED")]);
    expect((await call("GET", "dispatch/poll?v=3")).body.jobs).toEqual([]);
    expect(s.first.outbox()).toEqual([]);
    expect(s.first.getRun("done").settled).toBeNull();
  });
  test("an already settled thread isn't sent again when an older run missed its marker", async () => {
    const s = store(pull("web#1", { state: "CLOSED" }));
    write(
      s.db,
      "runs",
      run("first", 0, { thread: "th", pr: "web#1" }),
      ...later(run),
      run("last", 2000, { thread: "th", pr: "web#1", settled: at(2001) }),
    );
    // The old server marked only the newer run. The user may since have brought the thread back in T3 Code.
    expect((await app(s)("GET", "dispatch/poll?v=3")).body.jobs).toEqual([]);
    expect(s.first.getRun("first").settled).toBe(at(2001));
    expect(s.first.unsettled()).toEqual([]);
  });
});

describe("a database from before", () => {
  const dir = mkdtempSync(join(tmpdir(), "lines-history-"));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  test("needs nothing but the new version", () => {
    const path = join(dir, "lines.db");
    const old = new Database(path, { create: true });
    for (const t of ["tasks", "runs", "questions", "notes", "outbox"])
      old.run(`CREATE TABLE ${t}(id TEXT PRIMARY KEY, created TEXT NOT NULL, json TEXT NOT NULL)`);
    write(
      old,
      "runs",
      run("works", 0, { state: "working", kind: "work", on: "web#1" }),
      run("missing-state", 1, { state: undefined }),
      ...later(run),
    );
    write(old, "tasks", task("decide", 0, { state: undefined }), ...later(task));
    write(old, "questions", question("one", 0, { run: "works", answer: undefined }), ...later(question));
    old.close();
    // Twice, because the second start finds what the first one added.
    for (let i = 0; i < 2; i++) {
      const s = new Store(path, { me: "me" });
      const w = s.first.world();
      expect(ids(s.first.activeRuns())).toEqual(["works"]);
      expect(ids(w.runs)).not.toContain("missing-state");
      expect(ids(w.tasks.filter((t) => t.state !== "done"))).toEqual(["decide"]);
      expect(ids(w.questions.filter((q) => !q.answer))).toEqual(["one"]);
      s.db.close();
    }
  });
});
