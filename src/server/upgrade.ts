/**
 * Brings a database from an earlier Lines up to date. `PRAGMA user_version` counts the steps it has been through. Before the
 * first one that is missing, a copy of the file is saved next to it, and either all steps work or none.
 */
import type { Database } from "bun:sqlite";
import { existsSync, rmSync } from "node:fs";
import type { Layout } from "./layout";

/** What the settings say. The upgrade only fills in what they leave out. */
export interface Hints {
  org: string;
}
type Step = (db: Database, h: Hints) => void;

const version = (db: Database) => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
const isUsed = (db: Database) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get();

/**
 * Until version 1, Lines was for one organization, and its names were in the code. This is the only place that still has
 * them. It can go once lines.tommasomorganti.com has started with it.
 */
const names: Step = (db, h) => {
  const org = "PoliNetworkOrg";
  // The file doesn't say what it is about, but the addresses in what GitHub answered do. A typo in the settings would give the
  // whole database, and the jobs in it, to somebody else's organization.
  const asked = h.org || org;
  const owners = ownersIn(db);
  if (owners.size && !owners.has(asked.toLowerCase()))
    throw new Error(
      `This database is about ${[...owners].join(" and ")}, and LINES_ORG says ${asked}. Correct LINES_ORG, or use another file (LINES_DB).`,
    );
  if (h.org && h.org.toLowerCase() !== org.toLowerCase()) return;
  const layout: Layout = {
    plans: [
      { id: "people", name: "People & Soci", code: "PS", color: "people", roots: ["admin#146"], scopes: ["people", "soci"] },
      {
        id: "assoc",
        name: "Associations portal",
        code: "AP",
        color: "assoc",
        roots: ["admin#235", "admin#207"],
        scopes: ["associations", "associazioni"],
      },
      { id: "groups", name: "Group search", code: "GS", color: "groups", roots: ["backend#45"], scopes: ["groups", "labels"] },
      { id: "links", name: "Short group links", code: "SL", color: "links", roots: ["backend#145"] },
      { id: "webeep", name: "WeBeep Sync", code: "WB", color: "webeep", repos: ["webeep-sync"] },
      { id: "broadcast", name: "Broadcasts", code: "BC", color: "broadcast", roots: ["telegram#120"], scopes: ["broadcast"] },
      { id: "crypto", name: "Telegram encryption", code: "TE", color: "crypto", roots: ["backend#136"] },
      { id: "projects", name: "Projects", code: "PJ", color: "projects", roots: ["admin#80"], scopes: ["projects", "progetti"] },
    ],
    groups: [
      { id: "web", name: "Website", code: "WE", repos: ["web"] },
      { id: "dashboard", name: "Dashboard", code: "DA", repos: ["admin"] },
      { id: "bot", name: "Telegram bot", code: "TB", repos: ["telegram"], scopes: ["campaign-spam", "auto-moderation", "moderation"] },
      { id: "platform", name: "Backend platform", code: "BE", repos: ["backend"] },
      { id: "documenti", name: "Regulations", code: "RE", scopes: ["regulations", "documenti", "documents"] },
      { id: "esign", name: "eSign", code: "ES", repos: ["esign"], scopes: ["esign"] },
      { id: "vault", name: "Vault", code: "VA", repos: ["vault"] },
      { id: "live", name: "Live Audience", code: "LA", repos: ["live-audience"] },
      { id: "infra", name: "Infrastructure", code: "IN", repos: ["polinetwork-cd", "terraform"] },
      { id: "auth", name: "Auth", code: "AU", repos: ["auth", "auth-kit"] },
      { id: "rankings", name: "Rankings", code: "RA", repos: ["Rankings"] },
      { id: "aule", name: "Aule", code: "AL", repos: ["aule"] },
      { id: "glass", name: "Glass", code: "GL", repos: ["glass"] },
      { id: "docs", name: "Docs", code: "DO", repos: ["docs"] },
      { id: "polinetcc", name: "polinet.cc", code: "PC", repos: ["polinet.cc"] },
      { id: "other", name: "Everything else", code: "OT", repos: ["*"] },
    ],
  };
  const keep = db.query("INSERT INTO kv VALUES(?,?) ON CONFLICT(k) DO NOTHING");
  for (const [k, v] of Object.entries({ org, me: "toto04", box: "Naydra", layout: JSON.stringify(layout) })) keep.run(k, v);
};

/** Whose repos the stored records are from. Quotes inside a text are escaped, so what people wrote can't look like this. */
function ownersIn(db: Database): Set<string> {
  const out = new Set<string>();
  const rows = db.query(`SELECT json FROM gh WHERE json LIKE '%"url":"https://github.com/%'`).all() as { json: string }[];
  for (const r of rows)
    for (const m of r.json.matchAll(/"url":"https:\/\/github\.com\/([\w-]+)\//g)) out.add((m[1] as string).toLowerCase());
  return out;
}

/** Only ever add to the end. */
const STEPS: Step[] = [names];

/** Saves the copy, if there is something to save. */
function prepare(db: Database, path: string): { from: number; copy: string | null } {
  const at = version(db);
  if (at > STEPS.length)
    throw new Error(
      `${path} was last used by a newer Lines (its version is ${at}, this Lines knows ${STEPS.length}). Start the newer one again, or put back the copy that was saved next to it before the update.`,
    );
  // A new database has everything already.
  if (!isUsed(db)) return { from: STEPS.length, copy: null };
  if (at === STEPS.length || path === ":memory:") return { from: at, copy: null };
  const name = `${path}.v${at}`;
  const copy = existsSync(name) ? `${name}-${Date.now()}` : name;
  db.query("VACUUM INTO ?").run(copy);
  return { from: at, copy };
}

/**
 * Call it before anything else writes to the database. `tables` creates those that are missing, which every step can count on.
 * `settle` comes last. If it fails, the file stays as it was.
 */
export function upgrade<T>(db: Database, path: string, h: Hints, { tables, settle }: { tables: () => void; settle: () => T }): T {
  const { from, copy } = prepare(db, path);
  let settled: T;
  try {
    settled = db.transaction(() => {
      tables();
      for (const step of STEPS.slice(from)) step(db, h);
      if (version(db) !== STEPS.length) db.run(`PRAGMA user_version=${STEPS.length}`);
      return settle();
    })();
  } catch (e) {
    // Nothing has changed, so the copy is worth nothing. A container that restarts again and again would fill the disk with them.
    if (copy) rmSync(copy, { force: true });
    throw e;
  }
  if (copy) console.log(`The database is up to date now. The one from before is saved as ${copy}`);
  return settled;
}
