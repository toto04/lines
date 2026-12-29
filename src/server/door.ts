/**
 * How a browser proves who is using it. GitHub says who somebody is, and from then on a cookie does. Only hashes are stored,
 * so nobody gets in with what is in the database.
 */
import type { Database } from "bun:sqlite";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { now } from "./docs";

const DAYS = 30;
/** Browsers that one person can be signed in with at once. The oldest one goes first. */
const MOST = 20;
/** Long enough to type a password and find a phone. */
const WAY = 15 * 60;

export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const secret = () => randomBytes(32).toString("base64url");
export const cookieOf = (req: Request, name: string) =>
  new RegExp(`(?:^|;\\s*)${name}=([\\w-]+)`).exec(req.headers.get("cookie") ?? "")?.[1] ?? null;
/** Lax: the way back from GitHub has to bring it along. No seconds: the browser forgets it. */
export const setCookie = (name: string, value: string, seconds: number, https: boolean) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${https ? "; Secure" : ""}`;

/** Who is signed in where. */
export class Sessions {
  constructor(private db: Database) {}
  make(owner: string): string {
    const token = secret();
    const until = new Date(Date.now() + DAYS * 864e5).toISOString();
    this.db.transaction(() => {
      this.db.query("DELETE FROM sessions WHERE until <= ?").run(now());
      this.db.query("INSERT INTO sessions(hash,owner,created,until) VALUES(?,?,?,?)").run(hash(token), owner, now(), until);
      this.db
        .query(
          "DELETE FROM sessions WHERE owner=?1 AND hash NOT IN (SELECT hash FROM sessions WHERE owner=?1 ORDER BY created DESC, rowid DESC LIMIT ?2)",
        )
        .run(owner, MOST);
    })();
    return token;
  }
  owner(token: string): string | null {
    const r = this.db.query("SELECT owner FROM sessions WHERE hash=? AND until > ?").get(hash(token), now());
    return (r as { owner: string } | null)?.owner ?? null;
  }
  end(token: string) {
    this.db.query("DELETE FROM sessions WHERE hash=?").run(hash(token));
  }
  endAll(owner: string) {
    this.db.query("DELETE FROM sessions WHERE owner=?").run(owner);
  }
}

/** The cookies around it. */
export class Door {
  constructor(
    /** Where people open Lines. */
    private base: () => string,
    /** null: Lines isn't set up yet, so nobody has an account. */
    private sessions: () => Sessions | null,
  ) {}
  private get https() {
    return this.base().startsWith("https:");
  }
  /** With this prefix, no other site under the same domain can put a cookie of its own in the place of ours. */
  private name = (s: string) => `${this.https ? "__Host-" : ""}lines-${s}`;

  /** The account that this browser is signed in with. `still`: it's not over in the meantime. */
  who(req: Request): { id: string; still: () => boolean } | null {
    const token = cookieOf(req, this.name("session"));
    const id = token && this.sessions()?.owner(token);
    return id ? { id, still: () => this.sessions()?.owner(token) === id } : null;
  }
  /** Signs this browser in. Whoever was signed in with it before isn't any more. */
  open(req: Request, id: string): string {
    this.close(req);
    return setCookie(this.name("session"), this.sessions()?.make(id) ?? "", DAYS * 86400, this.https);
  }
  /** Signs this browser out. */
  close(req: Request): string {
    const token = cookieOf(req, this.name("session"));
    if (token) this.sessions()?.end(token);
    return setCookie(this.name("session"), "", 0, this.https);
  }

  /*
   * The way to GitHub and back. The browser keeps a secret, and GitHub only gets to see what follows from it. So nobody can
   * make somebody else's browser arrive with their own account, and a code that got lost on the way is worth nothing.
   */
  private state = (way: string) => createHmac("sha256", way).update("state").digest("base64url");
  begin(req: Request): { cookie: string; state: string; challenge: string } {
    // Two tabs of one browser are on the same way.
    const old = cookieOf(req, this.name("way"));
    const way = old?.length === 43 ? old : secret();
    return {
      cookie: setCookie(this.name("way"), way, WAY, this.https),
      state: this.state(way),
      challenge: createHash("sha256").update(way).digest("base64url"),
    };
  }
  /** The secret, if this is the way that this browser is on. */
  back(req: Request, state: string | null): string | null {
    const way = cookieOf(req, this.name("way"));
    return way && state === this.state(way) ? way : null;
  }
  arrived = () => setCookie(this.name("way"), "", 0, this.https);
}
