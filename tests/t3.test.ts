import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { message } from "../src/dispatcher/dispatch";
import { Refused } from "../src/dispatcher/outcome";
import { exec, T3 } from "../src/dispatcher/t3";

const root = mkdtempSync(join(tmpdir(), "lines-"));
/** "tools" has the name of one of our repos, but it is somebody else's. */
const ORIGIN: Record<string, string> = {
  web: "git@github.com:Acme/web.git\n",
  docs: "https://github.com/acme/docs\n",
  tools: "https://github.com/NotAcme/tools.git\n",
};
for (const r of Object.keys(ORIGIN)) mkdirSync(join(root, r, ".git"), { recursive: true });
afterAll(() => rmSync(root, { recursive: true }));

const calls: { cmd: string; stdin?: string }[] = [];
const t3 = new T3({
  org: "Acme",
  roots: [root],
  scratch: "/scratch",
  exec: async (cmd, stdin) => {
    const c = cmd.join(" ");
    if (c.includes("remote get-url")) return ORIGIN[cmd[2]?.split("/").at(-1) ?? ""] ?? "";
    calls.push({ cmd: c, stdin });
    if (c.includes("thread list")) {
      if (c.includes("docs")) throw new Error("No T3 Code project matches that path");
      return "[]";
    }
    if (c.includes("thread start")) return JSON.stringify({ threadId: "th1" });
    if (c.includes("thread show"))
      return JSON.stringify({
        thread: { status: "completed", activeRunId: null, pendingRequestCount: 0, link: "https://app.t3.codes/threads/e/th1" },
        messages: [
          { role: "assistant", text: "first" },
          { role: "user", text: "you" },
          { role: "assistant", text: "last" },
        ],
      });
    return "";
  },
});

test("starts threads in a worktree from the fetched default branch", async () => {
  expect(await t3.launch({ title: "T", message: "-M", repo: "web", base: "dev", run: "r1" })).toBe("th1");
  expect(calls.slice(-2)).toEqual([
    { cmd: `git -C ${root}/web fetch --quiet origin dev`, stdin: undefined },
    { cmd: `t3 thread start --title T --json --worktree origin/dev --branch lines/r1 ${root}/web -`, stdin: "-M" },
  ]);
});
test("runs without a repo go to the scratch project", async () => {
  await t3.launch({ title: "T", message: "M", run: "r2" });
  expect(calls.at(-1)?.cmd).toBe("t3 thread start --title T --json /scratch -");
});
test("says what to do when T3 Code doesn't know the repo", async () => {
  expect(t3.launch({ title: "T", message: "M", repo: "docs", run: "r3" })).rejects.toThrow(`Add ${root}/docs as a project`);
  expect(t3.launch({ title: "T", message: "M", repo: "nope", run: "r4" })).rejects.toThrow("Clone Acme/nope");
  expect(t3.launch({ title: "T", message: "M", repo: "tools", run: "r5" })).rejects.toThrow("Clone Acme/tools");
});
test("finds the thread of a run by its first message, not by its title alone", async () => {
  const brief = (run: string) => message({ type: "launch", id: run, run, text: "Do it" });
  const says: Record<string, { role: string; text: string }[]> = {
    other: [{ role: "user", text: brief("r2") }],
    child: [{ role: "user", text: brief("r1") }],
    old: [{ role: "user", text: brief("r1") }],
    quotes: [
      { role: "assistant", text: brief("r1") },
      { role: "user", text: "What is Run id: r1 about?" },
    ],
    pasted: [
      { role: "user", text: "Another task" },
      { role: "user", text: brief("r1") },
    ],
    renamed: [{ role: "user", text: "Unrelated task" }],
    mine: [
      { role: "user", text: brief("r1") },
      { role: "assistant", text: "Which colour?" },
    ],
  };
  const t = { title: "Lines: T", createdAt: "2026-01-02T10:01:00Z", parentThreadId: null };
  const looked: string[] = [];
  const threads = (list: object[]) =>
    new T3({
      org: "Acme",
      roots: [root],
      scratch: "/scratch",
      exec: async (cmd) => {
        if (cmd[0] === "git") return ORIGIN.web ?? "";
        if (cmd[2] === "list") return JSON.stringify(list);
        looked.push(cmd[3] as string);
        return JSON.stringify({ thread: {}, messages: says[cmd[3] as string] });
      },
    });
  const list = [
    { ...t, threadId: "renamed", title: "Something else" },
    { ...t, threadId: "child", parentThreadId: "mine" },
    { ...t, threadId: "other" },
    { ...t, threadId: "quotes" },
    { ...t, threadId: "pasted" },
    { ...t, threadId: "mine" },
    { ...t, threadId: "old", createdAt: "2026-01-01T10:00:00Z" },
  ];
  const run = { title: "Lines: T", run: "r1", created: "2026-01-02T10:00:00Z" };
  expect(await threads(list).find(run)).toBe("mine");
  expect(await threads(list).find({ ...run, repo: "web" })).toBe("mine");
  expect(await threads(list.filter((x) => x.threadId !== "mine")).find(run)).toBeNull();
  expect(new Set(looked)).toEqual(new Set(["other", "quotes", "pasted", "mine", "renamed"]));
  says.renamed = [{ role: "user", text: brief("r1") }];
  const renamed = [{ ...t, threadId: "renamed", title: "Something else" }];
  expect(await threads(renamed).find(run)).toBe("renamed");
  expect(await threads(renamed).find({ ...run, repo: "web" })).toBe("renamed");
});
test("settles, and says when this T3 Code can't yet", async () => {
  expect(await t3.settle("th1")).toBe(true);
  expect(calls.at(-1)?.cmd).toBe("t3 thread settle th1");
  const says = (text: string) =>
    new T3({
      org: "Acme",
      exec: async () => {
        throw new Error(text);
      },
    });
  expect(await says('SUBCOMMANDS\n  list\n\nERROR\n  Unknown subcommand "settle" for "t3 thread"').settle("th1")).toBe(false);
  expect(says("The thread was not found.").settle("th1")).rejects.toThrow("not found");
});
test("an error is the end of what a command prints, because T3 Code puts its help first", async () => {
  expect(exec(["sh", "-c", `head -c 3000 /dev/zero | tr '\\0' x >&2; echo 'Unknown subcommand' >&2; exit 1`])).rejects.toThrow(
    "Unknown subcommand",
  );
});
test("knows a refused start from one that may have happened", async () => {
  const start = (text: string) =>
    new T3({
      org: "Acme",
      scratch: "/scratch",
      exec: async () => {
        throw new Error(text);
      },
    }).launch({ title: "T", message: "M", run: "r1" });
  expect(start("The server refused this: no such model")).rejects.toBeInstanceOf(Refused);
  expect(start("Could not reach the T3 Code server")).rejects.not.toBeInstanceOf(Refused);
});
test("reads the last thing the agent said", async () => {
  expect(await t3.status("th1")).toEqual({
    running: false,
    waiting: false,
    failed: false,
    last: "last",
    link: "https://app.t3.codes/threads/e/th1",
  });
});
