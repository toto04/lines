/** What the daily full read may remove, against a made-up GitHub. */
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Source, sourceOf, withToken } from "../src/server/github";
import type { Raw } from "../src/server/raw";
import { Store } from "../src/server/store";
import { Syncer } from "../src/server/sync";
import { issue, pull, SETTINGS } from "./helpers";

const T0 = +new Date("2026-06-01T08:00:00Z");
const MIN = 60_000;
const DAY = 864e5;
const before = (days: number) => new Date(T0 - days * DAY).toISOString();

interface Repo {
  id?: string;
  owner?: string;
  isPrivate?: boolean;
  records: Raw[];
}
type Kind = "list" | "look" | "issues" | "open" | "past" | "nodes" | "full" | "pulse" | "team";
interface Answer {
  data?: unknown;
  errors?: { message: string; type?: string; path?: (string | number)[] }[];
}

/** Only as much of GitHub as Lines asks for. A record's repository is the one that holds it. */
class FakeGitHub {
  repos: Record<string, Repo> = {};
  calls: Kind[] = [];
  /** Changes an answer on its way out. A Response replaces it. */
  spoil: (kind: Kind, a: Answer, query: string) => Answer | Response = (_, a) => a;

  private mine = () => Object.entries(this.repos).filter(([, r]) => !r.owner);
  private show = (name: string, r: Raw) => ({
    ...r,
    repository: { name, isPrivate: !!this.repos[name]?.isPrivate, owner: { login: this.repos[name]?.owner ?? SETTINGS.org } },
  });
  private records = (name: string) =>
    (this.repos[name]?.records ?? []).map((r) => this.show(name, r)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  /** GitHub also has the lengths of an issue's lists. */
  private counts = (r: Raw) =>
    r.__typename === "Issue" && {
      subIssuesSummary: { total: r.subIssues.totalCount },
      issueDependenciesSummary: { totalBlockedBy: r.blockedBy.nodes.length },
    };
  private page = (nodes: unknown[], first = 100, after: string | null = null) => {
    const from = Number(after ?? 0);
    const to = from + first;
    return { nodes: nodes.slice(from, to), pageInfo: { hasNextPage: nodes.length > to, endCursor: String(to) } };
  };

  private answer(q: string, v: { r: string; c: string | null; ids: string[] } & Record<`n${number}`, string>): [Kind, Answer] {
    if (q.includes(":node(id:$n")) {
      const all = Object.keys(this.repos).flatMap(this.records);
      const data = Object.fromEntries(Object.entries(v).map(([a, id]) => [a, all.find((r) => r.id === id) ?? null]));
      const errors = Object.entries(data).flatMap(([a, r]) =>
        r ? [] : [{ type: "NOT_FOUND", message: "Could not resolve to a node", path: [a] }],
      );
      return ["nodes", { data, errors }];
    }
    if (q.includes("nodes(ids:$ids)")) {
      const all = Object.keys(this.repos).flatMap(this.records);
      const nodes = v.ids.map((id) => all.find((r) => r.id === id) ?? null);
      const lost = v.ids.filter((_, i) => !nodes[i]);
      const errors = lost.map((id) => ({ type: "NOT_FOUND", message: `Could not resolve to a node with the global id of '${id}'.` }));
      return [q.includes("...I") ? "full" : "pulse", { data: { nodes }, ...(lost[0] && { errors }) }];
    }
    if (q.includes("repository(owner:")) {
      const size = Number(/first:(\d+),after/.exec(q)?.[1]);
      const list = this.records(v.r);
      const repo = this.repos[v.r];
      const of = (f: (r: Raw) => boolean, name: string) => ({
        data: {
          repository: {
            id: repo?.id ?? v.r,
            name: v.r,
            isPrivate: !!repo?.isPrivate,
            owner: { login: repo?.owner ?? SETTINGS.org },
            [name]: this.page(list.filter(f), size, v.c),
          },
        },
      });
      if (q.includes("issues(first:")) return ["issues", of((r) => r.__typename === "Issue", "issues")];
      const open = q.includes("[OPEN]");
      return [open ? "open" : "past", of((r) => r.__typename === "PullRequest" && (r.state === "OPEN") === open, "pullRequests")];
    }
    const look = q.includes("issues(");
    const nodes = this.mine().map(([name, r]) => ({
      id: r.id ?? name,
      name,
      isPrivate: !!r.isPrivate,
      issues: this.page(
        this.records(name)
          .filter((x) => x.__typename === "Issue")
          .slice(0, 10)
          .map((x) => ({ ...x, ...this.counts(x) })),
      ),
      pullRequests: this.page(
        this.records(name)
          .filter((x) => x.__typename === "PullRequest")
          .slice(0, 10),
      ),
    }));
    return [look ? "look" : "list", { data: { organization: { repositories: this.page(nodes, 100, v.c) } } }];
  }

  fetch = async (url: string, init: { body?: string }): Promise<Response> => {
    if (!url.endsWith("/graphql")) {
      this.calls.push("team");
      const a = this.spoil("team", { data: [{ login: "anna", type: "User" }] }, url);
      return a instanceof Response ? a : Response.json(a.data);
    }
    const { query, variables } = JSON.parse(init.body ?? "");
    const [kind, answer] = this.answer(query, variables);
    this.calls.push(kind);
    const a = this.spoil(kind, answer, query);
    return a instanceof Response ? a : Response.json(a);
  };
}

const dir = mkdtempSync(join(tmpdir(), "lines-"));
afterAll(() => rmSync(dir, { recursive: true }));
let files = 0;
let time = T0;
let gh: FakeGitHub;
let source: Source;
let mocks: { mockRestore(): void }[] = [];
beforeEach(() => {
  time = T0;
  setSystemTime(time);
  gh = new FakeGitHub();
  source = sourceOf({ org: SETTINGS.org, access: withToken("made-up"), skipRepos: [], privateRepos: false });
  mocks = [
    spyOn(globalThis, "fetch").mockImplementation(gh.fetch as never),
    spyOn(Bun, "sleep").mockResolvedValue(undefined),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  setSystemTime();
  for (const m of mocks) m.mockRestore();
});

/** Lines after its first full read. */
async function lines() {
  const path = join(dir, `${files++}.sqlite`);
  const s = new Store(path, SETTINGS);
  const sync = new Syncer(s, source);
  await sync.now();
  expect(s.sync.error).toBeNull();
  const x = {
    s,
    async after(ms: number) {
      time += ms;
      setSystemTime(time);
      gh.calls = [];
      await sync.now();
    },
    nextDay: () => x.after(DAY + MIN),
    /** The same keys in SQLite, in memory, and after a restart. */
    keys() {
      const rows = (s.db.query("SELECT key FROM gh ORDER BY key").all() as { key: string }[]).map((r) => r.key);
      const again = new Store(path, SETTINGS);
      for (const y of [s, again])
        expect(
          y
            .missing([], () => true)
            .map((r) => `${r.repository.name}#${r.number}`)
            .sort(),
        ).toEqual(rows);
      again.db.close();
      return rows;
    },
    shown: () =>
      s.first
        .world()
        .items.map((i) => i.key)
        .sort(),
  };
  return x;
}
const base = () => {
  gh.repos = {
    web: { id: "web repo", records: [issue("web#1"), issue("web#2"), pull("web#3"), pull("web#4", { state: "MERGED" })] },
    api: { id: "api repo", records: [issue("api#1"), pull("api#2")] },
  };
};
const without = (repo: string, id: string) => {
  const r = gh.repos[repo] as Repo;
  r.records = r.records.filter((x) => x.id !== id);
};
const WEB = ["web#1", "web#2", "web#3", "web#4"];
const ALL = ["api#1", "api#2", ...WEB];

describe("what has left the scope goes", () => {
  const cases: [string, () => void][] = [
    ["deleted", () => delete gh.repos.api],
    ["moved to somebody else", () => Object.assign(gh.repos.api as Repo, { owner: "somebody" })],
    ["skipped in the settings", () => Object.assign(source, { skipRepos: ["api"] })],
    ["made private", () => Object.assign(gh.repos.api as Repo, { isPrivate: true })],
  ];
  for (const [how, change] of cases)
    test(`a repository that was ${how}`, async () => {
      base();
      const x = await lines();
      expect(x.keys()).toEqual(ALL);
      change();
      await x.nextDay();
      expect(x.s.sync.error).toBeNull();
      expect(x.keys()).toEqual(WEB);
      expect(x.shown()).toEqual(WEB);
      expect(x.s.stamp("api#1")).toBeUndefined();
      expect(x.s.links("api#1")).toBeUndefined();
      expect(x.s.openPullIds()).toEqual(["web#3"]);
      await x.after(MIN);
      expect(x.keys()).toEqual(WEB);
    });

  test("private repositories, when the setting is taken back", async () => {
    base();
    Object.assign(gh.repos.api as Repo, { isPrivate: true });
    source.privateRepos = true;
    const x = await lines();
    expect(x.keys()).toEqual(ALL);
    source.privateRepos = false;
    await x.nextDay();
    expect(x.keys()).toEqual(WEB);
  });

  test("a replacement repository does not inherit the old repository's closed history or stamps", async () => {
    base();
    gh.repos.api?.records.push(pull("api#3", { state: "MERGED", updated: before(59) }));
    const x = await lines();
    gh.repos.api = { id: "replacement", records: [{ ...issue("api#1"), id: "new issue" }] };
    await x.nextDay();
    expect(x.s.sync.error).toBeNull();
    expect(x.keys()).toEqual(["api#1", ...WEB]);
    expect(x.s.stamp("api#1")).toBeUndefined();
    expect(x.s.stamp("new issue")).toBeDefined();
  });

  test("everything, when the settings leave every repository out", async () => {
    base();
    const x = await lines();
    source.skipRepos = ["web", "api"];
    await x.nextDay();
    expect(x.s.sync.error).toBeNull();
    expect(x.keys()).toEqual([]);
  });

  test("an issue that was deleted, and one that was moved to another repository", async () => {
    base();
    const x = await lines();
    without("web", "web#1");
    without("web", "web#2");
    gh.repos.api?.records.push({ ...issue("api#9"), title: "Moved" });
    await x.nextDay();
    expect(x.keys()).toEqual(["api#1", "api#2", "api#9", "web#3", "web#4"]);
    expect(x.shown()).toEqual(["api#1", "api#2", "api#9", "web#3", "web#4"]);
  });

  test("an old name: each record is there once, under the new one, with its history", async () => {
    base();
    gh.repos.api?.records.push(pull("api#3", { state: "MERGED", updated: before(30) }));
    const x = await lines();
    await x.after(50 * DAY);
    gh.repos.server = gh.repos.api as Repo;
    delete gh.repos.api;
    // The minute's read finds some of them under the new name before the full one.
    const moved = gh.repos.server.records[0] as Raw;
    moved.updatedAt = new Date(time + 1).toISOString();
    await x.after(MIN);
    expect(x.keys()).toEqual(["api#3", "server#1", "server#2", ...WEB]);
    await x.nextDay();
    expect(x.s.sync.error).toBeNull();
    expect(x.keys()).toEqual(["server#1", "server#2", "server#3", ...WEB]);
    expect(x.s.stamp("api#1")).toBe(moved.updatedAt);
    // Nothing is new, so nothing is read again.
    await x.after(MIN);
    expect(gh.calls).not.toContain("full");
  });
});

describe("what is only out of sight stays", () => {
  test("merged and closed pull requests that the full read doesn't go back to", async () => {
    base();
    gh.repos.web?.records.push(
      pull("web#5", { state: "MERGED", updated: before(50) }),
      pull("web#6", { state: "CLOSED", updated: before(50) }),
    );
    // Enough newer ones that the old ones are on a page of their own.
    for (let i = 100; i < 150; i++) gh.repos.web?.records.push(pull(`web#${i}`, { state: "MERGED", updated: before(1) }));
    const x = await lines();
    const all = x.keys();
    expect(all).toContain("web#6");
    await x.after(30 * DAY);
    expect(x.s.sync.error).toBeNull();
    expect(x.keys()).toEqual(all);
    expect(gh.calls).not.toContain("nodes");
  });

  test("a record that slipped through between two pages, and it's read by itself", async () => {
    base();
    const x = await lines();
    (gh.repos.web?.records[0] as Raw).title = "Changed meanwhile";
    gh.spoil = (kind, a) => {
      if (kind !== "issues") return a;
      const { nodes } = (a.data as { repository: { issues: { nodes: Raw[] } } }).repository.issues;
      nodes.splice(0, nodes.length, ...nodes.filter((n) => n.id !== "web#1"));
      return a;
    };
    await x.nextDay();
    expect(x.s.sync.error).toBeNull();
    expect(x.keys()).toEqual(ALL);
    expect(x.s.first.world().items.find((i) => i.key === "web#1")?.title).toBe("Changed meanwhile");
  });

  test("an issue appears at both addresses when it moves between repository reads", async () => {
    base();
    const x = await lines();
    gh.spoil = (kind, a) => {
      if (kind === "issues" && gh.repos.api?.records.some((r) => r.id === "api#1")) {
        const moved = gh.repos.api.records[0] as Raw;
        without("api", moved.id);
        gh.repos.web?.records.push({ ...moved, number: 9 });
      }
      return a;
    };
    await x.nextDay();
    expect(x.s.sync.error).toBeNull();
    expect(x.keys()).toEqual(["api#2", ...WEB, "web#9"]);
  });

  test("a repository transfers out between confirming an address and reading its details", async () => {
    base();
    const x = await lines();
    gh.spoil = (kind, a) => {
      if (kind === "issues") {
        const { nodes } = (a.data as { repository: { issues: { nodes: Raw[] } } }).repository.issues;
        nodes.splice(0, nodes.length, ...nodes.filter((node) => node.id !== "api#1"));
      }
      if (kind === "nodes" && gh.repos.api) gh.repos.api.owner = "elsewhere";
      return a;
    };
    await x.nextDay();
    expect(x.s.sync.error).toContain("moved or became unavailable");
    expect(x.keys()).toEqual(ALL);
    gh.spoil = (_, a) => a;
    await x.after(2 * MIN);
    expect(x.s.sync.error).toBeNull();
    expect(x.keys()).toEqual(WEB);
  });

  test("a full page resolves to a repository transferred since listing", async () => {
    base();
    const x = await lines();
    gh.spoil = (kind, a) => {
      if (kind === "list" && gh.repos.api) gh.repos.api.owner = "elsewhere";
      return a;
    };
    await x.nextDay();
    expect(x.s.sync.error).toContain("didn't return the records for api");
    expect(x.keys()).toEqual(ALL);
    gh.spoil = (_, a) => a;
    await x.after(2 * MIN);
    expect(x.s.sync.error).toBeNull();
    expect(x.keys()).toEqual(WEB);
  });

  test("a repository missing from a list that looks complete", async () => {
    base();
    const x = await lines();
    gh.spoil = (kind, a) => {
      if (kind !== "list") return a;
      const { nodes } = (a.data as { organization: { repositories: { nodes: { name: string }[] } } }).organization.repositories;
      nodes.splice(0, nodes.length, ...nodes.filter((n) => n.name !== "api"));
      return a;
    };
    await x.nextDay();
    expect(x.keys()).toEqual(ALL);
  });
});

describe("a field that the token may not see", () => {
  type Pages = { repository: { pullRequests: { nodes: ({ reviewRequests: { nodes: unknown[] } } | null)[] } } };
  const team = (a: Answer, type = "FORBIDDEN"): Answer => {
    const { nodes } = (a.data as Pages).repository.pullRequests;
    const errors = nodes.map((n, i) => {
      (n as NonNullable<typeof n>).reviewRequests.nodes = [{ requestedReviewer: null }];
      const path = ["repository", "pullRequests", "nodes", i, "reviewRequests", "nodes", 0, "requestedReviewer"];
      return { type, path, message: "Resource not accessible by personal access token" };
    });
    return { ...a, errors };
  };
  test("a team that was asked for a review doesn't stop the full read", async () => {
    base();
    gh.spoil = (kind, a) => (kind === "open" ? team(a) : a);
    const x = await lines();
    expect(x.s.sync.error).toBeNull();
    expect(x.s.get("fullAt")).toBeTruthy();
    expect(x.keys()).toEqual(ALL);
    without("web", "web#1");
    await x.nextDay();
    expect(x.s.sync.error).toBeNull();
    expect(x.keys()).toEqual(ALL.filter((k) => k !== "web#1"));
  });
  test.each([
    ["another kind of error at the same place", (a: Answer) => team(a, "INTERNAL")],
    [
      "a refusal in a different field of a visible pull request",
      (a: Answer) => {
        const { nodes } = (a.data as { repository: { pullRequests: { nodes: { body: string | null }[] } } }).repository.pullRequests;
        const errors = nodes.map((r, i) => {
          r.body = null;
          return { type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", i, "body"], message: "No" };
        });
        return { ...a, errors };
      },
    ],
    [
      "a whole pull request that is refused",
      (a: Answer) => {
        const { nodes } = (a.data as Pages).repository.pullRequests;
        const errors = nodes.map((_, i) => ({ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", i], message: "No" }));
        nodes.fill(null);
        return { ...a, errors };
      },
    ],
    ["a refusal without a place", (a: Answer) => ({ ...a, errors: [{ type: "FORBIDDEN", message: "No" }] })],
  ])("%s still does", async (_, how) => {
    base();
    const x = await lines();
    without("web", "web#1");
    gh.spoil = (kind, a) => (kind === "open" && (a.data as Pages).repository.pullRequests.nodes.length ? how(a) : a);
    await x.nextDay();
    expect(x.s.sync.error).toContain("part of the answer is missing");
    expect(x.keys()).toEqual(ALL);
  });
});

describe("a full read that isn't complete changes nothing", () => {
  const partial = (a: Answer): Answer => ({ ...a, errors: [{ message: "Something went wrong", type: "INTERNAL" }] });
  const empty = (a: Answer): Answer => ({
    ...partial(a),
    data: JSON.parse(JSON.stringify(a.data), (k, v) => (k === "nodes" ? [] : v)),
  });
  const cases: [string, Kind, (a: Answer) => Answer | Response][] = [
    ["errors beside the repositories", "list", empty],
    ["errors beside a page of issues", "issues", empty],
    ["errors beside a page of open pull requests", "open", empty],
    ["errors beside a page of closed ones", "past", empty],
    ["errors beside data that looks complete", "issues", partial],
    ["errors when it asks what is gone", "nodes", (a) => ({ ...partial(a), data: { n0: null } })],
    ["a page that doesn't arrive", "issues", () => new Response("", { status: 502 })],
    ["a repository that can't be read", "issues", () => ({ data: { repository: null }, errors: [{ message: "Gone", type: "NOT_FOUND" }] })],
    [
      "the team's list times out",
      "team",
      () => {
        throw new Error("timeout");
      },
    ],
  ];
  for (const [what, at, how] of cases)
    test(what, async () => {
      base();
      const x = await lines();
      const rows = x.s.db.query("SELECT * FROM gh").all();
      const { at: read } = x.s.sync;
      const full = x.s.get("fullAt");
      without("web", "web#1");
      (gh.repos.web?.records[0] as Raw).title = "Changed";
      gh.spoil = (kind, a) => (kind === at ? how(a) : a);
      await x.nextDay();
      expect(x.s.sync.error).toBeTruthy();
      expect(x.s.sync.at).toBe(read);
      expect(x.s.get("fullAt")).toBe(full);
      expect(x.s.db.query("SELECT * FROM gh").all()).toEqual(rows);
      expect(x.keys()).toEqual(ALL);

      // The next one that works catches up.
      gh.spoil = (_, a) => a;
      await x.after(2 * MIN);
      expect(x.s.sync.error).toBeNull();
      expect(x.keys()).toEqual(ALL.filter((k) => k !== "web#1"));
      expect(x.s.first.world().items.find((i) => i.key === "web#2")?.title).toBe("Changed");
    });

  test("GitHub suddenly lists no repositories", async () => {
    base();
    const x = await lines();
    const { repos } = gh;
    gh.repos = {};
    await x.nextDay();
    expect(x.s.sync.error).toContain("no repositories");
    expect(x.keys()).toEqual(ALL);
    gh.repos = repos;
    await x.after(2 * MIN);
    expect(x.s.sync.error).toBeNull();
    expect(x.keys()).toEqual(ALL);
  });

  test("an earlier repository listing is remembered even if it had no issues or PRs", async () => {
    gh.repos = { web: { records: [] } };
    const x = await lines();
    const full = x.s.get("fullAt");
    gh.repos = {};
    await x.nextDay();
    expect(x.s.sync.error).toContain("no repositories");
    expect(x.s.get("fullAt")).toBe(full);
  });

  for (const key of ["team", "shape", "fullAt", "syncAt"])
    test(`SQLite refuses to write ${key}`, async () => {
      base();
      const x = await lines();
      const snapshot = () => [x.keys(), x.s.first.world().items, x.s.team, x.s.db.query("SELECT * FROM kv").all()];
      const was = snapshot();
      const stamp = x.s.stamp("api#1");
      x.s.db.run(`CREATE TRIGGER no BEFORE INSERT ON kv WHEN NEW.k='${key}' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
      delete gh.repos.api;
      (gh.repos.web?.records[0] as Raw).title = "Changed";
      gh.spoil = (kind, a) => (kind === "team" ? { data: [{ login: "bruno", type: "User" }] } : a);
      await x.nextDay();
      expect(x.s.sync.error).toBe("refused");
      expect(snapshot()).toEqual(was);
      expect(x.s.stamp("api#1")).toBe(stamp);
      expect(x.s.links("api#1")).toBeDefined();
      x.s.db.run("DROP TRIGGER no");
      await x.after(2 * MIN);
      expect(x.s.sync.error).toBeNull();
      expect(x.keys()).toEqual(WEB);
      expect(x.s.stamp("api#1")).toBeUndefined();
      expect(x.s.links("api#1")).toBeUndefined();
      expect(x.s.team).toContain("bruno");
    });

  test("SQLite refuses to remove a row", async () => {
    base();
    const x = await lines();
    x.s.db.run("CREATE TRIGGER no BEFORE DELETE ON gh WHEN OLD.key='api#2' BEGIN SELECT RAISE(ABORT, 'refused'); END");
    delete gh.repos.api;
    (gh.repos.web?.records[0] as Raw).title = "Changed";
    await x.nextDay();
    expect(x.s.sync.error).toBe("refused");
    expect(x.keys()).toEqual(ALL);
    expect(x.s.first.world().items.find((i) => i.key === "web#1")?.title).not.toBe("Changed");
    x.s.db.run("DROP TRIGGER no");
    await x.after(2 * MIN);
    expect(x.keys()).toEqual(WEB);
  });

  const uncertain: [string, Kind, (a: Answer) => Answer][] = [
    ["a null ID lookup without an error", "nodes", () => ({ data: { n0: null } })],
    [
      "a null ID lookup with an unrelated NOT_FOUND",
      "nodes",
      () => ({ data: { n0: null }, errors: [{ type: "NOT_FOUND", path: ["n0", "repository"], message: "Missing" }] }),
    ],
    ["a null detail lookup after a record was found", "full", () => ({ data: { nodes: [null] } })],
    [
      "an unfinished repository page without a cursor",
      "list",
      (a) => {
        const page = (a.data as { organization: { repositories: { pageInfo: unknown } } }).organization.repositories;
        page.pageInfo = { hasNextPage: true, endCursor: null };
        return a;
      },
    ],
  ];
  for (const [what, at, how] of uncertain)
    test(what, async () => {
      base();
      const x = await lines();
      const full = x.s.get("fullAt");
      const api = gh.repos.api as Repo;
      const moved = api.records.shift() as Raw;
      gh.repos.web?.records.push({ ...moved, number: 9 });
      gh.spoil = (kind, a) => {
        if (kind === "issues") {
          const { nodes } = (a.data as { repository: { issues: { nodes: Raw[] } } }).repository.issues;
          nodes.splice(0, nodes.length, ...nodes.filter((node) => node.id !== moved.id));
        }
        return kind === at ? how(a) : a;
      };
      await x.nextDay();
      expect(x.s.sync.error).toBeTruthy();
      expect(x.s.get("fullAt")).toBe(full);
      expect(x.keys()).toEqual(ALL);
    });

  test("backoff starts when a slow failed full read ends", async () => {
    const s = new Store(":memory:", SETTINGS);
    const sync = new Syncer(s, source);
    base();
    gh.spoil = (kind, a) => {
      if (kind !== "issues") return a;
      setSystemTime(T0 + 5 * MIN);
      return partial(a);
    };
    await sync.now();
    expect(s.sync.error).toContain("Something went wrong");
    expect(s.get("shape")).toBeNull();
    expect(s.get("fullAt")).toBeNull();
    expect(s.size).toBe(0);
    gh.spoil = (_, a) => a;
    gh.calls = [];
    setSystemTime(T0 + 6 * MIN);
    await sync.now();
    expect(gh.calls).toEqual([]);
    expect(s.sync.error).toContain("Something went wrong");
    setSystemTime(T0 + 7 * MIN);
    await sync.now();
    expect(s.sync.error).toBeNull();
    expect(s.size).toBe(ALL.length);
    s.db.close();
  });

  test("an upgrade keeps the old full baseline while incremental reads catch up", async () => {
    base();
    const x = await lines();
    x.s.set("shape", "3");
    const full = x.s.get("fullAt");
    const row = gh.repos.web?.records[0] as Raw;
    Object.assign(row, { title: "Changed", updatedAt: new Date(T0 + MIN).toISOString() });
    gh.spoil = (kind, a) => (kind === "issues" ? partial(a) : a);
    await x.after(MIN);
    expect(x.s.get("shape")).toBe("3");
    expect(x.s.get("fullAt")).toBe(full);
    expect(x.s.first.world().items.find((i) => i.key === "web#1")?.title).not.toBe("Changed");
    await x.after(MIN);
    expect(x.s.sync.error).toContain("Something went wrong");
    expect(x.s.first.world().items.find((i) => i.key === "web#1")?.title).toBe("Changed");
    gh.spoil = (_, a) => a;
    await x.after(MIN);
    expect(x.s.sync.error).toBeNull();
    expect(x.s.get("shape")).not.toBe("3");
    expect(x.s.get("fullAt")).not.toBe(full);
  });

  test("the minute's reads go on, the problem stays visible, and full ones come less and less often", async () => {
    base();
    const x = await lines();
    gh.spoil = (kind, a) => (kind === "issues" ? partial(a) : a);
    await x.nextDay();
    const web1 = gh.repos.web?.records[0] as Raw;
    // After 2, 6, 14, 30 and 62 minutes.
    let tries = 0;
    for (let i = 0; i < 120; i++) {
      Object.assign(web1, { title: `Minute ${i}`, updatedAt: new Date(time + MIN).toISOString() });
      await x.after(MIN);
      expect(x.s.sync.error).toContain("Something went wrong");
      if (gh.calls.includes("list")) {
        tries++;
        continue;
      }
      expect(x.s.sync.at).toBe(new Date(time).toISOString());
      expect(x.s.first.world().items.find((n) => n.key === "web#1")?.title).toBe(`Minute ${i}`);
    }
    expect(tries).toBe(5);
  });
});

test("the minute's read isn't stopped by a record that is gone, and removes nothing", async () => {
  base();
  const x = await lines();
  without("web", "web#3");
  Object.assign(gh.repos.web?.records[0] as Raw, { title: "Newer", updatedAt: new Date(time + MIN).toISOString() });
  await x.after(MIN);
  expect(gh.calls).toContain("pulse");
  expect(x.s.sync.error).toBeNull();
  expect(x.keys()).toEqual(ALL);
  expect(x.s.first.world().items.find((i) => i.key === "web#1")?.title).toBe("Newer");
});

test("what Lines keeps for itself outlives its issue", async () => {
  base();
  const x = await lines();
  const { s } = x;
  const run = s.first.addRun({ kind: "work", on: "api#1", title: "Do it", brief: "" });
  s.first.updateRun(run.id, { state: "working", thread: "thread-1" });
  s.first.ask(s.first.getRun(run.id), "Which one?", ["A", "B"]);
  s.first.addNote({ run: run.id, on: "api#1", kind: "finding", text: "Worth knowing" });
  s.first.note("api#1", "My own words");
  s.first.addTask({
    title: "Ask Anna",
    why: "",
    detail: "",
    assignee: "me",
    asks: null,
    plan: null,
    from: "api#1",
    gates: ["api#1"],
    message: null,
    origin: "agent",
    run: run.id,
  } as never);
  s.first.assign(s.first.getRun(run.id));
  const own = () => ["runs", "questions", "notes", "tasks", "outbox", "mine"].map((t) => s.db.query(`SELECT * FROM ${t}`).all());
  const was = own();
  expect(was.every((t) => t.length)).toBe(true);
  delete gh.repos.api;
  await x.nextDay();
  expect(x.keys()).toEqual(WEB);
  expect(own()).toEqual(was);
  expect(s.first.world().mine).toEqual({ "api#1": "My own words" });
});

test("what goes wrong with one person's runs doesn't hold up anybody else's", async () => {
  const x = await lines();
  const anna = x.s.addUser("anna");
  const run = anna.addRun({ kind: "rabbit-trigger", on: "gone#1", title: "x", brief: "review", state: "scheduled" });
  // The first person's turn comes first.
  spyOn(x.s.first, "withdrawWakes").mockImplementation(() => {
    throw new Error("Something is wrong with this one");
  });
  await x.after(MIN);
  expect(anna.getRun(run.id).state).toBe("reported");
  expect(x.s.sync.error).toBeNull();
  x.s.db.close();
});

test("a plan refresh waits for a full read of the same cache", async () => {
  const s = new Store(":memory:", SETTINGS);
  const sync = new Syncer(s, source);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const order: string[] = [];
  const fetch = async (_: unknown, init?: RequestInit) => {
    const { query } = JSON.parse(String(init?.body));
    if (query.includes("organization(login:")) {
      order.push("full");
      started.resolve();
      await finish.promise;
      return Response.json({ data: { organization: { repositories: { nodes: [], pageInfo: { hasNextPage: false } } } } });
    }
    order.push("plan");
    return Response.json({ data: { repository: { issue: issue("web#1") } } });
  };
  spyOn(globalThis, "fetch").mockImplementation(fetch as never);
  const full = sync.now();
  await started.promise;
  const plan = sync.look("web#1");
  await Promise.resolve();
  expect(order).toEqual(["full"]);
  finish.resolve();
  await Promise.all([full, plan]);
  expect(order).toEqual(["full", "plan"]);
  expect(s.stamp("web#1")).toBeDefined();
  s.db.close();
});
