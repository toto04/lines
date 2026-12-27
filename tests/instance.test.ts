/** One Lines for any organization: what it takes to start, and what it says about where it is. */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server/app";
import { derive } from "../src/server/derive";
import { fullBrief } from "../src/server/follow";
import type { Raw } from "../src/server/raw";
import { Store } from "../src/server/store";
import { doing } from "../src/shared/logic";
import { atStart, MACHINE, Org, orgOf } from "../src/shared/org";
import { issue, ORG, pull, SETTINGS } from "./helpers";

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
    expect([again.org.name, again.me]).toEqual(["Acme", "me"]);
    expect(readdirSync(dir).filter((f) => f.includes(".v"))).toEqual([]);
  });
  test("stays with its organization", () => {
    const path = file();
    new Store(path, SETTINGS).db.close();
    expect(() => new Store(path, { org: "Umbrella" })).toThrow("This database is about Acme");
    // GitHub doesn't care about the case either.
    expect(new Store(path, { org: "acme" }).org.name).toBe("acme");
  });
  test("takes a name, not an address", () => {
    expect(() => new Store(":memory:", { ...SETTINGS, org: "https://github.com/acme" })).toThrow("only be the name");
  });
});

describe("a database from before", () => {
  test("goes on without a new setting, and keeps the names it had", () => {
    const path = old([issue("webeep-sync#1"), issue("web#1"), issue("something-new#1"), issue("polinetwork-cd#1")]);
    const s = new Store(path);
    const w = s.world();
    expect(w).toMatchObject({ org: "PoliNetworkOrg", me: "toto04", box: "Naydra" });
    expect(w.plans.map((p) => p.name)).toEqual(["WeBeep Sync", "Website", "Infrastructure", "Everything else"]);
    expect(s.get("fullAt")).toBe("2026-01-01T00:00:00Z");
    expect(version(path)).toBe(1);
  });
  test("is copied first, and only once", () => {
    const path = old([issue("web#1")]);
    new Store(path).db.close();
    new Store(path).db.close();
    const copies = readdirSync(dir).filter((f) => join(dir, f).startsWith(`${path}.v`));
    expect(copies).toEqual([`${path.slice(dir.length + 1)}.v0`]);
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
    expect(readdirSync(dir).filter((f) => join(dir, f).startsWith(`${path}.v0-`))).toHaveLength(1);
  });
  test("of another organization gets none of those names", () => {
    const w = new Store(old([issue("web#1")]), SETTINGS).world();
    expect(w).toMatchObject({ org: "Acme", me: "me", box: MACHINE });
    expect(w.plans.map((p) => p.id)).toEqual(["repo:web"]);
  });
  test("that can't be updated stays as it was, without a useless copy", () => {
    const path = old();
    const db = new Database(path);
    // An index can't have the name of a table, so creating the tables fails halfway.
    db.run("CREATE TABLE runs_on(x)");
    db.close();
    expect(() => new Store(path)).toThrow();
    expect(version(path)).toBe(0);
    expect(existsSync(`${path}.v0`)).toBe(false);
  });
  test("from a newer Lines is left alone", () => {
    const path = old();
    const db = new Database(path);
    db.run("PRAGMA user_version=99");
    db.close();
    expect(() => new Store(path)).toThrow("newer Lines");
    expect(version(path)).toBe(99);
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
    expect(orgOf("Acme")).toBe(ORG);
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
    return s.model();
  };
  test("isn't spoken of where nobody uses it", () => {
    const m = lines(pull("web#1"), pull("web#2", { author: "anna" }));
    expect(m.pulls.map((p) => p.rabbit)).toEqual([null, null]);
    expect(m.brief("review", "web#2") + m.brief("look-after", "web#1")).not.toContain("CodeRabbit");
  });
  test("is there as soon as it has been seen once", () => {
    const m = lines(pull("web#1"), pull("web#2", { rabbit: { title: "Finished" } }));
    expect(m.pull("web#1")?.rabbit?.state).toBe("none");
    expect(m.brief("look-after", "web#1")).toContain("CodeRabbit and the team");
  });
});

describe("the machine with the agents", () => {
  const serve = (s: Store) =>
    createApp({ store: s, auth: async () => "agent", poke: () => {}, look: async () => {}, dist: "/no", webhookSecret: "", pollMs: 1 });
  const poll = async (s: Store, q: string) =>
    (await serve(s)(new Request(`http://x/api/dispatch/poll?v=5${q}`))).json() as Promise<{ org: string }>;
  test("says its name, and the user's own name for it wins", async () => {
    const s = new Store(":memory:", SETTINGS);
    expect(s.box).toBe(MACHINE);
    expect((await poll(s, "")).org).toBe("Acme");
    expect(s.box).toBe(MACHINE);
    await poll(s, "&host=anna-mini");
    expect(s.box).toBe("anna-mini");
    await poll(s, "&host=something-else");
    expect(s.box).toBe("anna-mini");
    await poll(s, "&name=Big%20Box");
    expect(s.box).toBe("Big Box");
    await poll(s, "&name=%3Cb%3E");
    expect(s.box).toBe("Big Box");
  });
  test("a new name is news for open pages, the same one isn't", async () => {
    const s = new Store(":memory:", SETTINGS);
    s.heard("5");
    let told = 0;
    s.onNews(() => told++);
    s.heard("5", Date.now(), { name: "Box" });
    expect(told).toBe(1);
    s.heard("5", Date.now(), { name: "Box" });
    expect(told).toBe(1);
  });
  test("is in what the page says", () => {
    const s = new Store(":memory:", SETTINGS);
    s.saveRaw([issue("web#1")]);
    const r = s.addRun({ kind: "work", on: "web#1", title: "x", brief: "x" });
    expect(doing(r, s.box).text).toBe("Agent waits for your machine");
    expect([atStart(s.box), atStart("anna-mini")]).toEqual(["Your machine", "anna-mini"]);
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
  const r = s.addRun({ kind: "work", on: "web#1", title: "x", brief: s.model().brief("work", "web#1") });
  expect(fullBrief(s.model(), r)).toContain("https://github.com/Acme/web/issues/1");
});
