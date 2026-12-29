/** From an empty container to a working Lines, and from a personal token to the App. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "../src/server/env";
import { origin } from "../src/server/env";
import { reachable } from "../src/server/github-app";
import { createLines } from "../src/server/lines";
import { hookProblem } from "../src/server/status";
import { isBlank, Store } from "../src/server/store";
import type { SetupState, StatusInfo, World } from "../src/shared/types";
import { GitHub } from "./github";
import { issue, pull } from "./helpers";

const HOME = "https://lines.example.org";
const ENV: Env = {
  port: 0,
  host: "127.0.0.1",
  db: "",
  org: "",
  me: "",
  url: "",
  githubToken: "",
  skipRepos: [],
  privateRepos: false,
  pollSeconds: 3600,
  webhookSecret: "",
  auth: "code",
  accessTeam: "",
  accessAud: "",
  emails: [],
  agentToken: "agent-token-agent-token-agent",
  widgetToken: "",
};

let dir: string;
let gh: GitHub;
let mocks: { mockRestore(): void }[];
let running: ReturnType<typeof createLines>[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lines-"));
  writeFileSync(join(dir, "index.html"), "the page");
  gh = new GitHub();
  gh.raws = [issue("web#1", { title: "First" }), pull("web#2"), issue("api#3")];
  running = [];
  mocks = [
    spyOn(globalThis, "fetch").mockImplementation(gh.fetch as never),
    spyOn(Bun, "sleep").mockResolvedValue(undefined),
    spyOn(console, "error").mockImplementation(() => {}),
    spyOn(console, "log").mockImplementation(() => {}),
  ];
});
afterEach(async () => {
  for (const l of running) await l.close();
  for (const m of mocks) m.mockRestore();
  rmSync(dir, { recursive: true });
});

/** Lines, and a browser that keeps its cookie. */
function open(settings: Partial<Env> = {}, origin = HOME) {
  const lines = createLines({ ...ENV, db: join(dir, "lines.sqlite"), ...settings }, dir);
  running.push(lines);
  let cookie = "";
  const call = async (method: string, to: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await lines.handle(
      new Request(new URL(to, origin), {
        method,
        headers: { ...(cookie && { cookie }), ...(method !== "GET" && { "x-lines": "1", origin }), ...headers },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
        redirect: "manual",
      }),
    );
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0] as string;
    const packed = res.headers.get("content-encoding") === "gzip";
    const text = packed ? new TextDecoder().decode(Bun.gunzipSync(await res.arrayBuffer())) : await res.text();
    return {
      status: res.status,
      to: res.headers.get("location"),
      set,
      text,
      data: (/^[[{]/.test(text) ? JSON.parse(text) : null) as never,
    };
  };
  const setup = async () => (await call("GET", "/api/setup")).data as SetupState;
  const signIn = async (code = lines.codes?.make()) => call("POST", "/api/setup/code", { code });
  const form = async (org?: string) => {
    const r = await call("POST", "/api/setup/app", { org });
    expect(r.status).toBe(200);
    return r.data as { action: string; manifest: string };
  };
  /** Everything an owner does, as fast as they can. */
  const connect = async (org?: string, repos?: string[]) => {
    const created = await call("GET", gh.create(await form(org)));
    return call("GET", gh.install(created.to as string, origin, repos));
  };
  const world = async () => (await call("GET", "/api/world")).data as World;
  const status = async () => (await call("GET", "/api/status")).data as StatusInfo;
  const read = async () => {
    await until(() => !!lines.store && !!lines.store.sync.at && !lines.store.sync.busy);
  };
  return { lines, call, setup, signIn, form, connect, world, status, read, forgetCookie: () => (cookie = "") };
}
async function until(ok: () => boolean) {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(ok()).toBe(true);
}

describe("an empty container", () => {
  test("becomes a working Lines without a setting", async () => {
    const l = open();
    expect(await l.setup()).toMatchObject({ step: "code", org: null });
    await l.signIn();
    expect(await l.setup()).toMatchObject({ step: "org" });

    // The name comes back as GitHub writes it.
    const form = await l.form("acme");
    expect(form.action).toStartWith("https://github.com/organizations/Acme/settings/apps/new?state=");
    const created = await l.call("GET", gh.create(form));
    expect([created.status, created.to]).toEqual([
      303,
      expect.stringContaining("https://github.com/apps/lines-for-acme/installations/new?state="),
    ]);
    expect(await l.setup()).toMatchObject({ step: "install", org: "Acme", app: { name: "Lines for Acme" } });

    const back = await l.call("GET", gh.install(created.to as string, HOME));
    expect([back.status, back.to]).toEqual([303, "/"]);
    expect(await l.setup()).toMatchObject({ step: "done", problem: null });
    await l.read();
    const w = await l.world();
    expect(w).toMatchObject({ org: "Acme", me: "anna", sync: { error: null } });
    expect(w.items.map((i) => i.key).sort()).toEqual(["api#3", "web#1", "web#2"]);
  });

  test("asks GitHub for an App that can only read, and no code", async () => {
    const l = open();
    await l.signIn();
    const m = JSON.parse((await l.form("Acme")).manifest);
    expect(new Set(Object.values(m.default_permissions))).toEqual(new Set(["read"]));
    expect(Object.keys(m.default_permissions)).not.toContain("contents");
    expect(m).toMatchObject({
      public: false,
      redirect_url: `${HOME}/setup/created`,
      callback_urls: [`${HOME}/auth/github`],
      hook_attributes: { url: `${HOME}/webhooks/github` },
    });
  });

  test("goes on after a restart at every step", async () => {
    let l = open();
    const again = async () => {
      await l.lines.close();
      running.pop();
      l = open();
      return l.signIn();
    };
    await l.signIn();
    const created = await l.call("GET", gh.create(await l.form("Acme")));
    await again();
    expect(await l.setup()).toMatchObject({ step: "install", org: "Acme" });
    // Installed in another browser, for example by an owner who had to approve it. Then only the person is missing.
    gh.install(created.to as string, HOME);
    const who = await l.setup();
    expect(who).toMatchObject({ step: "who" });
    await again();
    const { url } = (await l.setup()).app as { url: string };
    expect(new URL(url).searchParams.get("redirect_uri")).toBe(`${HOME}/auth/github`);
    await l.call("GET", `/auth/github?code=who&state=${new URL(url).searchParams.get("state")}`);
    expect(await l.setup()).toMatchObject({ step: "done" });
    await again();
    await l.read();
    expect((await l.world()).me).toBe("anna");
  });

  test("two looks at the same moment set it up once", async () => {
    const l = open({ me: "anna" });
    await l.signIn();
    const created = await l.call("GET", gh.create(await l.form("Acme")));
    gh.install(created.to as string, HOME);
    const steps = await Promise.all([l.setup(), l.setup(), l.setup()]);
    expect(steps.map((s) => s.step)).toEqual(["done", "done", "done"]);
    await l.read();
    await new Promise((r) => setTimeout(r, 40));
    expect(gh.reads).toEqual({ full: 1, minute: 0 });
  });

  test("shows a page when there is nothing to show yet", async () => {
    gh.raws = [];
    const l = open();
    await l.signIn();
    await l.connect("Acme");
    await l.read();
    const w = await l.world();
    // What the page goes by, see `ready` in App.tsx.
    expect([w.items.length, w.sync.error, !!w.sync.at]).toEqual([0, null, true]);
  });

  test("accepts GitHub's first webhook, which comes before it's done", async () => {
    const l = open();
    const hook = (secret: string) =>
      l.call("POST", "/webhooks/github", "{}", {
        "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update("{}").digest("hex")}`,
      });
    expect((await hook("hook-secret")).status).toBe(404);
    await l.signIn();
    await l.call("GET", gh.create(await l.form("Acme")));
    expect([(await hook("hook-secret")).status, (await hook("other")).status]).toEqual([202, 401]);
  });

  test("has no webhook where GitHub can't reach it", async () => {
    const l = open({}, "http://localhost:4000");
    await l.signIn();
    const m = JSON.parse((await l.form("Acme")).manifest);
    expect([m.hook_attributes, m.default_events]).toEqual([undefined, undefined]);
    await l.connect("Acme");
    await l.read();
    expect((await l.status()).hooks).toMatchObject({ on: false, problem: expect.stringContaining("can’t reach http://localhost:4000") });
    expect((await l.call("POST", "/webhooks/github", "{}")).status).toBe(404);
  });
});

describe("the door", () => {
  test("shows nothing but itself", async () => {
    const l = open();
    expect((await l.call("GET", "/")).text).toBe("the page");
    for (const [method, path] of [
      ["GET", "/api/world"],
      ["GET", "/api/status"],
      ["POST", "/api/setup/app"],
      ["GET", "/setup/created?code=created&state=x"],
      ["GET", "/auth/github?code=who&state=x"],
    ] as const)
      expect([path, await l.call(method, path, method === "POST" ? { org: "Acme" } : undefined)]).toMatchObject([
        path,
        { status: 401, data: { door: true } },
      ]);
    expect(gh.calls).toEqual([]);
  });

  test("takes each code once, however it's typed, and stores neither codes nor cookies", async () => {
    const l = open();
    const code = l.lines.codes?.make() as string;
    expect(code).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    expect((await l.signIn("AAAA-AAAA-AAAA")).status).toBe(403);
    const right = await l.signIn(` ${code.toLowerCase().replaceAll("-", " ")} `);
    expect(right.set).toMatch(/HttpOnly; SameSite=Lax; .*Secure/);
    expect((await l.signIn(code)).status).toBe(403);
    const token = /lines-session=([\w-]+)/.exec(right.set ?? "")?.[1] as string;
    const file = readFileSync(join(dir, "lines.sqlite"), "latin1");
    expect([file.includes(token), file.includes(code.replaceAll("-", ""))]).toEqual([false, false]);
    // A page that is served without TLS couldn't use a cookie that asks for it.
    const plain = open({ db: join(dir, "b.sqlite") }, "http://localhost:4000");
    expect((await plain.signIn()).set).not.toContain("Secure");
  });

  test("a new code replaces the last one, and an old one runs out", async () => {
    const l = open();
    const first = l.lines.codes?.make(10);
    const second = l.lines.codes?.make(-1);
    expect((await l.signIn(first)).status).toBe(403);
    expect((await l.signIn(second)).status).toBe(403);
  });

  test("a code that is left in the log is worth nothing once Lines is set up", async () => {
    const l = open();
    await l.signIn();
    // As after a restart, which logs a new one although this browser is still signed in.
    const left = l.lines.codes?.make();
    await l.connect("Acme");
    await l.read();
    expect((await l.signIn(left)).status).toBe(403);
  });
  test("another site can't use it", async () => {
    const l = open();
    await l.signIn();
    const forged = await l.call("POST", "/api/setup/app", { org: "Acme" }, { "x-lines": "" });
    expect(forged.status).toBe(403);
  });

  test("stays shut once Lines is set up", async () => {
    const l = open();
    await l.signIn();
    await l.connect("Acme");
    await l.read();
    expect((await l.call("GET", "/api/world")).status).toBe(200);
    l.forgetCookie();
    expect(await l.call("GET", "/api/world")).toMatchObject({ status: 401, data: { door: true } });
    expect(await l.setup()).toEqual({ step: "code", org: null, app: null, problem: null });
    // Agents have a token of their own.
    const agent = { authorization: `Bearer ${ENV.agentToken}` };
    expect((await l.call("GET", "/api/widget", undefined, agent)).status).toBe(200);
    expect((await l.call("POST", "/api/setup/app", {}, agent)).status).toBe(403);
    await l.signIn();
    expect((await l.call("GET", "/api/world")).status).toBe(200);
  });

  test("isn't there behind Cloudflare Access", async () => {
    const l = open({ auth: "access", accessTeam: "team.example", accessAud: "aud" });
    for (const path of ["/", "/api/setup", "/api/world"]) expect((await l.call("GET", path)).status).toBe(401);
    expect((await l.call("POST", "/api/setup/code", { code: "AAAA-AAAA-AAAA" })).status).toBe(403);
    expect((await l.call("GET", "/healthz")).status).toBe(200);
  });
});

describe("what can go wrong on the way", () => {
  test("a name that isn't an organization", async () => {
    const l = open();
    await l.signIn();
    for (const [org, says] of [
      ["nobody-there", "no organization called nobody-there"],
      ["https://github.com/Acme", "only the name"],
      ["a/b?c", "only the name"],
      ["", "Type the name"],
    ] as const)
      expect(await l.call("POST", "/api/setup/app", { org })).toMatchObject({
        status: 409,
        data: { error: expect.stringContaining(says) },
      });
  });

  test("a way back that Lines didn't send anybody on", async () => {
    const l = open();
    await l.signIn();
    const url = new URL(gh.create(await l.form("Acme")));
    url.searchParams.set("state", "guessed");
    expect((await l.call("GET", url.href)).to).toBe("/");
    expect(await l.setup()).toMatchObject({ step: "org", problem: expect.stringContaining("too old") });
    expect(gh.calls).not.toContain("POST /app-manifests/created/conversions");
  });
  test("the same way back twice", async () => {
    const l = open();
    await l.signIn();
    const way = gh.create(await l.form("Acme"));
    await l.call("GET", way);
    await l.call("GET", way);
    expect(await l.setup()).toMatchObject({ step: "install", problem: expect.stringContaining("too old") });
  });
  test("an owner has to approve it first", async () => {
    const l = open();
    await l.signIn();
    const created = await l.call("GET", gh.create(await l.form("Acme")));
    const state = new URL(created.to as string).searchParams.get("state");
    await l.call("GET", `/auth/github?code=who&setup_action=request&state=${state}`);
    expect(await l.setup()).toMatchObject({ step: "install", problem: expect.stringContaining("approve") });
    gh.installed = ["web"];
    expect(await l.setup()).toMatchObject({ step: "done", problem: null });
  });
  test("the App is deleted before it's installed, because it was for the wrong organization", async () => {
    const l = open();
    await l.signIn();
    await l.call("GET", gh.create(await l.form("Acme")));
    expect(await l.setup()).toMatchObject({ step: "install", org: "Acme", app: { settings: expect.stringContaining("/settings/apps/") } });
    gh.app = null;
    // It asks for the name again.
    expect(await l.setup()).toMatchObject({ step: "org", org: null, problem: expect.stringContaining("isn’t on GitHub any more") });
    gh.org = "Umbrella";
    await l.connect("umbrella");
    await l.read();
    expect((await l.world()).org).toBe("Umbrella");
  });
  test("LINES_ORG changes halfway", async () => {
    const first = open({ org: "Acme" });
    await first.signIn();
    const created = await first.call("GET", gh.create(await first.form()));
    await first.lines.close();
    running.pop();
    const l = open({ org: "Umbrella" });
    await l.signIn();
    await l.call("GET", gh.install(created.to as string, HOME));
    expect(await l.call("GET", "/api/setup")).toMatchObject({
      status: 502,
      data: { error: expect.stringContaining("LINES_ORG says Umbrella") },
    });
    // It didn't take that for done.
    expect(l.lines.store).toBeNull();
  });
  test("the store doesn't open", async () => {
    const l = open();
    await l.signIn();
    const db = join(dir, "lines.sqlite");
    const created = await l.call("GET", gh.create(await l.form("Acme")));
    const newer = new Database(db);
    newer.run("PRAGMA user_version=999");
    expect((await l.call("GET", gh.install(created.to as string, HOME))).status).toBe(500);
    newer.run("PRAGMA user_version=1");
    newer.close();
    expect(await l.setup()).toMatchObject({ step: "done" });
    await l.read();
    expect((await l.world()).items).toHaveLength(3);
  });
  test("a clock that is wrong isn't a deleted App", async () => {
    const l = open();
    await l.signIn();
    await l.connect("Acme");
    await l.read();
    // A few minutes don't matter.
    for (const minutes of [4, -4]) {
      gh.clock = minutes * 60_000;
      expect(await l.status()).toMatchObject({ problems: [], app: { gone: false } });
    }
    for (const minutes of [12, -12]) {
      gh.clock = minutes * 60_000;
      expect(await l.status()).toMatchObject({ app: { gone: false, install: null }, problems: [expect.stringContaining("clock")] });
      // A new App would take the place of the keys of this one, and nobody can get those again.
      expect((await l.call("POST", "/api/setup/app", {})).status).not.toBe(200);
    }
  });
  test("the page is open at another address than the settings say", async () => {
    const l = open({ url: HOME }, "http://192.168.1.4:3000");
    await l.signIn();
    expect(await l.call("POST", "/api/setup/app", { org: "Acme" })).toMatchObject({
      status: 409,
      data: { error: expect.stringContaining(HOME) },
    });
  });
  test("there is an App already, unless somebody deleted it", async () => {
    const l = open();
    await l.signIn();
    await l.connect("Acme");
    await l.read();
    expect(await l.call("POST", "/api/setup/app", {})).toMatchObject({ status: 409 });
    gh.app = null;
    gh.installed = null;
    expect((await l.status()).app).toMatchObject({ gone: true, install: null });
    await l.connect();
    expect((await l.status()).app).toMatchObject({ gone: false, install: null });
  });
});

describe("a Lines that used a personal token", () => {
  const TOKEN = { githubToken: "a-personal-token", auth: "off" as const, org: "Acme", me: "luigi" };
  test("moves over while it runs, and loses nothing", async () => {
    const l = open(TOKEN);
    await l.read();
    expect(await l.setup()).toMatchObject({ step: "done" });
    expect(await l.status()).toMatchObject({ by: "token", app: null, leftover: false });
    l.lines.store?.first.note("web#1", "mine");

    const created = await l.call("GET", gh.create(await l.form()));
    // There, but not installed: the token goes on.
    expect(await l.status()).toMatchObject({ by: "token", app: { install: expect.stringContaining("installations/new") } });
    gh.calls = [];
    const back = await l.call("GET", gh.install(created.to as string, HOME));
    expect(back.to).toBe("/#status");
    await until(() => l.lines.store?.get("fullGiven") !== "");
    expect(await l.status()).toMatchObject({ by: "app", leftover: true, read: { error: null }, problems: [] });
    const w = await l.world();
    // Whose dashboard it is doesn't change with who installs the App.
    expect(w).toMatchObject({ me: "luigi", mine: { "web#1": "mine" } });
    expect(w.items).toHaveLength(3);
    expect(gh.calls).not.toContain("GET /user");
  });
  test("goes over by itself when an owner approves the App later", async () => {
    const l = open(TOKEN);
    await l.read();
    await l.call("GET", gh.create(await l.form()));
    gh.installed = ["web"];
    await l.call("POST", "/api/sync");
    await until(() => l.lines.store?.size === 2);
    expect(await l.status()).toMatchObject({ by: "app", read: { error: null } });
  });
  test("closes a file that everybody could read", async () => {
    const db = join(dir, "lines.sqlite");
    new Store(db, { org: "Acme", me: "luigi" }).db.close();
    chmodSync(db, 0o644);
    open(TOKEN);
    expect(statSync(db).mode & 0o777).toBe(0o600);
  });
  test("still says what is missing in the settings", () => {
    expect(() => open({ ...TOKEN, me: "" })).toThrow("LINES_ME is not set");
  });
});

describe("reading with the App", () => {
  async function ready(repos?: string[]) {
    const l = open();
    await l.signIn();
    await l.connect("Acme", repos);
    await l.read();
    return { ...l, store: l.lines.store as Store };
  }
  const sync = async (l: { call: ReturnType<typeof open>["call"] }, done: () => boolean) => {
    await l.call("POST", "/api/sync");
    await until(done);
  };
  const hook = (l: { call: ReturnType<typeof open>["call"] }, body: unknown, secret = "hook-secret") => {
    const text = JSON.stringify(body);
    const signature = `sha256=${createHmac("sha256", secret).update(text).digest("hex")}`;
    return l.call("POST", "/webhooks/github", text, { "x-hub-signature-256": signature });
  };

  test("only the repos that it was given, and everything again when that changes", async () => {
    const l = await ready(["web", "secret"]);
    expect((await l.world()).items.map((i) => i.key).sort()).toEqual(["web#1", "web#2"]);
    expect((await l.status()).repos).toEqual({
      read: ["web"],
      left: [
        { name: "api", why: "the App wasn’t given it" },
        { name: "secret", why: "it’s private" },
      ],
    });
    gh.installed = ["api"];
    await sync(l, () => l.store.size === 1);
    expect((await l.world()).items.map((i) => i.key)).toEqual(["api#3"]);
    const { full } = gh.reads;
    const { minute } = gh.reads;
    await sync(l, () => gh.reads.minute > minute);
    expect(gh.reads.full).toBe(full);
  });

  test("keeps what it has when GitHub lists no repos, or not all", async () => {
    const l = await ready();
    gh.installed = [];
    await sync(l, () => !!l.store.sync.error);
    expect([l.store.size, l.store.sync.error]).toEqual([3, expect.stringContaining("wasn't given any repos")]);
  });

  test("keeps everything when only one of GitHub's lists knows a repo's new name", async () => {
    const l = await ready();
    const web = gh.repos[0] as (typeof gh.repos)[number];
    web.name = "website";
    gh.installed = ["website", "api"];
    gh.behind = { website: "web" };
    await sync(l, () => !!l.store.sync.error);
    expect([l.store.size, l.store.sync.error]).toEqual([3, expect.stringContaining("website")]);
    expect(l.store.get("fullGiven")).toContain('"web"');
  });

  test("keeps everything when a repo gets another name in the middle of a read", async () => {
    const l = await ready();
    gh.moving = { web: "website" };
    // Another repo less, so that everything is read again.
    gh.installed = ["web"];
    await sync(l, () => !!l.store.sync.error);
    expect([l.store.size, l.store.sync.error]).toEqual([3, expect.stringContaining("another name")]);
  });

  test("keeps everything while the App is suspended or gone", async () => {
    const l = await ready();
    gh.suspended = true;
    gh.valid = gh.token;
    await sync(l, () => !!l.store.sync.error);
    await sync(l, () => !!l.store.sync.error?.includes("suspended"));
    gh.suspended = false;
    await sync(l, () => !l.store.sync.error);
    gh.app = null;
    gh.valid = gh.token;
    await sync(l, () => !!l.store.sync.error);
    await sync(l, () => !!l.store.sync.error?.includes("deleted it"));
    expect(l.store.size).toBe(3);
  });

  test("gets a new token when GitHub refuses the last one", async () => {
    const l = await ready();
    const { minute } = gh.reads;
    gh.valid = gh.token;
    // The list of repos comes first and fails once. The next read has a new token.
    await sync(l, () => !!l.store.sync.error);
    await sync(l, () => gh.reads.minute > minute && !l.store.sync.error);
    expect(gh.token).toBe(2);
  });

  test("a webhook with the App's own secret makes it look, and a crowd of them only once for now", async () => {
    const l = await ready();
    expect((await hook(l, {}, "somebody else's")).status).toBe(401);
    expect((await l.status()).hooks).toMatchObject({ on: true, at: null, problem: null });
    const { minute } = gh.reads;
    for (let i = 0; i < 12; i++) {
      expect((await hook(l, { action: "completed" })).status).toBe(202);
      // Long enough for a read, so that only the pause between two can hold the next one back.
      await new Promise((r) => setTimeout(r, 8));
    }
    expect(gh.reads.minute).toBe(minute + 1);
    expect((await l.status()).hooks.at).not.toBeNull();
  });

  test("a webhook about a link reads that issue, and nobody else's", async () => {
    const l = await ready();
    const i = gh.raws[0] as ReturnType<typeof issue>;
    // GitHub doesn't count a link as an update.
    gh.raws[0] = { ...i, blockedBy: { nodes: [{ number: 3, repository: { name: "api" } }] } };
    gh.raws.push(issue("web#99", { title: "From another organization", updated: "2020-01-01T00:00:00Z" }));
    await hook(l, { action: "blocked_by_added", blocked_issue: { node_id: "web#1" }, blocking_issue: { node_id: "web#99" } });
    await until(() => l.store.links("web#1") !== undefined && (l.store.raw("web#1") as typeof i).blockedBy.nodes.length === 1);
    expect(l.store.raw("web#99")).toBeUndefined();
  });

  test("says what is in the way", async () => {
    const l = await ready();
    gh.deliveries = [{ delivered_at: new Date().toISOString(), event: "issues", status_code: 302 }];
    delete gh.permissions.checks;
    expect(await l.status()).toMatchObject({
      by: "app",
      hooks: { problem: expect.stringContaining("Let /webhooks/github through") },
      problems: [expect.stringContaining("“checks”")],
      quota: { left: 4900, limit: 5000 },
      app: { repos: "https://github.com/organizations/Acme/settings/installations/7" },
    });
    gh.installed = null;
    expect((await l.status()).app).toMatchObject({ gone: false, install: expect.stringContaining("installations/new") });
  });

  test("never gives its keys away", async () => {
    const l = await ready();
    await l.call("POST", "/api/sync");
    const said = await Promise.all(["/api/world", "/api/status", "/api/setup", "/api/widget"].map((p) => l.call("GET", p)));
    for (const { text } of said) expect(text).not.toMatch(/PRIVATE KEY|client-secret|hook-secret|installed-\d|sessions/);
  });
});

describe("small things", () => {
  test("an address that GitHub can reach", () => {
    const yes = ["https://lines.example.org", "https://lines.example.org:8443", "https://172.15.0.1", "https://100.128.0.1"];
    const no = [
      "http://lines.example.org",
      "https://localhost",
      "https://nayru",
      "https://nas.local",
      "https://10.0.0.4",
      "https://172.16.0.1:7031",
      "https://192.168.1.2",
      "https://100.64.1.1",
      "https://[::1]:3000",
    ];
    expect(yes.filter((u) => !reachable(u))).toEqual([]);
    expect(no.filter(reachable)).toEqual([]);
  });
  test("an address is written as browsers do", () => {
    expect(["https://Lines.Example.org", "https://a.org:443", "https://a.org/x", "a.org", ""].map(origin)).toEqual([
      "https://lines.example.org",
      "https://a.org",
      "https://a.org/x",
      "a.org",
      "",
    ]);
  });
  test("what a webhook's fate means", () => {
    const at = "2026-01-01T00:00:00Z";
    expect(hookProblem(undefined)).toBeNull();
    expect(hookProblem({ at, event: "ping", code: 202 })).toBeNull();
    expect(hookProblem({ at, event: "ping", code: 401 })).toContain("signature");
    expect(hookProblem({ at, event: "ping", code: 502 })).toContain("HTTP 502");
    expect(hookProblem({ at, event: "ping", code: 0 })).toContain("no answer");
  });
  test("looking whether a database is blank leaves it as it is", () => {
    const path = join(dir, "c.sqlite");
    const none = { org: "", me: "" };
    expect([isBlank(path, none), isBlank(path, { org: "Acme", me: "me" })]).toEqual([true, false]);
    new Store(path, { org: "Acme", me: "me" }).db.close();
    expect(isBlank(path, none)).toBe(false);
  });
});
