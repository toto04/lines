/**
 * One Lines is about one GitHub organization. So a key like "web#12" leaves its name out, and everything that needs it, such
 * as an address on GitHub, asks here.
 */
import type { Key } from "./types";

const REFERENCE = /github\.com\/([\w-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)|(?:([\w-]+)\/(?=[A-Za-z]))?([A-Za-z][\w.-]*)?#(\d+)/gi;

export class Org {
  /** For the patterns below and in other files. */
  readonly pattern: string;
  private thingUrl: RegExp;
  private pullUrl: RegExp;
  private prefix: RegExp;

  constructor(readonly name: string) {
    this.pattern = name.replace(/[^\w-]/g, "\\$&");
    const repo = String.raw`^https://github\.com/${this.pattern}/([\w.-]+)`;
    this.thingUrl = new RegExp(String.raw`${repo}/(?:pull|issues)/(\d+)/?$`, "i");
    this.pullUrl = new RegExp(String.raw`${repo}/pull/(\d+)(?:[/?#]|$)`, "i");
    this.prefix = new RegExp(String.raw`(?<![\w./-])${this.pattern}/(?=[\w.-])`, "gi");
  }

  /** GitHub redirects /issues/N to /pull/N when N is a pull request. */
  url(k: Key): string | null {
    const m = /^([\w.-]+)#(\d+)$/.exec(k);
    return m ? `https://github.com/${this.name}/${m[1]}/issues/${m[2]}` : null;
  }
  /** The PR or issue a plain GitHub link points to. Links to a comment or a file lead further than Lines can. */
  thing(url: string): Key | null {
    const m = this.thingUrl.exec(url);
    return m ? `${m[1]}#${m[2]}` : null;
  }
  /** The PR a GitHub link points to, if it's one of the organization's. */
  pull(url: string): Key | null {
    const m = this.pullUrl.exec(url);
    return m ? `${m[1]}#${m[2]}` : null;
  }
  /**
   * Every PR and issue of the organization that a text names: "web#12", "Acme/web#12", "#12" and links. What names somebody
   * else's, such as "Other/web#12", is left out.
   */
  *refs(text: string): Generator<{ repo?: string; number: string }> {
    for (const [, linkOwner, linkRepo, linkNumber, owner, repo, number] of text.matchAll(REFERENCE)) {
      const whose = linkOwner ?? owner;
      if (!whose || whose.toLowerCase() === this.name.toLowerCase())
        yield { repo: linkRepo ?? repo, number: (linkNumber ?? number) as string };
    }
  }
  /** "Acme/web#12" is "web#12" here. */
  plain = (text: string) => text.replace(this.prefix, "");
  /** A repo's name for places with little room: "acme-website-api" is "website-api" at Acme. */
  short(repo: string, room: number): string {
    const [first = "", ...rest] = repo.split("-");
    const same = first.length > 2 && rest.length > 0 && this.name.toLowerCase().startsWith(first.toLowerCase());
    const s = repo.length > room && same ? rest.join("-") : repo;
    return s.length > room ? `${s.slice(0, room - 1)}…` : s;
  }
}

/** Finds a key however its repo is written: for GitHub, "Web#12" and "web#12" are the same. */
export function finder(known: Pick<ReadonlyMap<Key, unknown>, "has" | "keys">): (k: Key) => Key | undefined {
  let spelled: Map<string, Key> | undefined;
  return (k) => {
    if (known.has(k)) return k;
    spelled ??= new Map([...known.keys()].map((x) => [x.toLowerCase(), x]));
    return spelled.get(k.toLowerCase());
  };
}

/** A pattern for each organization, made once. */
export function perOrg<T>(make: (org: Org) => T): (org: Org) => T {
  const made = new WeakMap<Org, T>();
  return (org) => {
    const old = made.get(org);
    if (old !== undefined) return old;
    const t = make(org);
    made.set(org, t);
    return t;
  };
}
const orgs = new Map<string, Org>();
/** Always the same one for a name. */
export function orgOf(name: string): Org {
  const o = orgs.get(name) ?? new Org(name);
  orgs.set(name, o);
  return o;
}

/** What the page calls the machine with the agents until it has said its name. */
export const MACHINE = "your machine";
/** The same at the start of a sentence. A hostname stays as it is. */
export const atStart = (box: string) => (box === MACHINE ? "Your machine" : box);
