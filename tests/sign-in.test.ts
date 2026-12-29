/** Signing in with GitHub, who gets in, and what is left of somebody who doesn't any more. */
import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubApp } from "../src/server/github-app";
import { checkMembers } from "../src/server/members";
import type { Person } from "../src/server/person";
import { Store } from "../src/server/store";
import type { Task } from "../src/shared/types";
import { browser, dir, ENV, fresh, gh, HOME, open, running } from "./browser";
import { dispatcher } from "./helpers";

fresh();
const AGENT = { authorization: `Bearer ${ENV.agentToken}` };

/** Anna has set it up, and is the first admin. */
async function ready() {
  const l = open();
  await l.signIn();
  await l.connect("Acme");
  await l.read();
  const store = l.lines.store as Store;
  const as = (login: string) => store.everybody().find((p) => p.login === login) as Person;
  /** Somebody in a browser of their own. */
  const join = async (login: string) => {
    const b = browser(l.lines);
    expect((await b.github(login)).to).toBe("/");
    return b;
  };
  return { ...l, store, as, join };
}
const todo = (o: Partial<Task> = {}) => ({
  ...{ title: "Ask", why: "", detail: "", assignee: null, asks: null, plan: "other", from: null, gates: [], message: null },
  ...{ origin: "person" as const, run: null, ...o },
});

describe("signing in", () => {
  test("gives every member an account of their own, and the first one is the admin", async () => {
    const l = await ready();
    expect(await l.world()).toMatchObject({ me: "anna", admin: true });
    const marco = await l.join("marco");
    expect(await marco.world()).toMatchObject({ me: "marco", admin: false, runs: [] });
    expect((await marco.world()).items).toHaveLength(3);
    // On the phone, too, it's the same account.
    const phone = await l.join("marco");
    expect(await phone.world()).toMatchObject({ me: "marco" });
    expect(l.store.members().map((x) => [x.login, x.admin, x.out])).toEqual([
      ["anna", true, null],
      ["marco", false, null],
    ]);
  });

  test("asks GitHub only for a name, and keeps nothing that opens anything", async () => {
    const l = await ready();
    const b = browser(l.lines);
    const { url } = (await b.call("POST", "/api/sign-in")).data as { url: string };
    const to = new URL(url);
    expect(to.origin + to.pathname).toBe("https://github.com/login/oauth/authorize");
    expect([...to.searchParams.keys()].sort()).toEqual(["client_id", "code_challenge", "code_challenge_method", "redirect_uri", "state"]);
    const [way] = [...b.jar.values()];
    // What GitHub and the browser's history get to see doesn't say what the browser keeps.
    expect(url).not.toContain(way as string);
    const back = await b.call("GET", gh.authorize(url));
    const cookies = back.set?.split("\n") ?? [];
    const session = cookies.find((c) => c.startsWith("__Host-lines-session=")) as string;
    expect(session).toMatch(/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
    const files = ["lines.sqlite", "lines.sqlite-wal"].map((f) => readFileSync(join(dir, f), "latin1")).join("");
    const token = /=([\w-]+)/.exec(session)?.[1] as string;
    expect([files.includes(token), files.includes(way as string), files.includes("of-a-person")]).toEqual([false, false, false]);
    expect([...b.jar.keys()]).toEqual(["__Host-lines-session"]);
  });

  test("only ends in the browser that it began in", async () => {
    const l = await ready();
    const [marco, eve] = [browser(l.lines), browser(l.lines)];
    const begin = async (b: typeof eve) => ((await b.call("POST", "/api/sign-in")).data as { url: string }).url;
    // Eve sends Marco the last part of her own way, so that he would work in her account.
    gh.members.push("eve");
    gh.login = "eve";
    const hers = gh.authorize(await begin(eve));
    expect((await marco.call("GET", hers)).to).toBe("/?sign-in=old");
    await begin(marco);
    expect((await marco.call("GET", hers)).to).toBe("/?sign-in=old");
    expect((await marco.call("GET", "/api/world")).status).toBe(401);
    // Nor does the way without a cookie, or one with nothing on it.
    for (const q of ["", "?code=who", "?code=who&state=", "?code=who&state=null"])
      expect((await browser(l.lines).call("GET", `/auth/github${q}`)).to).toBe("/?sign-in=old");
    expect(l.store.members()).toHaveLength(1);
    // Somebody who is signed in already stays who they are.
    expect((await l.call("GET", hers)).to).toBe("/#status");
    expect((await l.world()).me).toBe("anna");
  });

  test("with a code from GitHub that somebody else got is worth nothing", async () => {
    const l = await ready();
    const [marco, eve] = [browser(l.lines), browser(l.lines)];
    const url = async (b: typeof eve) => ((await b.call("POST", "/api/sign-in")).data as { url: string }).url;
    // The code was made for Marco's way. On Eve's own way it doesn't fit.
    gh.login = "marco";
    gh.authorize(await url(marco));
    const state = new URL(await url(eve)).searchParams.get("state");
    expect((await eve.call("GET", `/auth/github?code=who&state=${state}`)).to).toBe("/?sign-in=github");
    expect((await eve.call("GET", "/api/world")).status).toBe(401);
  });

  test("works from two tabs, and saying no on GitHub is no error", async () => {
    const l = await ready();
    const b = browser(l.lines);
    const url = async () => ((await b.call("POST", "/api/sign-in")).data as { url: string }).url;
    const [one, two] = [await url(), await url()];
    expect(new URL(one).searchParams.get("state")).toBe(new URL(two).searchParams.get("state"));
    gh.login = "marco";
    expect((await b.call("GET", gh.authorize(one))).to).toBe("/");
    // The second tab arrives late, and is where it wanted to go.
    expect((await b.call("GET", gh.authorize(two))).to).toBe("/");
    const other = browser(l.lines);
    const state = new URL(((await other.call("POST", "/api/sign-in")).data as { url: string }).url).searchParams.get("state");
    const no = await other.call("GET", `/auth/github?error=access_denied&state=${state}`);
    expect([no.to, other.jar.size]).toEqual(["/", 0]);
  });

  test("begins where GitHub sends people back to", async () => {
    const l = await ready();
    const inside = browser(l.lines, "http://192.168.1.4:3000");
    expect(await inside.call("POST", "/api/sign-in")).toMatchObject({ status: 200, data: { url: `${HOME}/` } });
    expect(inside.jar.size).toBe(0);
    // A form on another site can't send anybody on their way.
    expect((await browser(l.lines).call("POST", "/api/sign-in", undefined, { "x-lines": "" })).status).toBe(403);
  });

  test("isn't for people outside the organization, or while GitHub doesn't say", async () => {
    const l = await ready();
    const eve = browser(l.lines);
    expect((await eve.github("eve")).to).toBe("/?sign-in=member");
    gh.invited = ["eve"];
    expect((await eve.github("eve")).to).toBe("/?sign-in=member");
    // Marco's old login, which Eve has now. GitHub's answer is about another number.
    gh.members.push("eve");
    const ids = gh.ids;
    gh.ids = { ...ids, eve: 67 };
    const { url } = (await eve.call("POST", "/api/sign-in")).data as { url: string };
    const way = gh.authorize(url);
    const real = gh.fetch;
    const swapped = spyOn(globalThis, "fetch").mockImplementation((async (i: string, o: RequestInit) => {
      const res = await real(i, o);
      return String(i).includes("/memberships/") ? Response.json({ state: "active", user: { id: 1 } }) : res;
    }) as never);
    expect((await eve.call("GET", way)).to).toBe("/?sign-in=member");
    swapped.mockImplementation(real as never);
    gh.broken = 403;
    expect((await eve.github("eve")).to).toBe("/?sign-in=github");
    expect(l.store.members()).toHaveLength(1);
    expect(eve.jar.size).toBe(0);
  });

  test("ends after 30 days, and one person has at most 20 browsers", async () => {
    const l = await ready();
    const { sessions, first } = l.store;
    const all = Array.from({ length: 22 }, () => sessions.make(first.id));
    expect(all.map((t) => !!sessions.owner(t))).toEqual([false, false, ...Array(20).fill(true)]);
    const marco = await l.join("marco");
    l.store.db.query("UPDATE sessions SET until=?").run(new Date(Date.now() - 1).toISOString());
    expect((await marco.call("GET", "/api/world")).status).toBe(401);
    sessions.make(first.id);
    expect(l.store.db.query("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 1 });
  });

  test("again, as somebody else, ends what was there before", async () => {
    const l = await ready();
    const b = await l.join("marco");
    const before = new Map(b.jar);
    await b.github("luigi");
    expect((await b.world()).me).toBe("luigi");
    b.jar.clear();
    for (const [k, v] of before) b.jar.set(k, v);
    expect((await b.call("GET", "/api/world")).status).toBe(401);
  });
});

describe("signing out", () => {
  test("ends it in this browser, or in all of them, and for nobody else", async () => {
    const l = await ready();
    const [mac, phone, tablet] = [await l.join("marco"), await l.join("marco"), await l.join("marco")];
    const old = new Map(mac.jar);
    expect((await mac.call("POST", "/api/account/sign-out", {})).status).toBe(200);
    expect(mac.jar.size).toBe(0);
    for (const [k, v] of old) mac.jar.set(k, v);
    const in_ = async () => Promise.all([mac, phone, tablet, l].map(async (b) => (await b.call("GET", "/api/world")).status));
    expect(await in_()).toEqual([401, 200, 200, 200]);
    await phone.call("POST", "/api/account/sign-out", { everywhere: true });
    expect(await in_()).toEqual([401, 401, 401, 200]);
  });

  test("closes the stream of a page that stays open", async () => {
    const l = await ready();
    const marco = await l.join("marco");
    const cookie = [...marco.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await l.lines.handle(new Request(`${HOME}/api/events`, { headers: { cookie } }));
    const r = (res.body as ReadableStream<Uint8Array>).getReader();
    await r.read();
    await r.read();
    await marco.call("POST", "/api/account/sign-out", { everywhere: true });
    l.store.changed();
    expect((await r.read()).done).toBe(true);
  });
});

describe("a code from the server", () => {
  test("opens Status when nobody can sign in, and nothing else", async () => {
    const l = await ready();
    const b = browser(l.lines);
    expect((await b.call("GET", "/api/status")).status).toBe(401);
    await b.signIn();
    expect(await b.setup()).toMatchObject({ step: "sign-in", opened: true, org: "Acme" });
    expect(await b.status()).toMatchObject({ by: "app", app: { gone: false } });
    for (const [method, path] of [
      ["GET", "/api/world"],
      ["GET", "/api/events"],
      ["GET", "/api/account"],
      ["GET", "/api/widget"],
      ["POST", "/api/runs"],
      ["POST", `/api/members/${l.store.first.id}`],
      ["POST", "/mcp"],
      ["GET", "/api/dispatch/poll"],
    ] as const)
      expect([path, (await b.call(method, path, method === "POST" ? {} : undefined)).status]).toEqual([path, 401]);
  });

  test("brings a deleted App back, and then people can sign in again", async () => {
    const l = await ready();
    gh.app = null;
    gh.installed = null;
    const b = browser(l.lines);
    await b.signIn();
    expect((await b.status()).app).toMatchObject({ gone: true });
    gh.login = "marco";
    await b.connect();
    expect(await b.world()).toMatchObject({ me: "marco", admin: true });
    // The dashboard was Anna's first, and the tokens in the settings stay hers.
    expect(l.store.first.login).toBe("anna");
    expect((await b.call("GET", "/api/widget", undefined, AGENT)).status).toBe(200);
  });

  test("makes whoever signs in after it an admin, once", async () => {
    const l = await ready();
    await l.join("marco");
    l.store.change(l.store.first, l.as("marco").id, { out: true });
    const b = browser(l.lines);
    expect((await b.github("marco")).to).toBe("/?sign-in=removed");
    await b.signIn();
    expect((await b.github("marco")).to).toBe("/");
    expect(await b.world()).toMatchObject({ me: "marco", admin: true });
    // The next person at this browser isn't anybody special.
    await b.call("POST", "/api/account/sign-out", {});
    await b.github("luigi");
    expect(await b.world()).toMatchObject({ me: "luigi", admin: false });
    // Still nobody from outside.
    const eve = browser(l.lines);
    await eve.signIn();
    expect((await eve.github("eve")).to).toBe("/?sign-in=member");
  });

  test("runs out after half a day", async () => {
    const l = await ready();
    const b = browser(l.lines);
    await b.signIn();
    const later = spyOn(Date, "now").mockReturnValue(Date.now() + 12.1 * 36e5);
    const { step, opened } = await b.setup();
    later.mockRestore();
    expect([step, opened]).toEqual(["sign-in", undefined]);
  });

  test("is needed to connect a Lines with a personal token, because nobody can sign in without an App", async () => {
    const l = open({ githubToken: "a-personal-token", org: "Acme", me: "luigi" });
    await l.read();
    expect(await l.setup()).toMatchObject({ step: "code" });
    await l.signIn();
    expect(await l.setup()).toMatchObject({ step: "org", org: "Acme", opened: true });
    expect(await l.status()).toMatchObject({ by: "token" });
    gh.login = "luigi";
    await l.connect();
    expect(await l.world()).toMatchObject({ me: "luigi", admin: true });
    expect(l.lines.store?.members()).toHaveLength(1);
  });
});

describe("whoever isn't in the organization any more", () => {
  const check = (l: { store: Store }) =>
    checkMembers(l.store, {
      members: async () => {
        const list = await gh.fetch("https://api.github.com/orgs/Acme/members?page=1", {
          headers: { authorization: "Bearer a-personal-token" },
        });
        if (!list.ok) throw new Error("GitHub didn't list the members");
        return new Map(((await list.json()) as { id: number; login: string }[]).map((m) => [m.id, m.login]));
      },
      hasLeft: async (id) => !gh.members.some((m) => gh.ids[m] === id),
    });

  test("loses the sessions and the box, their agents stop, and what they were on is free", async () => {
    const l = await ready();
    const marco = await l.join("marco");
    const [his, anna] = [l.as("marco"), l.store.first];
    dispatcher(l.store, "5", his);
    dispatcher(l.store, "5", anna);
    const run = his.addRun({ kind: "work", on: "web#1", title: "x", brief: "x", state: "working", thread: "th" });
    const task = anna.addTask(todo());
    his.takeTask(task.id);
    expect((await l.call("POST", "/api/runs", { kind: "work", on: "web#1" })).status).toBe(409);
    gh.members = gh.members.filter((m) => m !== "marco");
    await check(l);
    expect((await marco.call("GET", "/api/world")).status).toBe(401);
    expect(his.getRun(run.id).state).toBe("cancelled");
    expect(l.store.db.query("SELECT 1 FROM boxes WHERE owner=?").get(his.id)).toBeNull();
    expect((await l.call("POST", "/api/runs", { kind: "work", on: "web#1" })).status).toBe(201);
    // The to-do stays theirs until an admin frees it.
    expect(anna.getTask(task.id).assignee).toBe("marco");
    expect((await l.call("POST", `/api/tasks/${task.id}/free`, { from: "marco", claim: anna.getTask(task.id).claim })).status).toBe(200);
    expect((await marco.github("marco")).to).toBe("/?sign-in=member");
    // Back in the organization, back in Lines, with what was theirs.
    gh.members.push("marco");
    expect((await marco.github("marco")).to).toBe("/");
    expect((await marco.world()).runs.map((r) => r.id)).toEqual([run.id]);
    expect((await l.account()).members?.map((m) => [m.login, m.out])).toEqual([
      ["anna", null],
      ["marco", null],
    ]);
  });

  test("nobody loses anything when GitHub doesn't answer, or leaves somebody out", async () => {
    const l = await ready();
    const marco = await l.join("marco");
    gh.broken = 502;
    await expect(check(l)).rejects.toThrow("didn't list");
    gh.broken = null;
    gh.hidden = ["marco", "anna"];
    await check(l);
    expect([(await marco.call("GET", "/api/world")).status, (await l.call("GET", "/api/world")).status]).toEqual([200, 200]);
  });

  test("is noticed by the App itself, with everything it asks GitHub", async () => {
    const l = await ready();
    const marco = await l.join("marco");
    await l.join("luigi");
    gh.members = ["anna", "luigi"];
    // Luigi isn't on the list, but still a member.
    gh.hidden = ["luigi"];
    await l.lines.close();
    running.pop();
    const again = open();
    await again.read();
    const store = again.lines.store as Store;
    const until = async () => {
      for (let i = 0; i < 200 && !store.members().some((m) => m.out); i++) await new Promise((r) => setTimeout(r, 5));
    };
    await until();
    expect(store.members().map((m) => [m.login, m.out])).toEqual([
      ["anna", null],
      ["marco", "left"],
      ["luigi", null],
    ]);
    const b = browser(again.lines);
    for (const [k, v] of marco.jar) b.jar.set(k, v);
    expect((await b.call("GET", "/api/world")).status).toBe(401);
  });

  test("is looked up in all of the list, however long it is, or in none of it", async () => {
    await ready();
    const many = Array.from({ length: 230 }, (_, i) => `member${i}`);
    for (const [i, login] of many.entries()) gh.ids[login] = 1000 + i;
    gh.members = [...many, "anna"];
    const app = new GitHubApp((running[0] as (typeof running)[0]).store as Store);
    const list = await app.members();
    expect([list.size, list.get(1229), list.get(11)]).toEqual([231, "member229", "anna"]);
    gh.brokenPage = 3;
    await expect(app.members()).rejects.toThrow("didn't list the members");
  });

  test("the tokens in the settings stop with the first person", async () => {
    const l = await ready();
    await l.join("marco");
    expect((await l.call("GET", "/api/widget", undefined, AGENT)).status).toBe(200);
    gh.members = ["marco", "luigi"];
    const poll = l.call("GET", "/api/dispatch/poll?v=5", undefined, AGENT);
    await Promise.resolve();
    await check(l);
    // Also for a box that was waiting for work at that moment.
    expect((await poll).status).toBe(403);
    expect((await l.call("GET", "/api/dispatch/poll?v=5", undefined, AGENT)).status).toBe(403);
    expect((await l.call("GET", "/api/widget", undefined, AGENT)).status).toBe(403);
  });

  test("another login on GitHub is the same person", async () => {
    const l = await ready();
    const marco = await l.join("marco");
    const luigi = await l.join("luigi");
    const task = l.as("marco").addTask(todo({ assignee: "marco" }));
    const other = l.as("luigi").addTask(todo({ assignee: "luigi" }));
    // They swapped.
    Object.assign(gh.ids, { marco: 13, luigi: 12 });
    await check(l);
    expect([(await marco.world()).me, (await luigi.world()).me]).toEqual(["luigi", "marco"]);
    expect([l.store.first.getTask(task.id).assignee, l.store.first.getTask(other.id).assignee]).toEqual(["luigi", "marco"]);
    // Anna's old login is Eve's now, and Eve is faster than the hourly look.
    Object.assign(gh.ids, { anna: 66, annetta: 11 });
    gh.members.push("annetta");
    const eve = browser(l.lines);
    await eve.github("anna");
    expect(await eve.world()).toMatchObject({ me: "anna", admin: false });
    expect(await l.world()).toMatchObject({ me: "anna-11", admin: true });
    await check(l);
    expect(await l.world()).toMatchObject({ me: "annetta", admin: true });
    expect((await eve.world()).me).toBe("anna");
    expect(l.store.team).toContain("annetta");
    expect(l.store.members()).toHaveLength(4);
    // The settings still have the old login. After a restart it doesn't make the first person out of Eve.
    const { first } = l.store;
    await l.lines.close();
    running.pop();
    const s = new Store(join(dir, "lines.sqlite"), { org: "Acme", me: "anna" });
    expect([s.first.id, s.first.login]).toEqual([first.id, "annetta"]);
    s.db.close();
  });
});

describe("admins", () => {
  test("remove people, let them back in and make others admins, but never touch themselves", async () => {
    const l = await ready();
    const marco = await l.join("marco");
    const { id } = l.as("marco");
    const change = async (b: typeof marco, who: string, p: object) => (await b.call("POST", `/api/members/${who}`, p)).status;
    expect(await change(marco, l.store.first.id, { out: true })).toBe(403);
    expect(await change(l, l.store.first.id, { out: true })).toBe(409);
    expect(await change(l, l.store.first.id, { admin: false })).toBe(409);
    expect(await change(l, "nobody", { out: true })).toBe(404);
    expect(await change(l, id, { admin: true })).toBe(200);
    expect(await marco.world()).toMatchObject({ admin: true });
    expect((await marco.account()).members).toHaveLength(2);
    expect(await change(l, id, { out: true })).toBe(200);
    expect((await marco.call("GET", "/api/world")).status).toBe(401);
    expect((await marco.github("marco")).to).toBe("/?sign-in=removed");
    expect(await change(l, id, { admin: true })).toBe(409);
    expect(await change(l, id, { out: false })).toBe(200);
    expect((await marco.github("marco")).to).toBe("/");
    // Being let back in isn't being made an admin again.
    expect(await marco.world()).toMatchObject({ admin: false });
  });

  test("are the only ones who read what is wrong with GitHub, and everybody knows that something is", async () => {
    const l = await ready();
    const marco = await l.join("marco");
    l.store.sync = { ...l.store.sync, error: "GitHub hasn't caught up with a change to secret" };
    expect((await l.world()).sync.error).toContain("secret");
    expect((await marco.world()).sync.error).toBe("Lines can’t read GitHub right now. An admin can see why.");
    expect((await marco.call("GET", "/api/status")).status).toBe(403);
    expect((await marco.call("POST", "/api/setup/app", {})).status).toBe(403);
    expect((await marco.call("GET", "/setup/created?code=created&state=x")).status).toBe(403);
    expect(await marco.setup()).toEqual({ step: "done", org: null, app: null, problem: null });
  });
});

describe("Lines from before there were accounts", () => {
  test("knows its first person when they sign in, and the browsers with a code have to sign in too", async () => {
    const l = await ready();
    await l.lines.close();
    running.pop();
    const path = join(dir, "lines.sqlite");
    const db = new Database(path);
    db.run("DROP INDEX users_github");
    db.run("ALTER TABLE users DROP COLUMN github");
    db.run("ALTER TABLE users DROP COLUMN out");
    db.run("DROP TABLE sessions");
    db.run("DELETE FROM kv WHERE k='first'");
    db.run("INSERT INTO kv VALUES('sessions','[]')");
    const before = db.query("SELECT id, login FROM users").all();
    db.run("PRAGMA user_version=4");
    db.close();
    const again = open();
    await again.read();
    const store = again.lines.store as Store;
    expect(store.members()).toMatchObject([{ login: "anna", admin: true, out: null }]);
    expect([store.get("sessions"), store.db.query("SELECT id, login FROM users").all()]).toEqual([null, before]);
    expect((await again.call("GET", "/api/world")).status).toBe(401);
    // The box and the widgets go on in the meantime.
    expect((await again.call("GET", "/api/widget", undefined, AGENT)).status).toBe(200);
    await again.github("anna");
    expect(await again.world()).toMatchObject({ me: "anna", admin: true });
    expect(store.members()).toHaveLength(1);
  });
});
