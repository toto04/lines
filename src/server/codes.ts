/**
 * How a browser gets in when nothing in front of Lines asks who it is: with a code from the server's log, once. After that a
 * cookie does. Only hashes are stored. Accounts take the place of this one day (docs/multi-user.md, phase 3).
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import type { Kv } from "./store";

const LETTERS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const COOKIE = "lines-session";
const DAYS = 30;
/** Browsers that can be signed in at once. The oldest one goes first. */
const MOST = 20;

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
/** People leave out dashes and type small letters. */
const plain = (code: string) => code.toUpperCase().replace(/[^A-Z\d]/g, "");
interface Session {
  hash: string;
  until: number;
}

export class Codes {
  constructor(private kv: Kv) {}

  /** A new code. The one before it stops working. */
  make(minutes?: number): string {
    const code = Array.from({ length: 12 }, () => LETTERS[randomInt(LETTERS.length)]).join("");
    this.kv.set("code", JSON.stringify({ hash: hash(code), until: minutes ? Date.now() + minutes * 60_000 : null }));
    return code.replace(/(.{4})(?=.)/g, "$1-");
  }

  /** Uses the code up and returns the cookie for this browser, or null if the code is wrong or too old. */
  enter(code: string, https: boolean): string | null {
    const saved = JSON.parse(this.kv.get("code") || "null") as { hash: string; until: number | null } | null;
    if (!saved || saved.hash !== hash(plain(code)) || (saved.until && saved.until < Date.now())) return null;
    this.kv.set("code", "");
    const token = randomBytes(32).toString("base64url");
    const all = [...this.sessions(), { hash: hash(token), until: Date.now() + DAYS * 864e5 }];
    this.kv.set("sessions", JSON.stringify(all.slice(-MOST)));
    // Lax: the way back from GitHub has to bring it along.
    return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DAYS * 86400}${https ? "; Secure" : ""}`;
  }

  /** Whoever finds the log later must not get in with it. */
  drop() {
    this.kv.set("code", "");
  }

  signedIn(req: Request): boolean {
    const token = new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`).exec(req.headers.get("cookie") ?? "")?.[1];
    if (!token) return false;
    const h = hash(token);
    return this.sessions().some((s) => s.hash === h);
  }

  private sessions(): Session[] {
    const all = JSON.parse(this.kv.get("sessions") || "[]") as Session[];
    return all.filter((s) => s.until > Date.now());
  }
}
