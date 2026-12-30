/**
 * Who is calling. People sign in with GitHub, and a cookie says who they are (door.ts). Agents, the dispatcher and the widgets
 * show a token, which decides what they may do: one that somebody made on their own page or that their box got when it was linked
 * (tokens.ts), or one in the settings.
 * Where Cloudflare Access is in front of Lines, all of them have to get past it first: it signs every request.
 */
import { timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";
import type { Codes } from "./codes";
import type { Door } from "./door";
import type { Env } from "./env";
import type { Store } from "./store";

/**
 * `agent`: a box, and the agents on it. `mcp`: an agent elsewhere, which only gets the tools. `setup`: somebody with a code from
 * the server. Lines doesn't know who, so they only get the setup and "Status".
 */
export type Role = "user" | "agent" | "mcp" | "widget" | "setup";
export interface Caller {
  role: Role;
  /** The id of an account. Empty for `setup`. */
  user: string;
  /** For what stays open for long: it would still be let in now. */
  still?: () => boolean;
  /** For a token that somebody made: writes down that it was used, once it's clear that it may do this. */
  opened?: () => void;
}
export class Denied extends Error {
  constructor(
    message: string,
    readonly status: 401 | 403 = 401,
    /** This browser can sign in on Lines' own page. */
    readonly door = false,
    /** Lines has looked, and this token is good for nothing any more. Every other 401 may be over soon. */
    readonly revoked = false,
  ) {
    super(message);
  }
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export interface FrontConfig {
  mode: "access" | "code" | "off";
  team: string;
  aud: string;
  emails: string[];
  agentToken: string;
  widgetToken: string;
}
/**
 * What can be said without knowing any accounts: a token in the settings, or a browser that may come as far as the door.
 * `theirs` looks up all other tokens. Without it they're unknown.
 */
export function createFront(c: FrontConfig, keys?: JWTVerifyGetKey) {
  const jwks = keys ?? (c.mode === "access" ? createRemoteJWKSet(new URL(`https://${c.team}/cdn-cgi/access/certs`)) : undefined);

  /** `linking`: a machine is here to get a token, so it needs none, and one that it still has doesn't matter. */
  return async <T = never>(
    req: Request,
    theirs?: (token: string) => T | null,
    linking = false,
  ): Promise<"agent" | "widget" | "browser" | T> => {
    let person = c.mode !== "access";
    if (c.mode === "access") {
      const jwt = req.headers.get("cf-access-jwt-assertion");
      if (!jwt || !jwks) throw new Denied("Not signed in");
      let email: unknown;
      try {
        const { payload } = await jwtVerify(jwt, jwks, { issuer: `https://${c.team}`, audience: c.aud, algorithms: ["RS256"] });
        email = payload.email;
      } catch {
        throw new Denied("The Access token isn't valid");
      }
      // Service tokens have no email.
      person = typeof email === "string" && !!email && (!c.emails.length || c.emails.includes(email.toLowerCase()));
      if (typeof email === "string" && email && !person) throw new Denied("This account isn't on the list", 403);
    }
    const bearer = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    if (bearer && !linking) {
      if (c.agentToken && same(bearer, c.agentToken)) return "agent";
      if (c.widgetToken && same(bearer, c.widgetToken)) return "widget";
      const known = theirs?.(bearer);
      if (known) return known;
      throw new Denied("Unknown token", 401, false, !!theirs);
    }
    if (person || linking) return "browser";
    throw new Denied("This service token needs a Lines token too");
  };
}
export type Front = ReturnType<typeof createFront>;

export const frontOf = (env: Env) =>
  createFront({
    mode: env.auth,
    team: env.accessTeam,
    aud: env.accessAud,
    emails: env.emails,
    agentToken: env.agentToken,
    widgetToken: env.widgetToken,
  });

export interface AuthOptions {
  front: Front;
  door: Door;
  /** null: everybody counts as the first person, on a development machine. */
  codes: Codes | null;
  /** null: Lines isn't set up yet. */
  store: () => Store | null;
}
export const createAuth =
  ({ front, door, codes, store }: AuthOptions) =>
  async (req: Request): Promise<Caller> => {
    const known = store();
    const at = await front(req, known ? (token) => known.tokens.who(token) : undefined);
    if (typeof at === "object") {
      const { kind, owner, still, opened } = at;
      return { role: ({ agent: "mcp", box: "agent", widget: "widget" } as const)[kind], user: owner, still, opened };
    }
    const s = store();
    if (at !== "browser") {
      if (!s) throw new Denied("Lines isn't set up yet");
      // The ones in the settings are the first person's.
      if (s.first.out) throw new Denied(`${s.first.login} can't use Lines any more, and this token is theirs`, 403);
      if (at === "widget") return { role: at, user: s.first.id };
      // Once their box has a token of its own, this one gets no work any more, and only opens what an agent elsewhere may.
      const box = () => !s.tokens.linked(s.first.id);
      return box() ? { role: "agent", user: s.first.id, still: box } : { role: "mcp", user: s.first.id };
    }
    if (!codes) return s ? { role: "user", user: s.first.id } : { role: "setup", user: "" };
    const who = door.who(req);
    if (who) return { role: "user", user: who.id, still: who.still };
    if (codes.opened(req)) return { role: "setup", user: "" };
    throw new Denied("This browser isn't signed in", 401, true);
  };
export type Auth = ReturnType<typeof createAuth>;
