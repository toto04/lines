/**
 * A code from the server's log or from `bun run code`, for whoever runs the server. It opens the setup and "Status", for when
 * nobody can sign in, and says nothing about who somebody is. Only hashes are stored.
 */
import { randomInt } from "node:crypto";
import { cookieOf, hash, secret, setCookie } from "./door";
import type { Kv } from "./store";

const LETTERS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const COOKIE = "lines-setup";
const HOURS = 12;
/** Browsers that can have the setup open at once. The oldest one goes first. */
const MOST = 5;

/** Without those that look like another one. */
export const letters = (n: number) => Array.from({ length: n }, () => LETTERS[randomInt(LETTERS.length)]).join("");
/** People leave out dashes and type small letters. */
export const plain = (code: string) => code.toUpperCase().replace(/[^A-Z\d]/g, "");
interface Opened {
  hash: string;
  until: number;
}

export class Codes {
  constructor(private kv: Kv) {}

  /** A new code. The one before it stops working. */
  make(minutes?: number): string {
    const code = letters(12);
    this.kv.set("code", JSON.stringify({ hash: hash(code), until: minutes ? Date.now() + minutes * 60_000 : null }));
    return code.replace(/(.{4})(?=.)/g, "$1-");
  }

  /** Uses the code up and returns the cookie for this browser, or null if the code is wrong or too old. */
  enter(code: string, https: boolean): string | null {
    const saved = JSON.parse(this.kv.get("code") || "null") as { hash: string; until: number | null } | null;
    if (!saved || saved.hash !== hash(plain(code)) || (saved.until && saved.until < Date.now())) return null;
    this.kv.set("code", "");
    const token = secret();
    this.save([...this.all(), { hash: hash(token), until: Date.now() + HOURS * 36e5 }].slice(-MOST));
    return setCookie(COOKIE, token, HOURS * 3600, https);
  }

  /** Whoever finds the log later must not get in with it. */
  drop() {
    this.kv.set("code", "");
  }

  /** A code has been typed in this browser. */
  opened(req: Request): boolean {
    const token = cookieOf(req, COOKIE);
    return !!token && this.all().some((s) => s.hash === hash(token));
  }
  /** It has done its job, so the next person at this browser is nobody special. */
  close(req: Request): string {
    const token = cookieOf(req, COOKIE);
    if (token) this.save(this.all().filter((s) => s.hash !== hash(token)));
    return setCookie(COOKIE, "", 0, false);
  }

  private all(): Opened[] {
    const all = JSON.parse(this.kv.get("setup-open") || "[]") as Opened[];
    return all.filter((s) => s.until > Date.now());
  }
  private save(all: Opened[]) {
    this.kv.set("setup-open", JSON.stringify(all));
  }
}
