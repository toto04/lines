/**
 * What opens Lines for something that can't sign in: a widget, or an agent that isn't on its owner's machine. Each one belongs
 * to a person and opens only what its kind needs. Only hashes are stored, so a token is shown once, when it's made.
 */
import type { Database } from "bun:sqlite";
import type { Token, TokenKind } from "../shared/types";
import { newId, now } from "./docs";
import { hash, secret } from "./door";
import { Conflict } from "./errors";

/** Nobody needs more, and unlike an old browser none of them may stop working by itself. */
const MOST = 20;
/** A widget asks all the time. That doesn't have to be written down each time. */
const USED_EVERY = 60_000;

export class Tokens {
  constructor(private db: Database) {}
  make(owner: string, kind: TokenKind, name: string): string {
    const { n } = this.db.query("SELECT count(*) AS n FROM tokens WHERE owner=?").get(owner) as { n: number };
    if (n >= MOST) throw new Conflict(`You have ${MOST} tokens. Revoke one that nothing uses any more.`);
    const token = secret();
    this.db
      .query("INSERT INTO tokens(id,hash,owner,kind,name,created) VALUES(?,?,?,?,?,?)")
      .run(newId("tok_"), hash(token), owner, kind, name, now());
    return token;
  }
  /** Whose it is and what it's for. `still`: nobody has revoked it in the meantime. `opened`: call it when it did open something. */
  who(token: string): { owner: string; kind: TokenKind; still: () => boolean; opened: () => void } | null {
    const find = () =>
      this.db.query("SELECT id, owner, kind, used FROM tokens WHERE hash=?").get(hash(token)) as
        | (Pick<Token, "id" | "kind" | "used"> & { owner: string })
        | null;
    const t = find();
    if (!t) return null;
    const opened = () => {
      // Also when the clock was set back since.
      if (!t.used || Math.abs(Date.now() - Date.parse(t.used)) >= USED_EVERY)
        this.db.query("UPDATE tokens SET used=? WHERE id=?").run(now(), t.id);
    };
    return { owner: t.owner, kind: t.kind, still: () => !!find(), opened };
  }
  of(owner: string): Token[] {
    return this.db
      .query("SELECT id, kind, name, created, used FROM tokens WHERE owner=? ORDER BY created DESC, rowid DESC")
      .all(owner) as Token[];
  }
  /** false: they have no such token. */
  revoke(owner: string, id: string): boolean {
    return this.db.query("DELETE FROM tokens WHERE owner=? AND id=?").run(owner, id).changes > 0;
  }
  revokeAll(owner: string) {
    this.db.query("DELETE FROM tokens WHERE owner=?").run(owner);
  }
}
