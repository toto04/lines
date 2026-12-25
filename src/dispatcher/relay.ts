/**
 * Gives the agents on this machine the Lines MCP server at a local address. The credentials are added here, so they
 * don't have to be copied into each agent's configuration.
 */
import { createServer, type Server } from "node:http";

const MAX_BODY = 1_000_000;

export function relay(target: string, credentials: Record<string, string>): Server {
  const server = createServer(async (req, res) => {
    const answer = (status: number, message: string) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }));
    };
    // Browsers on this machine must not reach it: they always send an Origin, or a Host of their own after DNS rebinding.
    if (req.headers.origin || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? ""))
      return answer(403, "Only for local agents");
    if (req.url !== "/mcp") return answer(404, "Not found");
    if (req.method !== "POST") return answer(405, "Only POST");
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req as AsyncIterable<Buffer>) {
        size += c.length;
        if (size > MAX_BODY) return answer(413, "Too large");
        chunks.push(c);
      }
      const headers: Record<string, string> = { ...credentials, "content-type": "application/json" };
      for (const h of ["accept", "mcp-protocol-version"]) {
        const v = req.headers[h];
        if (typeof v === "string") headers[h] = v;
      }
      const up = await fetch(target, {
        method: "POST",
        headers,
        body: Buffer.concat(chunks),
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
      });
      if (up.status >= 300 && up.status < 400) return answer(502, "Cloudflare Access refused the service token");
      const body = Buffer.from(await up.arrayBuffer());
      res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "application/json" });
      res.end(body);
    } catch (e) {
      console.error("relay:", e instanceof Error ? e.message : e);
      if (!res.headersSent) answer(502, "Lines can't be reached right now");
    }
  });
  return server;
}
