/** What Lines says to somebody who isn't signed in. Without Cloudflare Access in front, that is everybody. */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { LIMITS } from "../src/server/http";
import { browser, dir, fresh, open } from "./browser";

fresh();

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
    const { lines, call } = await stranger();
    mkdirSync(join(dir, "assets"));
    for (const to of ["/assets", "/assets/"]) expect([to, (await call("GET", to)).text]).toEqual([to, "the page"]);
    expect((await call("GET", `/${"a".repeat(5000)}`)).text).toBe("the page");
    // The database is right there.
    const res = await lines.handle(new Request("http://x/..%2flines.sqlite"));
    expect(res.status).toBe(404);
  });

  test("can't make it write an error with an address that isn't one", async () => {
    const { lines } = await stranger();
    const req = new Request("http://x/");
    Object.defineProperty(req, "url", { value: "http://a b/" });
    expect((await lines.handle(req)).status).toBe(400);
    expect(console.error).not.toHaveBeenCalled();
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
    const server = Bun.serve({ ...LIMITS, port: 0, hostname: "127.0.0.1", fetch: lines.handle });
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
    const piece = "a".repeat(1_000_000);
    const pieces = Array.from({ length: most / 1e6 + 1 }, () => `${piece.length.toString(16)}\r\n${piece}\r\n`);
    expect(await send(lines, `${HOOK}Transfer-Encoding: chunked\r\n\r\n`, ...pieces)).toStartWith("HTTP/1.1 413");
    expect(console.error).not.toHaveBeenCalled();
  });
  test("ends after a silence that is longer than the dispatcher's", () => {
    // 0 would be never. The poll is answered after 25 seconds.
    expect(LIMITS.idleTimeout).toBeGreaterThan(2 * 25);
    expect(LIMITS.idleTimeout).toBeLessThanOrEqual(255);
  });
});
