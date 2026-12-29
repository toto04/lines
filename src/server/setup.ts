/**
 * From an empty container to a working Lines: the code, the organization, the App, and who you are. The same routes connect a
 * Lines that has been running with a personal token.
 */
import { z } from "zod";
import type { SetupState } from "../shared/types";
import { Denied, type Role } from "./auth";
import type { Codes } from "./codes";
import { GitHubError } from "./github";
import { BACK, CREATED, type GitHubApp } from "./github-app";
import { answered, file, json, ownPage } from "./http";
import { Conflict, type Kv } from "./store";

export interface SetupOptions {
  kv: Kv;
  github: GitHubApp;
  auth: (req: Request) => Promise<Role>;
  /** null: something in front of Lines signs people in. */
  codes: Codes | null;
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
const go = (to: string) => new Response(null, { status: 303, headers: { location: to, "cache-control": "no-store" } });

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
    if (!(await github.installation())) return "install";
    if (!me()) return "who";
    // Another request can have been here in the meantime.
    if (github.saved?.ready) return "done";
    github.ready();
    problem = null;
    o.connected();
    return "done";
  }
  async function state(): Promise<SetupState> {
    const a = github.saved;
    const at = { org: org(), problem, app: null };
    if (!a) return { ...at, step: settings.token && me() ? "done" : "org" };
    const step = await connect();
    if (step === "done") return { ...at, problem: null, step };
    return { ...at, step, app: { name: a.name, url: step === "install" ? github.installUrl() : github.signInUrl(url()) } };
  }
  const signedIn = async (req: Request) => {
    if ((await o.auth(req)) !== "user") throw new Denied("This token can't do that", 403);
  };
  /** The way back from GitHub ends on the page, whatever happened. */
  async function arrive(work: () => Promise<Response>): Promise<Response> {
    try {
      problem = null;
      return await work();
    } catch (e) {
      if (!(e instanceof Conflict || e instanceof GitHubError)) throw e;
      problem = e.message;
      return go(kv.get("me") || settings.me ? "/#status" : "/");
    }
  }

  /** null: this isn't about the setup. */
  return async (req: Request, to: URL): Promise<Response | null> => {
    const at = `${req.method} ${to.pathname}`;
    if (at === "GET /api/setup") {
      try {
        await signedIn(req);
      } catch (e) {
        // Everybody may know that there is a door, and nothing else.
        if (codes && e instanceof Denied) return json({ step: "code", org: null, app: null, problem: null } satisfies SetupState);
        throw e;
      }
      try {
        return json(await state());
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e;
        return json({ error: e.message }, 502);
      }
    }
    if (at === "POST /api/setup/code") {
      ownPage(req);
      const { code } = Body.code.parse(await req.json());
      const cookie = codes?.enter(code, (req.headers.get("origin") ?? "").startsWith("https:"));
      if (!cookie) throw new Denied("That isn't the code, or it was used before.", 403);
      return json({ ok: true }, 200, { "set-cookie": cookie });
    }
    if (at === "POST /api/setup/app") {
      await signedIn(req);
      ownPage(req);
      const { org: asked } = Body.app.parse(await req.json());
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
      await signedIn(req);
      return arrive(async () => {
        const a = await github.created(to.searchParams.get("code"), to.searchParams.get("state"), org());
        if (!org()) kv.set("org", a.org);
        // On to the second half without a stop: choosing the repos.
        return go(github.installUrl());
      });
    }
    if (at === `GET ${BACK}`) {
      await signedIn(req);
      return arrive(async () => {
        const known = me();
        const again = github.saved?.ready;
        if (to.searchParams.get("code") && !known)
          kv.set("me", await github.who(to.searchParams.get("code"), to.searchParams.get("state")));
        const step = await connect();
        if (step === "install") problem = "The App isn't installed yet. If an owner has to approve it, Lines goes on by itself after that.";
        // Installed once more, after somebody had removed it.
        if (again) o.connected();
        return go(known ? "/#status" : "/");
      });
    }
    return null;
  };
}

/** All there is until Lines knows what it's about. */
export function setupOnly(setup: Setup, auth: SetupOptions["auth"], dist: string, open: boolean) {
  return (req: Request) =>
    answered(async () => {
      const url = new URL(req.url);
      if (`${req.method} ${url.pathname}` === "GET /healthz") return json({ ok: true });
      const res = await setup(req, url);
      if (res) return res;
      const page = req.method === "GET" && !url.pathname.startsWith("/api/") && !/^\/(mcp|webhooks)\b/.test(url.pathname);
      if (page) {
        if (!open) await auth(req);
        return file(dist, url.pathname);
      }
      throw new Denied("Lines isn't set up yet", 401, true);
    });
}
