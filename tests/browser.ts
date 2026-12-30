/** A whole Lines with a made-up GitHub behind it, and browsers that keep their cookies like real ones. */
import { afterEach, beforeEach, expect, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "../src/server/env";
import { createLines } from "../src/server/lines";
import type { AccountInfo, SetupState, StatusInfo, World } from "../src/shared/types";
import { GitHub } from "./github";
import { issue, pull } from "./helpers";

export const HOME = "https://lines.example.org";
export const ENV: Env = {
  port: 0,
  host: "127.0.0.1",
  db: "",
  org: "",
  me: "",
  url: "",
  githubToken: "",
  skipRepos: [],
  pollSeconds: 3600,
  webhookSecret: "",
  auth: "code",
  accessTeam: "",
  accessAud: "",
  emails: [],
  agentToken: "agent-token-agent-token-agent",
  widgetToken: "widget-token-widget-token-wid",
};

export let dir: string;
export let gh: GitHub;
export let running: ReturnType<typeof createLines>[];
/** Call it once in a test file: each test gets an empty folder and a GitHub of its own. */
export function fresh() {
  let mocks: { mockRestore(): void }[];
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
}

export async function until(ok: () => boolean, ms = 2000) {
  for (const late = Date.now() + ms; !ok() && Date.now() < late; ) await new Promise((r) => setTimeout(r, 5));
  expect(ok()).toBe(true);
}

type Lines = ReturnType<typeof createLines>;
export function browser(lines: Lines, origin = HOME) {
  const jar = new Map<string, string>();
  const call = async (method: string, to: string, body?: unknown, headers: Record<string, string> = {}) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await lines.handle(
      new Request(new URL(to, origin), {
        method,
        headers: { ...(cookie && { cookie }), ...(method !== "GET" && { "x-lines": "1", origin }), ...headers },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
        redirect: "manual",
      }),
    );
    const set = res.headers.getSetCookie();
    for (const c of set) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(c) as unknown as [string, string, string];
      // Browsers refuse these otherwise.
      if (name.startsWith("__Host-")) expect(c).toMatch(/; Path=\/;.*; Secure$/);
      if (/Max-Age=0\b/.test(c)) jar.delete(name);
      else jar.set(name, value);
    }
    const packed = res.headers.get("content-encoding") === "gzip";
    const text = packed ? new TextDecoder().decode(Bun.gunzipSync(await res.arrayBuffer())) : await res.text();
    return {
      status: res.status,
      to: res.headers.get("location"),
      set: set.join("\n") || null,
      text,
      data: (/^[[{]/.test(text) ? JSON.parse(text) : null) as never,
    };
  };
  const setup = async () => (await call("GET", "/api/setup")).data as SetupState;
  /** With a code from the server. */
  const signIn = async (code = lines.codes?.make()) => call("POST", "/api/setup/code", { code });
  /** Presses "Sign in with GitHub" and says yes there. Returns where that ends. */
  const github = async (login = gh.login) => {
    const { url } = (await call("POST", "/api/sign-in")).data as { url: string };
    gh.login = login;
    return call("GET", gh.authorize(url));
  };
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
  const account = async () => (await call("GET", "/api/account")).data as AccountInfo;
  return { call, setup, signIn, github, form, connect, world, status, account, jar, forgetCookie: () => jar.clear() };
}

/** Lines, and a browser. */
export function open(settings: Partial<Env> = {}, origin = HOME) {
  const lines = createLines({ ...ENV, db: join(dir, "lines.sqlite"), ...settings }, dir);
  running.push(lines);
  const read = async () => {
    await until(() => !!lines.store && !!lines.store.sync.at && !lines.store.sync.busy);
  };
  return { lines, read, ...browser(lines, origin) };
}
