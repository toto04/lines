/**
 * The codes that link a machine. Its owner gets one on their page and types it there, and the machine gets a token for it.
 * They're only in memory, as hashes: after a restart of Lines a new one is a click away.
 */
import { letters, plain } from "./codes";
import { hash } from "./door";

const MINUTES = 10;
const TRIES = 5;
const HALF = 4;

interface Link {
  first: string;
  /** Of the whole code. */
  hash: string;
  until: number;
  wrong: number;
}

/**
 * The first half of a code finds it, and the second is the secret. So wrong tries count for the code that they're about, and
 * nobody can use up those of others without knowing half of it.
 */
export class LinkCodes {
  /** By owner, so that there is one for each. */
  private codes = new Map<string, Link>();

  /** A new code. The one before it stops working. */
  make(owner: string): { code: string; until: string } {
    this.live();
    this.codes.delete(owner);
    let first: string;
    do first = letters(HALF);
    while ([...this.codes.values()].some((c) => c.first === first));
    const second = letters(HALF);
    const until = Date.now() + MINUTES * 60_000;
    this.codes.set(owner, { first, hash: hash(first + second), until, wrong: 0 });
    return { code: `${first}-${second}`, until: new Date(until).toISOString() };
  }
  /** Whose code it is. It's still good after this: see `end`. null, whatever is wrong with it. */
  owner(typed: string): string | null {
    const code = plain(typed);
    const found = this.live().find(([, c]) => code.length === 2 * HALF && c.first === code.slice(0, HALF));
    if (!found) return null;
    const [owner, c] = found;
    if (c.hash === hash(code)) return owner;
    if (++c.wrong >= TRIES) this.codes.delete(owner);
    return null;
  }
  /** It's used, or its owner can't use Lines any more. */
  end(owner: string) {
    this.codes.delete(owner);
  }
  private live() {
    for (const [owner, c] of this.codes) if (c.until <= Date.now()) this.codes.delete(owner);
    return [...this.codes];
  }
}
