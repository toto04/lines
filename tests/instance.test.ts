/** One Lines for any organization: what it takes to start, and what it says about where it is. */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server/app";
import { afterIn, derive } from "../src/server/derive";
import { follow, fullBrief, wakeText } from "../src/server/follow";
import type { Raw } from "../src/server/raw";
import { Store } from "../src/server/store";
import { doing } from "../src/shared/logic";
import { atStart, finder, MACHINE, Org, orgOf } from "../src/shared/org";
import type { Pull, Run } from "../src/shared/types";
import { issue, ORG, pull, SETTINGS, signedIn } from "./helpers";

const dir = mkdtempSync(join(tmpdir(), "lines-"));
const log = spyOn(console, "log").mockImplementation(() => {});
afterAll(() => {
  log.mockRestore();
  rmSync(dir, { recursive: true });
});
let files = 0;
const file = () => join(dir, `${files++}.sqlite`);
const version = (path: string) => {
  const db = new Database(path);
  const v = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  db.close();
  return v;
};
/** A database as Lines left it before it had versions. */
function old(raws: Raw[] = []) {
  const path = file();
  const db = new Database(path, { create: true });
  db.run("CREATE TABLE gh(key TEXT PRIMARY KEY, json TEXT NOT NULL)");
  db.run("CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  for (const t of ["tasks", "runs", "questions", "notes", "outbox"])
    db.run(`CREATE TABLE ${t}(id TEXT PRIMARY KEY, created TEXT NOT NULL, json TEXT NOT NULL)`);
  for (const r of raws) db.query("INSERT INTO gh VALUES(?,?)").run(`${r.repository.name}#${r.number}`, JSON.stringify(r));
  db.query("INSERT INTO kv VALUES('fullAt','2026-01-01T00:00:00Z')").run();
  db.close();
  return path;
}

describe("a new database", () => {
  test("needs the organization and the person, once", () => {
    const path = file();
    expect(() => new Store(path)).toThrow("LINES_ORG is not set");
    expect(() => new Store(path, { org: "Acme" })).toThrow("LINES_ME is not set");
    new Store(path, SETTINGS).db.close();
    const again = new Store(path);
    expect([again.org.name, again.first.login]).toEqual(["Acme", "me"]);
    expect(readdirSync(dir).filter((f) => f.includes(".v"))).toEqual([]);
  });
  test("stays with its organization", () => {
    const path = file();
    new Store(path, SETTINGS).db.close();
    expect(() => new Store(path, { org: "Umbrella" })).toThrow("This database is about Acme");
    // GitHub doesn't care about the case either.
    expect(new Store(path, { org: "acme" }).org.name).toBe("acme");
  });
  test("keeps nothing of a start that failed", () => {
    const path = file();
    expect(() => new Store(path, { org: "Acne" })).toThrow("LINES_ME is not set");
    expect(() => new Store(path, { org: "a/b", me: "me" })).toThrow("only be the name");
    expect(new Store(path, SETTINGS).org.name).toBe("Acme");
  });
  test("takes a name, not an address", () => {
    expect(() => new Store(":memory:", { ...SETTINGS, org: "https://github.com/acme" })).toThrow("only be the name");
  });
});

/** What was saved next to it. */
const copies = (path: string) =>
  readdirSync(dir)
    .map((f) => join(dir, f))
    .filter((f) => f.startsWith(`${path}.v`))
    .sort();

describe("a database from before", () => {
  test("goes on without a new setting, and keeps the names it had", () => {
    const path = old([issue("webeep-sync#1"), issue("web#1"), issue("something-new#1"), issue("polinetwork-cd#1")]);
    const s = new Store(path);
    const w = s.first.world();
    expect(w).toMatchObject({ org: "PoliNetworkOrg", me: "toto04", box: "Naydra" });
    expect(w.plans.map((p) => p.name)).toEqual(["WeBeep Sync", "Website", "Infrastructure", "Everything else"]);
    expect(s.get("fullAt")).toBe("2026-01-01T00:00:00Z");
    expect(version(path)).toBe(4);
  });
  test("is copied first, and only once", () => {
    const path = old([issue("web#1")]);
    new Store(path).db.close();
    new Store(path).db.close();
    expect(copies(path)).toEqual([`${path}.v0`]);
    const copy = new Database(`${path}.v0`);
    expect(copy.query("SELECT key FROM gh").all()).toEqual([{ key: "web#1" }]);
    expect(copy.query("SELECT v FROM kv WHERE k='org'").all()).toEqual([]);
    copy.close();
    expect(version(`${path}.v0`)).toBe(0);
  });
  test("never replaces a copy that is there", () => {
    const path = old();
    Bun.write(`${path}.v0`, "precious");
    new Store(path).db.close();
    expect(readFileSync(`${path}.v0`, "utf8")).toBe("precious");
    expect(copies(path)).toEqual([`${path}.v0`, expect.stringContaining(`${path}.v0-`)]);
  });
  test("is copied for its owner alone, also when the process isn't strict about that", () => {
    const usual = process.umask(0o022);
    try {
      const path = old();
      new Store(path).db.close();
      expect(statSync(`${path}.v0`).mode & 0o777).toBe(0o600);
      expect(process.umask()).toBe(0o022);
    } finally {
      process.umask(usual);
    }
  });
  test("of another organization gets none of those names", () => {
    const w = new Store(old([issue("web#1")]), SETTINGS).first.world();
    expect(w).toMatchObject({ org: "Acme", me: "me", box: MACHINE });
    expect(w.plans.map((p) => p.id)).toEqual(["repo:web"]);
  });
  test("isn't given to an organization that its records don't belong to", () => {
    const from = (org: string) => {
      const p = pull("web#1", { threads: [{ from: "anna" }] });
      const comment = p.reviewThreads.nodes[0]?.comments.nodes[0];
      if (comment) comment.url = `https://github.com/${org}/web/pull/1#discussion_r1`;
      // What people write proves nothing.
      p.body = `"url":"https://github.com/Umbrella/web/pull/2"`;
      return old([p]);
    };
    const path = from("PoliNetworkOrg");
    expect(() => new Store(path, { org: "Umbrella", me: "me" })).toThrow("This database is about polinetworkorg");
    expect([version(path), copies(path)]).toEqual([0, []]);
    expect(new Store(path).org.name).toBe("PoliNetworkOrg");
    expect(() => new Store(from("Acme"))).toThrow("This database is about acme");
    expect(new Store(from("Acme"), SETTINGS).org.name).toBe("Acme");
  });
  test("that can't be updated stays as it was, without a useless copy", () => {
    const path = old();
    const db = new Database(path);
    // An index can't have the name of a table, so creating the tables fails halfway.
    db.run("CREATE TABLE runs_on(x)");
    db.close();
    expect(() => new Store(path)).toThrow();
    expect(version(path)).toBe(0);
    expect(copies(path)).toEqual([]);
  });
  test("from a newer Lines is left alone", () => {
    const path = old();
    const db = new Database(path);
    db.run("PRAGMA user_version=99");
    db.close();
    const before = readFileSync(path);
    expect(() => new Store(path)).toThrow("newer Lines");
    expect(readFileSync(path).equals(before)).toBe(true);
  });
});

describe("addresses", () => {
  test("belong to the organization", () => {
    expect(ORG.url("web#1")).toBe("https://github.com/Acme/web/issues/1");
    expect(ORG.url("task:1")).toBeNull();
    expect(ORG.thing("https://github.com/acme/web/pull/1")).toBe("web#1");
    expect(ORG.thing("https://github.com/acme/web/pull/1#discussion")).toBeNull();
    expect(ORG.pull("https://github.com/Acme/web/pull/1/files")).toBe("web#1");
    expect(ORG.pull("https://github.com/Umbrella/web/pull/1")).toBeNull();
    expect(ORG.plain("See Acme/web#1 and Umbrella/web#1")).toBe("See web#1 and Umbrella/web#1");
    expect(ORG.plain("NotAcme/web#1 and https://github.com/Acme/web")).toBe("NotAcme/web#1 and https://github.com/Acme/web");
    expect(orgOf("Acme")).toBe(ORG);
  });
  test("in a text are found in every form, but only the organization's", () => {
    const refs = (t: string) => [...ORG.refs(t)].map((r) => `${r.repo ?? ""}#${r.number}`);
    expect(refs("#1, web#2, acme/web#3, _web#4_ and https://github.com/ACME/web/pull/5#issuecomment-6")).toEqual([
      "#1",
      "web#2",
      "web#3",
      "web#4",
      "web#5",
    ]);
    expect(refs("web#1/web#2 or #3/#4")).toEqual(["web#1", "web#2", "#3", "#4"]);
    expect(refs("Other/web#1, NotAcme/web#2, https://github.com/Other/web/issues/3")).toEqual([]);
  });
  test("find a repo however it is written, and put nobody else's work in a plan", () => {
    const raws = [
      issue("Api#1", { subs: 3 }),
      issue("Api#2", { parent: "Api#1" }),
      pull("web#1", { body: "Part of Other/Api#2" }),
      pull("web#2", { body: "Part of https://github.com/ACME/api/issues/2" }),
      pull("web#3", { body: "Part of Acme/api#2" }),
    ];
    const at = Object.fromEntries(derive(raws, { org: ORG }).items.map((i) => [i.key, i.plan]));
    expect(at).toMatchObject({ "web#1": "repo:web", "web#2": "api-1", "web#3": "api-1" });
    const task = { title: "Do it", why: "", detail: "After Acme/api#2 is merged, go", gates: [] };
    expect(afterIn(ORG, task, finder(new Map([["Api#2", 1]])))).toEqual(["Api#2"]);
  });
  test("a name with a dash is only a name", () => {
    const o = new Org("my-org");
    expect(o.thing("https://github.com/my-org/web/issues/2")).toBe("web#2");
    expect(o.thing("https://github.com/myxorg/web/issues/2")).toBeNull();
  });
  test("long repo names lose what the organization says already", () => {
    expect(ORG.short("acme-website", 11)).toBe("website");
    expect(ORG.short("web", 11)).toBe("web");
    expect(ORG.short("a-very-long-name", 11)).toBe("a-very-lon…");
  });
  test("mentions of another organization's issues aren't ours", () => {
    const raws = [
      issue("api#1", { subs: 3 }),
      issue("api#2", { parent: "api#1" }),
      pull("web#1", { body: "See https://github.com/Umbrella/api/issues/2" }),
      pull("web#2", { body: "See https://github.com/Acme/api/issues/2" }),
    ];
    const at = Object.fromEntries(derive(raws, { org: ORG }).items.map((i) => [i.key, i.plan]));
    expect(at).toMatchObject({ "web#1": "repo:web", "web#2": "api-1" });
  });
});

test("without a layout each repo has its own group", () => {
  const raws = [issue("web#1"), issue("live-audience#1"), pull("web#2", { author: "dependabot" })];
  expect(derive(raws, { org: ORG }).plans).toEqual([
    { id: "repo:live-audience", name: "Live audience", code: "LA", road: false },
    { id: "repo:web", name: "Web", code: "WE", road: false },
    { id: "deps", name: "Dependency updates", code: "UP", road: false },
  ]);
});

describe("CodeRabbit", () => {
  const lines = (...raws: Raw[]) => {
    const s = new Store(":memory:", SETTINGS);
    s.saveRaw(raws);
    return s.first.model();
  };
  test("isn't spoken of where nobody uses it", () => {
    const m = lines(pull("web#1"), pull("web#2", { author: "anna" }));
    expect(m.pulls.map((p) => p.rabbit)).toEqual([null, null]);
    expect(m.brief("review", "web#2") + m.brief("look-after", "web#1")).not.toContain("CodeRabbit");
  });
  test("isn't in what an agent gets either, at the start or later", () => {
    const text = (rabbit?: { title: string }) => {
      const m = lines(pull("web#1", { author: "me", rabbit }));
      const r = { id: "r1", kind: "look-after", on: "web#1", pr: "web#1", brief: "Go", follow: follow("author") } as Run;
      return [fullBrief(m, r), wakeText(m, r, m.pull("web#1") as Pull, ["Checks fail"])];
    };
    for (const t of text()) {
      expect(t).not.toContain("CodeRabbit");
      expect(t).toContain("- Only comments by the team count.");
    }
    for (const t of text({ title: "Finished" })) expect(t).toContain("- Only comments by the team and CodeRabbit count.");
  });
  test("has been here if only a resolved thread is left of it", () => {
    const p = pull("web#1", { rabbit: { resolved: 1 } });
    p.latestReviews.nodes = [];
    expect(lines(p).pull("web#1")?.rabbit).toMatchObject({ state: "none", total: 1 });
  });
  test("is there as soon as it has been seen once", () => {
    const m = lines(pull("web#1"), pull("web#2", { rabbit: { title: "Finished" } }));
    expect(m.pull("web#1")?.rabbit?.state).toBe("none");
    expect(m.brief("look-after", "web#1")).toContain("CodeRabbit and the team");
  });
});

describe("the machine with the agents", () => {
  const serve = (s: Store) =>
    createApp({
      store: s,
      auth: signedIn(s, () => "agent"),
      poke: () => {},
      look: async () => {},
      dist: "/no",
      webhookSecret: "",
      pollMs: 1,
    });
  const poll = async (s: Store, q: string) =>
    (await serve(s)(new Request(`http://x/api/dispatch/poll?v=5${q}`))).json() as Promise<{ org: string }>;
  test("says its name, and the user's own name for it wins", async () => {
    const s = new Store(":memory:", SETTINGS);
    const none = () => s.first.world().dispatcher.none;
    expect([s.first.box, none()]).toEqual([MACHINE, true]);
    // As the upgrade leaves it when there never was one.
    s.db.query("INSERT INTO boxes(owner) VALUES(?)").run(s.first.id);
    expect(none()).toBe(true);
    expect((await poll(s, "")).org).toBe("Acme");
    expect(none()).toBe(false);
    expect(s.first.box).toBe(MACHINE);
    await poll(s, "&host=anna-mini");
    expect(s.first.box).toBe("anna-mini");
    await poll(s, "&host=something-else");
    expect(s.first.box).toBe("anna-mini");
    await poll(s, "&name=Big%20Box");
    expect(s.first.box).toBe("Big Box");
    await poll(s, "&name=%3Cb%3E");
    expect(s.first.box).toBe("Big Box");
  });
  test("a new name is news for open pages, the same one isn't", async () => {
    const s = new Store(":memory:", SETTINGS);
    s.first.heard("5");
    let told = 0;
    s.first.onNews(() => told++);
    s.first.heard("5", Date.now(), { name: "Box" });
    expect(told).toBe(1);
    s.first.heard("5", Date.now(), { name: "Box" });
    expect(told).toBe(1);
  });
  test("is in what the page says", () => {
    const s = new Store(":memory:", SETTINGS);
    s.saveRaw([issue("web#1")]);
    const r = s.first.addRun({ kind: "work", on: "web#1", title: "x", brief: "x" });
    expect(doing(r, s.first.box).text).toBe("Agent waits for your machine");
    expect([atStart(s.first.box), atStart("anna-mini")]).toEqual(["Your machine", "anna-mini"]);
  });
});

test("no organization, person or machine is named outside the upgrade", async () => {
  const root = join(import.meta.dir, "../src");
  const named: string[] = [];
  for await (const f of new Bun.Glob("**/*.{ts,tsx,css,html,webmanifest,json}").scan(root))
    if (f !== "server/upgrade.ts" && /naydra|polinet|toto04/i.test(await Bun.file(join(root, f)).text())) named.push(f);
  expect(named).toEqual([]);
  // The brief is what agents read, so it says where things are.
  const s = new Store(":memory:", SETTINGS);
  s.saveRaw([issue("web#1")]);
  const r = s.first.addRun({ kind: "work", on: "web#1", title: "x", brief: s.first.model().brief("work", "web#1") });
  expect(fullBrief(s.first.model(), r)).toContain("https://github.com/Acme/web/issues/1");
});
