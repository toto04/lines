import { afterAll, describe, expect, test } from "bun:test";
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
test("knows which repos an agent can be sent to", async () => {
  expect(await t3.repos()).toEqual({ ready: [join(root, "web")], unknown: [join(root, "docs")] });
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

describe("a repo's clone", () => {
  /** Which of these folders a launch picks. T3 Code knows all of them, or only `known`. */
  const picks = async (origins: Record<string, string>, known = Object.keys(origins)) => {
    const home = mkdtempSync(join(tmpdir(), "lines-"));
    for (const d of Object.keys(origins)) mkdirSync(join(home, d, "web", ".git"), { recursive: true });
    const asked: string[] = [];
    const t = new T3({
      org: "Acme",
      roots: Object.keys(origins).map((d) => join(home, d)),
      exec: async (cmd) => {
        const at = (cmd.find((c) => c.startsWith(home)) ?? "").split("/").at(-2) ?? "";
        if (cmd[0] === "ssh") {
          asked.push(cmd.at(-1) ?? "");
          return `user git\nhostname ${cmd.at(-1) === "work" ? "github.com" : cmd.at(-1)}\nport 22\n`;
        }
        if (cmd.includes("get-url")) return `${origins[at]}\n`;
        if (cmd[2] === "list" && !known.includes(at)) throw new Error("No T3 Code project matches that path");
        if (cmd[2] === "list") return "[]";
        return cmd[2] === "start" ? JSON.stringify({ threadId: at }) : "";
      },
    });
    const id = await t.launch({ title: "T", message: "M", repo: "web", run: "r1" }).catch((e: Error) => e.message);
    rmSync(home, { recursive: true });
    return { id, asked };
  };
  test("is only one from GitHub, in every way git writes its address", async () => {
    for (const url of [
      "https://github.com/Acme/web",
      "https://github.com/acme/web.git",
      "https://me:token@github.com/Acme/web.git",
      "git@github.com:Acme/web.git",
      "ssh://git@github.com/Acme/web.git",
      "ssh://git@ssh.github.com:443/Acme/web.git",
      "work:Acme/web.git",
      "git@work:Acme/web",
    ])
      expect([url, (await picks({ a: url })).id]).toEqual([url, "a"]);
    for (const url of [
      "https://git.example.test/Acme/web.git",
      "https://github.com@git.example.test/Acme/web.git",
      "https://work/Acme/web.git",
      "git@git.example.test:Acme/web.git",
      "https://github.com/Other/Acme/web",
      "https://github.com/NotAcme/web",
      "http://github.com/Acme/web",
      "github.com/Acme/web",
      "/srv/Acme/web",
      "-oProxyCommand=x:Acme/web",
    ])
      expect([url, (await picks({ a: url })).id]).toEqual([url, expect.stringContaining("Clone Acme/web")]);
  });
  test("comes before one from another server, whatever the order of the folders", async () => {
    expect((await picks({ a: "https://git.example.test/Acme/web.git", b: "git@github.com:Acme/web.git" })).id).toBe("b");
  });
  test("asks SSH only for names that it can know", async () => {
    expect((await picks({ a: "git@github.com:Acme/web.git", b: "git@work:Acme/web.git" }, ["b"])).asked).toEqual(["work"]);
    expect((await picks({ a: "https://work/Acme/web.git" })).asked).toEqual([]);
  });
});
describe("a thread that has started already", () => {
  const home = mkdtempSync(join(tmpdir(), "lines-"));
  for (const d of ["a", "b", "c"]) mkdirSync(join(home, d, "web", ".git"), { recursive: true });
  afterAll(() => rmSync(home, { recursive: true }));
  const find = (lists: Record<string, string[] | Error>) =>
    new T3({
      org: "Acme",
      roots: ["a", "b", "c"].map((d) => join(home, d)),
      exec: async (cmd) => {
        const at = (cmd.find((c) => c.startsWith(home)) ?? "").split("/").at(-2) ?? "";
        if (cmd[0] === "git") return at === "c" ? "https://github.com/me/web" : "https://github.com/Acme/web";
        if (cmd[2] === "show") {
          const text = message({ type: "launch", id: "r1", run: cmd[3] === "mine" ? "r1" : "r2", text: "Do it" });
          return JSON.stringify({ thread: {}, messages: [{ role: "user", text }] });
        }
        const l = lists[at];
        if (!l) throw new Error("No T3 Code project matches that path");
        if (l instanceof Error) throw l;
        return JSON.stringify(l.map((threadId) => ({ threadId, title: "T", createdAt: "2026-01-02T10:00:00Z" })));
      },
    }).find({ title: "T", repo: "web", run: "r1", created: "2026-01-02T10:00:00Z" });
  test("is found in any clone, also one where nothing would start now", async () => {
    expect(await find({ a: ["other"], b: ["mine"] })).toBe("mine");
    expect(await find({ a: [], c: ["mine"] })).toBe("mine");
    expect(await find({ a: ["other"], b: [] })).toBeNull();
  });
  test("isn't taken for missing while one of them can't be read", async () => {
    expect(find({ a: [], b: new Error("Could not reach the T3 Code server") })).rejects.toThrow("Could not reach");
  });
  test("can't be anywhere if T3 Code knows none of them", async () => {
    expect(find({})).rejects.toThrow("as a project in T3 Code first");
  });
});
