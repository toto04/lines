/**
 * Brings a database from an earlier Lines up to date. `PRAGMA user_version` counts the steps it has been through. Before the
 * first one that is missing, a copy of the file is saved next to it, and either all steps work or none.
 */
import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, renameSync, rmSync } from "node:fs";
import type { Layout } from "./layout";

/** What the settings say. The upgrade only fills in what they leave out. */
export interface Hints {
  org: string;
  me: string;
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

/**
 * Until version 2, all of it was one person's, and nothing said whose. Now they are the first account, and everything goes to
 * them: runs, questions, notes, the queue, their own notes, when they were here, and the box.
 */
const owners: Step = (db, h) => {
  // The tables that were missing have just been created as they should be.
  const old = (table: string) => !db.query("SELECT 1 FROM pragma_table_info(?) WHERE name='owner'").get(table);
  const kv = (k: string) => (db.query("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | null)?.v ?? null;
  const docs = ["runs", "questions", "notes", "outbox"].filter(old);
  const own = old("mine");
  const login = h.me || kv("me");
  if (!login && [...docs, ...(own ? ["mine"] : [])].some((t) => db.query(`SELECT 1 FROM ${t} LIMIT 1`).get()))
    throw new Error("LINES_ME is not set. It's your GitHub login: everything in this database becomes that person's.");
  const id = `u${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
  // SQLite can't add a column that must have a value. The order of the rows decides between two from the same millisecond.
  for (const t of docs) {
    db.run(`CREATE TABLE new_${t}(id TEXT PRIMARY KEY, owner TEXT NOT NULL, created TEXT NOT NULL, json TEXT NOT NULL)`);
    db.query(`INSERT INTO new_${t}(rowid,id,owner,created,json) SELECT rowid,id,?,created,json FROM ${t} ORDER BY rowid`).run(id);
    db.run(`DROP TABLE ${t}`);
    db.run(`ALTER TABLE new_${t} RENAME TO ${t}`);
  }
  if (own) {
    db.run("CREATE TABLE new_mine(owner TEXT NOT NULL, key TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(owner, key))");
    db.query("INSERT INTO new_mine(owner,key,text) SELECT ?,key,text FROM mine ORDER BY rowid").run(id);
    db.run("DROP TABLE mine");
    db.run("ALTER TABLE new_mine RENAME TO mine");
  }
  // Without a login, only the setup has been here so far, and whoever finishes it gets the first account.
  if (!login) return;
  db.query("INSERT INTO users(id,login,admin,created,lastSeen,awaySince) VALUES(?,?,1,?,?,?)").run(
    id,
    login,
    new Date().toISOString(),
    kv("lastSeen"),
    kv("awaySince"),
  );
  db.query("INSERT INTO boxes(owner,name,version,at) VALUES(?,?,?,?)").run(id, kv("box"), kv("dispatcherV"), kv("dispatcherAt"));
  db.run("DELETE FROM kv WHERE k IN ('lastSeen','awaySince','box','dispatcherV','dispatcherAt')");
};

/**
 * Until version 3, a to-do was always the user's, and `who` said "You" or whom they had to ask. Now it says both: who does it,
 * and who has to answer. All that exist are the first person's.
 */
const todos: Step = (db, h) => {
  const me = h.me || (db.query("SELECT v FROM kv WHERE k='me'").get() as { v: string } | null)?.v || "";
  const first = db.query("SELECT login FROM users ORDER BY login=?1 COLLATE NOCASE DESC, created, rowid LIMIT 1").get(me);
  // Nobody is here yet, so there is no to-do either.
  if (!first) return;
  const { login } = first as { login: string };
  const save = db.query("UPDATE tasks SET json=? WHERE id=?");
  for (const r of db.query("SELECT id, json FROM tasks").all() as { id: string; json: string }[]) {
    const { who: said, kind: _, origin, state, ...t } = JSON.parse(r.json) as Record<string, string | null>;
    // Lines only ever saved text there. Anything else must not keep it from starting.
    const who = String(said ?? "");
    const asks = !who || ["you", login.toLowerCase()].includes(who.toLowerCase()) ? null : who;
    const now = {
      ...{ assignee: login, asks, by: login },
      // Without anybody who has to answer, there is nothing to wait for.
      state: state === "asked" && !asks ? "todo" : state,
      origin: origin === "you" ? "person" : origin,
    };
    save.run(JSON.stringify({ ...t, ...now }), r.id);
  }
};

/** An order that is ignored says who did that. Until now there was only one person who could. */
const ignores: Step = (db, h) => {
  // Whoever it was until now. The settings can name somebody else from this start on.
  const me = (db.query("SELECT v FROM kv WHERE k='me'").get() as { v: string } | null)?.v || h.me;
  const first = db.query("SELECT login FROM users ORDER BY login=?1 COLLATE NOCASE DESC, created, rowid LIMIT 1").get(me);
  const save = db.query("UPDATE orders SET json=? WHERE id=?");
  for (const r of db.query("SELECT id, json FROM orders").all() as { id: string; json: string }[]) {
    const { ignored, ...o } = JSON.parse(r.json) as { ignored?: boolean };
    if (ignored !== undefined) save.run(JSON.stringify(ignored && first ? { ...o, ignored: (first as { login: string }).login } : o), r.id);
  }
};

/** Until version 5, whoever got in was the first person. A code from the log signed a browser in, which it doesn't any more. */
const accounts: Step = (db) => {
  for (const column of ["github INTEGER", "out TEXT"])
    if (!db.query("SELECT 1 FROM pragma_table_info('users') WHERE name=?").get(column.split(" ")[0] as string))
      db.run(`ALTER TABLE users ADD COLUMN ${column}`);
  db.run("DELETE FROM kv WHERE k='sessions'");
  // A setting could bring private repos in, for the only person there was. Now others see what is here.
  db.run("DELETE FROM gh WHERE json_extract(json, '$.repository.isPrivate')");
};

/** Only ever add to the end. */
const STEPS: Step[] = [names, owners, todos, ignores, accounts];

/** The step this file is at. A new one has everything already. */
function stepOf(db: Database, path: string): number {
  const at = version(db);
  if (at > STEPS.length)
    throw new Error(
      `${path} was last used by a newer Lines (its version is ${at}, this Lines knows ${STEPS.length}). Start the newer one again, or put back the copy that was saved next to it before the update.`,
    );
  return isUsed(db) ? at : STEPS.length;
}

/** Saves the file as it is now, under a name that nobody else has. Only its owner may read it: the keys of the GitHub App are in it. */
function save(db: Database, path: string, at: number): string {
  const copy = `${path}.v${at}-${crypto.randomUUID().slice(0, 8)}`;
  // SQLite makes the file as open as the process allows, and only the server is always strict about that.
  const usual = process.umask(0o077);
  try {
    db.query("VACUUM INTO ?").run(copy);
    // Some file systems have rules of their own for new files, and then the umask counts for nothing.
    chmodSync(copy, 0o600);
  } catch (e) {
    rmSync(copy, { force: true });
    throw e;
  } finally {
    process.umask(usual);
  }
  return copy;
}

/**
 * Call it before anything else writes to the database. `tables` creates those that are missing, which every step can count on.
 * `settle` comes last. If it fails, the file stays as it was.
 */
export function upgrade<T>(db: Database, path: string, h: Hints, { tables, settle }: { tables: () => void; settle: () => T }): T {
  const before = stepOf(db, path);
  // SQLite can't do this inside the transaction.
  const copy = before < STEPS.length && path !== ":memory:" ? save(db, path, before) : null;
  let done: { from: number; settled: T };
  try {
    // Immediate: from here on nobody else writes. `bun run code` can have upgraded the file since the copy, so look again.
    done = db
      .transaction(() => {
        const from = stepOf(db, path);
        tables();
        for (const step of STEPS.slice(from)) step(db, h);
        if (version(db) !== STEPS.length) db.run(`PRAGMA user_version=${STEPS.length}`);
        return { from, settled: settle() };
      })
      .immediate();
  } catch (e) {
    // Nothing has changed, so the copy is worth nothing. A container that restarts again and again would fill the disk with them.
    if (copy) rmSync(copy, { force: true });
    throw e;
  }
  if (!copy) return done.settled;
  if (done.from !== before) {
    // Whoever did the upgrade has a copy of their own, and this one may be from after it.
    rmSync(copy, { force: true });
    return done.settled;
  }
  // The short name is for the first one. One that is there already stays.
  const short = `${path}.v${before}`;
  const name = existsSync(short) ? copy : short;
  if (name !== copy) renameSync(copy, name);
  console.log(`The database is up to date now. The one from before is saved as ${name}`);
  return done.settled;
}
