/** What every answer of the server has in common, before and after Lines is set up. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join, normalize } from "node:path";
import { z } from "zod";
import { Denied } from "./auth";
import { Conflict, NotFound } from "./errors";

/**
 * How long a connection may be silent, in seconds, and how much one request may bring. Anybody can open a connection, and a
 * webhook is read before its signature can be checked. The dispatcher's poll and the events say something every 25 seconds.
 * GitHub's webhooks can be bigger than this, but the read every minute sees what they were about.
 */
export const LIMITS = { idleTimeout: 255, maxRequestBodySize: 5_000_000 };
/** Opens the port. */
export const listen = (port: number, hostname: string, fetch: (req: Request) => Promise<Response>) =>
  Bun.serve({ ...LIMITS, port, hostname, fetch });

export const json = (v: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(v, { status, headers: { "cache-control": "no-store", ...headers } });

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript",
  css: "text/css",
  svg: "image/svg+xml",
  png: "image/png",
  woff2: "font/woff2",
  webmanifest: "application/manifest+json",
  json: "application/json",
};
const SECURITY = {
  // The one form that leaves for GitHub creates the App.
  "content-security-policy":
    "default-src 'self'; img-src 'self' data: https://github.com https://avatars.githubusercontent.com; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://github.com",
  "referrer-policy": "same-origin",
};

/** What every answer says. `https`: people open Lines that way, and from then on their browser never tries without it. */
export function guarded(res: Response, https: boolean): Response {
  res.headers.set("x-content-type-options", "nosniff");
  if (https) res.headers.set("strict-transport-security", "max-age=31536000");
  return res;
}

/** The page and what belongs to it. Every address that isn't a file is the page. */
export async function file(dist: string, path: string): Promise<Response> {
  const p = normalize(path).replace(/^(\.\.[/\\])+/, "");
  const full = join(dist, p === "/" ? "index.html" : p);
  const found = full.startsWith(dist) && existsSync(full) && statSync(full).isFile();
  if (!found && /\.\w+$/.test(p)) return new Response("Not found", { status: 404 });
  const f = Bun.file(found ? full : join(dist, "index.html"));
  if (!(await f.exists())) return new Response("The web app isn't built yet. Run `bun run build`.", { status: 503 });
  const type = TYPES[(found ? full : "index.html").split(".").pop() ?? ""] ?? "application/octet-stream";
  return new Response(f, {
    headers: {
      ...SECURITY,
      "content-type": type,
      "cache-control": found && p.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    },
  });
}

/** A custom header can't be sent from another site without permission, so this stops forged requests. */
export function ownPage(req: Request) {
  if (req.headers.get("x-lines") !== "1") throw new Denied("Missing header", 403);
}

/** Reads a webhook, if GitHub has signed it with one of these secrets. */
export async function signedBody(req: Request, secrets: string[]): Promise<string> {
  const some = secrets.filter(Boolean);
  if (!some.length) throw new NotFound("Lines expects no webhooks");
  const signature = req.headers.get("x-hub-signature-256") ?? "";
  // Nothing is read from somebody who doesn't even try.
  if (!/^sha256=[\da-f]{64}$/.test(signature)) throw new Denied("Bad signature");
  const body = await req.text();
  const got = Buffer.from(signature);
  const ok = some.some((s) => {
    const want = Buffer.from(`sha256=${createHmac("sha256", s).update(body).digest("hex")}`);
    return want.length === got.length && timingSafeEqual(want, got);
  });
  if (!ok) throw new Denied("Bad signature");
  return body;
}

/** Turns what a route throws into an answer. */
export async function answered(req: Request, work: (url: URL) => Promise<Response>): Promise<Response> {
  // It has the Host header in it, which can be anything.
  if (!URL.canParse(req.url)) return json({ error: "That isn't an address" }, 400);
  try {
    return await work(new URL(req.url));
  } catch (e) {
    // `door` tells the page that this browser can sign in right here, with a code.
    // `revoked` tells a machine that it doesn't have to ask again.
    if (e instanceof Denied)
      return json({ error: e.message, ...(e.door && { door: true }), ...(e.revoked && { revoked: true }) }, e.status);
    if (e instanceof NotFound) return json({ error: e.message }, 404);
    if (e instanceof Conflict) return json({ error: e.message }, 409);
    if (e instanceof z.ZodError) return json({ error: z.prettifyError(e) }, 400);
    if (e instanceof SyntaxError) return json({ error: "The body isn't valid JSON" }, 400);
    // Sent more than fits, or gone before all of it was here. Strangers shouldn't fill the log with it. Bun has no code for the first.
    if (e instanceof Error && /maxRequestBodySize/.test(e.message)) return json({ error: "That's too much at once" }, 413);
    // Only that: what breaks after somebody has gone is still a mistake in Lines.
    if (req.signal.aborted && e instanceof Error && e.name === "AbortError") return json({ error: "The request ended too early" }, 400);
    console.error(e);
    return json({ error: "Something broke in Lines" }, 500);
  }
}
