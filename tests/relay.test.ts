import { afterAll, describe, expect, test } from "bun:test";
import type { AddressInfo } from "node:net";
import { relay } from "../src/dispatcher/relay";

const seen: { headers: Headers; body: string }[] = [];
let status = 200;
const upstream = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    seen.push({ headers: req.headers, body: await req.text() });
    if (status === 302) return new Response(null, { status, headers: { location: "https://login.example" } });
    return Response.json({ ok: true }, { status });
  },
});
const server = relay(`http://127.0.0.1:${upstream.port}/mcp`, { authorization: "Bearer secret", "cf-access-client-id": "id" });
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
afterAll(() => {
  server.close();
  upstream.stop(true);
});
const post = (headers: Record<string, string> = {}, body = '{"id":1}', to = url) => fetch(to, { method: "POST", headers, body });

describe("the local MCP relay", () => {
  test("adds the credentials and passes the message on unchanged", async () => {
    const r = await post({ accept: "application/json, text/event-stream", authorization: "Bearer other" });
    expect(await r.json()).toEqual({ ok: true });
    const last = seen.at(-1);
    expect(last?.body).toBe('{"id":1}');
    expect(last?.headers.get("authorization")).toBe("Bearer secret");
    expect(last?.headers.get("cf-access-client-id")).toBe("id");
    expect(last?.headers.get("accept")).toBe("application/json, text/event-stream");
  });

  test("turns away browsers, other paths and other methods", async () => {
    const before = seen.length;
    expect((await post({ origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ host: "evil.example" })).status).toBe(403);
    expect((await post({}, "{}", url.replace("/mcp", "/api/state"))).status).toBe(404);
    expect((await fetch(url)).status).toBe(405);
    expect(seen.length).toBe(before);
  });

  test("says so when Access refuses the service token, and passes other errors on", async () => {
    status = 302;
    const r = await post();
    expect(r.status).toBe(502);
    expect(await r.text()).toContain("Cloudflare Access refused");
    status = 401;
    expect((await post()).status).toBe(401);
    status = 200;
  });
});
