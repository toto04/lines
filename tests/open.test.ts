/** What Lines says to somebody who isn't signed in. Without Cloudflare Access in front, that is everybody. */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { LIMITS, listen } from "../src/server/http";
import { createLines } from "../src/server/lines";
import { browser, dir, ENV, fresh, gh, open, running } from "./browser";

fresh();
afterEach(() => void setSystemTime());

/** A Lines that works, and a stranger's browser. */
async function stranger() {
  const { lines, signIn, connect, read } = open();
  await signIn();
  await connect("acme");
  await read();
  return { lines, ...browser(lines) };
}

describe("a stranger", () => {
  test("gets the page, the way in, and nothing about anybody", async () => {
    const { call } = await stranger();
    expect((await call("GET", "/healthz")).data).toEqual({ ok: true } as never);
    expect((await call("GET", "/")).text).toBe("the page");
    expect((await call("GET", "/api/setup")).data).toEqual({ step: "sign-in", org: null, app: null, problem: null } as never);
    for (const to of ["/api/world", "/api/events", "/api/status", "/api/account", "/api/widget", "/api/dispatch/poll", "/api", "/mcp"]) {
      const r = await call("GET", to);
      expect([to, r.status, r.data]).toEqual([to, 401, { error: "This browser isn't signed in", door: true } as never]);
    }
    // Whether there is such a route isn't theirs to know either.
    expect((await call("GET", "/api/nothing")).status).toBe(401);
    expect((await call("POST", "/api/setup/app", { org: "acme" })).status).toBe(401);
    expect((await call("GET", "/setup/created?code=x&state=y")).status).toBe(401);
    expect((await call("GET", "/auth/github?code=x&state=y")).to).toBe("/?sign-in=old");
    expect((await call("POST", "/webhooks/github", {}, { "x-hub-signature-256": "sha256=00" })).status).toBe(401);
  });

  test("gets the page for a folder, and no file from outside", async () => {
    const web = join(dir, "web");
    mkdirSync(join(web, "assets"), { recursive: true });
    writeFileSync(join(web, "index.html"), "the page");
    writeFileSync(join(dir, "secret.txt"), "a secret");
    const lines = createLines({ ...ENV, db: join(dir, "lines.sqlite") }, web);
    running.push(lines);
    const { call } = browser(lines);
    for (const to of ["/assets", "/assets/"]) expect([to, (await call("GET", to)).text]).toEqual([to, "the page"]);
    expect((await call("GET", `/${"a".repeat(5000)}`)).text).toBe("the page");
    for (const to of ["/../secret.txt", "/..%2fsecret.txt", "/%2e%2e/secret.txt", "/..%5csecret.txt", "/assets/..%2f..%2fsecret.txt"])
      expect([to, (await call("GET", to)).status]).toEqual([to, 404]);
  });

  test("can't make it write an error with an address that isn't one", async () => {
    const { lines } = await stranger();
    const req = new Request("http://x/");
    Object.defineProperty(req, "url", { value: "http://a b/" });
    expect((await lines.handle(req)).status).toBe(400);
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe("somebody who comes back from GitHub with made-up codes", () => {
  const TOKEN = "POST /login/oauth/access_token";
  const asked = () => gh.calls.filter((c) => c === TOKEN).length;
  /** The way there is real, and they keep using it. */
  async function onTheWay() {
    const s = await stranger();
    const { url } = (await s.call("POST", "/api/sign-in")).data as unknown as { url: string };
    const way = new Map(s.jar);
    const state = new URL(url).searchParams.get("state");
    const before = asked();
    const again = async (code = "&code=made-up") => {
      for (const [k, v] of way) s.jar.set(k, v);
      return (await s.call("GET", `/auth/github?state=${state}${code}`)).to;
    };
    return { ...s, again, tries: () => asked() - before };
  }

  test("doesn't use up what GitHub allows, or the log, and others can sign in soon after", async () => {
    const { again, tries, lines } = await onTheWay();
    setSystemTime(new Date());
    expect(await again("")).toBe("/?sign-in=github");
    expect(tries()).toBe(0);
    for (let i = 0; i < 50; i++) expect(await again()).toBe("/?sign-in=github");
    expect(tries()).toBe(30);
    expect(console.error).toHaveBeenCalledTimes(1);
    // For an hour, without a break.
    const start = Date.now();
    for (let s = 1; s <= 3600; s++) {
      setSystemTime(new Date(start + s * 1000));
      await again();
    }
    expect(tries()).toBeLessThan(1500);
    setSystemTime(new Date(start + 3604_000));
    const marco = browser(lines);
    expect((await marco.github()).to).toBe("/");
  });

  test("isn't passed on while GitHub wants to be left alone", async () => {
    const { again, tries } = await onTheWay();
    setSystemTime(new Date());
    const start = Date.now();
    gh.tired = 120;
    await again();
    gh.tired = 0;
    setSystemTime(new Date(start + 119_000));
    await again();
    expect(tries()).toBe(1);
    setSystemTime(new Date(start + 121_000));
    await again();
    expect(tries()).toBe(2);
  });
});

describe("every answer", () => {
  test("is only what it says it is, and stays on https", async () => {
    const { lines } = await stranger();
    for (const to of ["/", "/api/world", "/auth/github", "/none.txt"]) {
      const { headers } = await lines.handle(new Request(`https://lines.example.org${to}`));
      expect([to, headers.get("x-content-type-options")]).toEqual([to, "nosniff"]);
      expect([to, headers.get("strict-transport-security")]).toEqual([to, "max-age=31536000"]);
    }
  });
  test("doesn't ask for https where there is none", async () => {
    const { lines } = open({ url: "http://127.0.0.1:3000" });
    const { headers } = await lines.handle(new Request("http://127.0.0.1:3000/"));
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.has("strict-transport-security")).toBe(false);
  });
});

describe("a request that never ends", () => {
  /** Lines on a real port. The made-up GitHub has taken the place of `fetch`, so this speaks HTTP by itself. */
  async function send(lines: Awaited<ReturnType<typeof stranger>>["lines"], ...parts: string[]) {
    const server = listen(0, "127.0.0.1", lines.handle);
    try {
      return await new Promise<string>((ok, no) => {
        let got = "";
        const c = connect(server.port as number, "127.0.0.1", () => {
          for (const p of parts) c.write(p);
        });
        c.on("data", (d) => {
          got += d;
          c.end();
        });
        c.on("error", no);
        c.on("close", () => ok(got));
      });
    } finally {
      await server.stop(true);
    }
  }
  const HOOK = "POST /webhooks/github HTTP/1.1\r\nHost: x\r\n";

  test("is refused when it brings too much, and isn't in the log", async () => {
    const { lines } = await stranger();
    const most = LIMITS.maxRequestBodySize;
    expect(await send(lines, `${HOOK}Content-Length: ${most + 1}\r\n\r\n`)).toStartWith("HTTP/1.1 413");
    // It says nothing about its size, and only the last letter is too much.
    const signed = `${HOOK}X-Hub-Signature-256: sha256=${"0".repeat(64)}\r\nTransfer-Encoding: chunked\r\n\r\n`;
    expect(await send(lines, signed, `${most.toString(16)}\r\n${"a".repeat(most)}\r\n`, "1\r\na\r\n")).toStartWith("HTTP/1.1 413");
    expect(console.error).not.toHaveBeenCalled();
  });
  test("isn't waited for when it has no signature", async () => {
    const { lines } = await stranger();
    // It announces 100 bytes that never come.
    expect(await send(lines, `${HOOK}Content-Length: 100\r\n\r\n`)).toStartWith("HTTP/1.1 401");
  });
  test("ends after a silence that is longer than the dispatcher's", () => {
    // 0 would be never. The poll is answered after 25 seconds.
    expect(LIMITS.idleTimeout).toBeGreaterThan(2 * 25);
    expect(LIMITS.idleTimeout).toBeLessThanOrEqual(255);
  });
});
