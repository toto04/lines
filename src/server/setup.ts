/**
 * From an empty container to a working Lines: the code, the organization, the App, and who you are. The same routes connect a
 * Lines that has been running with a personal token, and everybody who signs in comes through here.
 */
import { z } from "zod";
import type { SetupState } from "../shared/types";
import { type Auth, type Caller, Denied, type Front } from "./auth";
import type { Codes } from "./codes";
import type { Door } from "./door";
import { Conflict } from "./errors";
import { GitHubError } from "./github";
import { BACK, CREATED, type GitHubApp, HOOK } from "./github-app";
import { answered, file, json, ownPage, signedBody } from "./http";
import type { Kv, Someone, Store } from "./store";

export interface SetupOptions {
  kv: Kv;
  github: GitHubApp;
  front: Front;
  auth: Auth;
  door: Door;
  /** null: nobody has to sign in, on a development machine. */
  codes: Codes | null;
  /** null: Lines isn't set up yet. */
  store: () => Store | null;
  /** What the settings say, if they do. */
  settings: { org: string; me: string; url: string; token: string };
  /** Lines can read GitHub now, and knows who it's for. */
  connected: () => void;
}
export type Setup = ReturnType<typeof createSetup>;

const Body = {
  code: z.object({ code: z.string().max(60) }),
  app: z.object({ org: z.string().trim().max(100).optional() }),
};
const go = (to: string, cookies: string[] = []) =>
  new Response(null, {
    status: 303,
    headers: [["location", to], ["cache-control", "no-store"], ...cookies.map((c): [string, string] => ["set-cookie", c])],
  });
/** Why somebody didn't get in. The page has the words for it, so that nobody can make it say something else. */
type No = "old" | "member" | "removed" | "github";

export function createSetup(o: SetupOptions) {
  const { kv, github, codes, settings } = o;
  const org = () => settings.org || kv.get("org") || null;
  const me = () => settings.me || kv.get("me") || null;
  const url = () => settings.url || kv.get("url") || "";
  /** What went wrong on the way back from GitHub. The page shows it. */
  let problem: string | null = null;

  /** Reads with the App from now on, if it's there and Lines knows who it's for. */
  async function connect(): Promise<"install" | "who" | "done"> {
    const a = github.saved;
    if (a?.ready && me()) return "done";
    if (settings.org && a && a.org.toLowerCase() !== settings.org.toLowerCase())
      throw new GitHubError(
        `The App "${a.name}" belongs to ${a.org}, and LINES_ORG says ${settings.org}. Correct LINES_ORG and start Lines again.`,
      );
    if (!(await github.installation())) return "install";
    if (!me()) return "who";
    // Another request can have been here in the meantime.
    if (!a || github.saved?.ready) return "done";
    if (!org()) kv.set("org", a.org);
    github.ready(true);
    try {
      o.connected();
    } catch (e) {
      // Otherwise it would count as done, with nothing behind it.
      github.ready(false);
      throw e;
    }
    codes?.drop();
    problem = null;
    return "done";
  }
  async function state(): Promise<SetupState> {
    const a = github.saved;
    const at = { org: org(), problem, app: null };
    if (!a) return { ...at, step: settings.token && me() ? "done" : "org" };
    const step = await connect();
    // Deleted before it was ever used, for example because it was for the wrong organization.
    if (step === "install" && (await github.gone()))
      return { ...at, step: "org", problem: problem ?? `“${a.name}” isn’t on GitHub any more. Create a new one.` };
    if (step === "done") return { ...at, problem: null, step };
    return {
      ...at,
      org: a.org,
      step,
      app: { name: a.name, url: step === "install" ? github.installUrl() : github.signInUrl(url()), settings: github.settingsUrl },
    };
  }
  /** Whoever runs the server, and admins. */
  const mayRun = (c: Caller) => c.role === "setup" || (c.role === "user" && !!o.store()?.as(c.user).admin);
  const runs = async (req: Request): Promise<Caller> => {
    const c = await o.auth(req);
    if (!mayRun(c)) throw new Denied(c.role === "user" ? "Only an admin can do that" : "This token can't do that", 403);
    return c;
  };
  /** People can sign in as soon as there is an App that knows the organization. */
  const signsIn = () => !!github.saved?.ready && !!o.store();
  /** Gives them their account, if they are in the organization. With a code from the server they are an admin. */
  async function admit(req: Request, who: Someone): Promise<Response> {
    const no = (why: No) => go(`/?sign-in=${why}`, [o.door.arrived()]);
    if (!(await github.isMember(who))) return no("member");
    // Only now, with nothing to wait for until it's used up: two at once would both count.
    const my = o.store()?.arrive(who, !!codes?.opened(req));
    if (!my) return no("removed");
    // The code has done its job.
    return go("/", codes ? [o.door.arrived(), o.door.open(req, my.id), codes.close(req)] : []);
  }

  /** The way back from GitHub ends on the page, whatever happened. */
  async function arrive(c: Caller, work: () => Promise<Response>): Promise<Response> {
    try {
      problem = null;
      return await work();
    } catch (e) {
      if (!(e instanceof Conflict || e instanceof GitHubError)) throw e;
      problem = e.message;
      return go(c.role === "setup" ? "/" : "/#status");
    }
  }

  /** Back from installing the App. In the setup, GitHub also says who did it, and that person gets the first account. */
  const installed = (req: Request, c: Caller, q: URLSearchParams) =>
    arrive(c, async () => {
      const again = github.saved?.ready;
      let who: Someone | null = null;
      if (q.get("code") && c.role === "setup") {
        github.installedBy(q.get("state"));
        who = await github.who(q.get("code"));
        if (!me()) kv.set("me", who.login);
      }
      const step = await connect();
      if (step === "install") problem = "The App isn't installed yet. If an owner has to approve it, Lines goes on by itself after that.";
      // Installed once more, after somebody had removed it.
      if (again) o.connected();
      if (c.role !== "setup") return go("/#status");
      return who && step === "done" ? admit(req, who) : go("/");
    });

  let complained = 0;
  /** Back from signing in. */
  async function arrived(req: Request, q: URLSearchParams, verifier: string): Promise<Response> {
    if (q.get("error") === "access_denied") return go("/", [o.door.arrived()]);
    try {
      return await admit(req, await github.who(q.get("code"), verifier));
    } catch (e) {
      if (!(e instanceof Conflict || e instanceof GitHubError)) throw e;
      // Once a minute is enough to see that something is wrong. Strangers can cause as many as they like.
      if (Date.now() - complained > 60_000) {
        complained = Date.now();
        console.error("sign-in:", e.message);
      }
      return go(`/?sign-in=${"github" satisfies No}`, [o.door.arrived()]);
    }
  }

  /** null: this isn't about the setup. */
  async function route(req: Request, to: URL): Promise<Response | null> {
    const at = `${req.method} ${to.pathname}`;
    if (at === "GET /api/setup") {
      const nothing = { org: null, app: null, problem: null };
      let c: Caller;
      try {
        c = await o.auth(req);
      } catch (e) {
        // Everybody may know that there is a door, and nothing else.
        if (e instanceof Denied && e.door) return json({ step: signsIn() ? "sign-in" : "code", ...nothing } satisfies SetupState);
        throw e;
      }
      // Whoever has an account can see for themselves that it's done.
      if (c.role === "user" && !mayRun(c)) return json({ step: "done", ...nothing } satisfies SetupState);
      if (!mayRun(c)) throw new Denied("This token can't do that", 403);
      try {
        const now = await state();
        if (c.role !== "setup" || now.step !== "done" || !codes) return json(now);
        // Lines works, but this browser is nobody's yet. That takes an App, also where a personal token does the reading.
        return json({ ...now, opened: true, step: signsIn() ? "sign-in" : "org" } satisfies SetupState);
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e;
        return json({ error: e.message }, 502);
      }
    }
    if (at === "POST /api/setup/code") {
      await o.front(req);
      ownPage(req);
      const { code } = Body.code.parse(await req.json());
      const cookie = codes?.enter(code, (req.headers.get("origin") ?? "").startsWith("https:"));
      if (!cookie) throw new Denied("That isn't the code, or it was used before.", 403);
      return json({ ok: true }, 200, { "set-cookie": cookie });
    }
    if (at === "POST /api/sign-in") {
      await o.front(req);
      ownPage(req);
      if (!signsIn()) throw new Conflict("Lines isn't connected to GitHub yet. Whoever runs it can go on with a code from the server.");
      // GitHub sends people back to one address, and this browser has to be on its way there.
      if (req.headers.get("origin") !== url()) return json({ url: `${url()}/` });
      const { cookie, ...way } = o.door.begin(req);
      return json({ url: github.signInUrl(url(), way) }, 200, { "set-cookie": cookie });
    }
    if (at === "POST /api/setup/app") {
      await runs(req);
      ownPage(req);
      const { org: asked } = Body.app.parse(await req.json());
      // They may have lost it while the request was on its way.
      await runs(req);
      // The browser says where Lines was opened. Behind a proxy the server can't know.
      const here = req.headers.get("origin") ?? "";
      const base = settings.url || here;
      if (!/^https?:\/\/[^/]+$/.test(base)) throw new Conflict("Open Lines in a browser to do this.");
      // GitHub sends you back to that address, and this browser is only signed in at this one.
      if (here && here !== base) throw new Conflict(`Open Lines at ${base} to do this.`);
      const name = org() ?? asked;
      if (!name) throw new Conflict("Type the name of the organization.");
      problem = null;
      const form = await github.begin(name, base);
      kv.set("url", base);
      return json(form);
    }
    if (at === `GET ${CREATED}`) {
      const c = await runs(req);
      return arrive(c, async () => {
        await github.created(to.searchParams.get("code"), to.searchParams.get("state"), org());
        // On to the second half without a stop: choosing the repos.
        return go(github.installUrl());
      });
    }
    if (at === `GET ${BACK}`) {
      await o.front(req);
      const q = to.searchParams;
      const c = await o.auth(req).catch((e) => {
        if (e instanceof Denied) return null;
        throw e;
      });
      const verifier = signsIn() ? o.door.back(req, q.get("state")) : null;
      if (verifier) return arrived(req, q, verifier);
      if (c && mayRun(c)) return installed(req, c, q);
      // A way that this browser isn't on: too late, or somebody else's.
      return go(c ? "/" : `/?sign-in=${"old" satisfies No}`);
    }
    return null;
  }

  return {
    route,
    /** An owner can approve the App when nobody has the page open. */
    async look() {
      const a = github.saved;
      if (!a || a.ready || !me()) return;
      // Until it works, Lines goes on as before.
      await connect().catch((e) => {
        if (!(e instanceof GitHubError)) throw e;
      });
    },
  };
}

/** All there is until Lines knows what it's about. */
export function setupOnly(setup: Setup, github: GitHubApp, front: Front, dist: string) {
  return (req: Request) =>
    answered(req, async (url) => {
      if (`${req.method} ${url.pathname}` === "GET /healthz") return json({ ok: true });
      // GitHub tells every App that it has been installed. An error would be the first thing that "Status" shows.
      if (`${req.method} ${url.pathname}` === `POST ${HOOK}`) {
        await signedBody(req, [github.saved?.hook ?? ""]);
        return new Response(null, { status: 202 });
      }
      const res = await setup.route(req, url);
      if (res) return res;
      const page = req.method === "GET" && !url.pathname.startsWith("/api/") && !/^\/(mcp|webhooks)\b/.test(url.pathname);
      if (page) {
        await front(req);
        return file(dist, url.pathname);
      }
      await front(req);
      throw new Denied("Lines isn't set up yet", 401, true);
    });
}
