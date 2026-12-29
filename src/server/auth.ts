/**
 * Who is calling. People come through Cloudflare Access, which signs every request, or have signed this browser in with a
 * code. Agents, the dispatcher and the widgets also pass Access (with a service token), where there is one, and then show a
 * token of their own, which decides what they may do.
 */
import { timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";
import type { Env } from "./env";

export type Role = "user" | "agent" | "widget";
export class Denied extends Error {
  constructor(
    message: string,
    readonly status: 401 | 403 = 401,
    /** This browser can sign in on Lines' own page. */
    readonly door = false,
  ) {
    super(message);
  }
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export interface AuthConfig {
  mode: "access" | "code" | "off";
  team: string;
  aud: string;
  emails: string[];
  agentToken: string;
  widgetToken: string;
}
export function createAuth(c: AuthConfig, keys?: JWTVerifyGetKey, signedIn: (req: Request) => boolean = () => false) {
  const jwks = keys ?? (c.mode === "access" ? createRemoteJWKSet(new URL(`https://${c.team}/cdn-cgi/access/certs`)) : undefined);

  return async (req: Request): Promise<Role> => {
    let person = c.mode === "off" || (c.mode === "code" && signedIn(req));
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
    if (bearer) {
      if (c.agentToken && same(bearer, c.agentToken)) return "agent";
      if (c.widgetToken && same(bearer, c.widgetToken)) return "widget";
      throw new Denied("Unknown token");
    }
    if (person) return "user";
    if (c.mode === "code") throw new Denied("This browser isn't signed in", 401, true);
    throw new Denied("This service token needs a Lines token too");
  };
}

export const auth = (env: Env, signedIn: (req: Request) => boolean) =>
  createAuth(
    {
      mode: env.auth,
      team: env.accessTeam,
      aud: env.accessAud,
      emails: env.emails,
      agentToken: env.agentToken,
      widgetToken: env.widgetToken,
    },
    undefined,
    signedIn,
  );
