/** Keeps the copy of GitHub fresh and moves CodeRabbit runs along. */
import { rabbitCommand } from "../shared/logic";
import type { Key, Run } from "../shared/types";
import { followTick } from "./follow";
import { changedIds, fetchAll, fetchByIds, fetchTeam, fetchTree, lookUp, NO_QUOTA, pulses, type Source } from "./github";
import type { Person } from "./person";
import { type Raw, rawKey } from "./raw";
import type { Store } from "./store";

const FULL_EVERY = 24 * 36e5;
/** A full read that failed is tried again after this long, then twice as long, up to an hour. It costs too much for every minute. */
const FULL_RETRY = 2 * 60_000;
const FULL_RETRY_MAX = 36e5;
/** Raise it when the fragments in github.ts ask for something new, so that everything is read again once. */
const SHAPE = "5";
const TRIGGER_TIMEOUT = 20 * 60_000;
/** Webhooks come in crowds, a dozen for one push. Reading for each would use up GitHub's limit. */
const HOOK_GAP = 10_000;

/** Which repos the GitHub App may read, as text. When it changes, everything is read again. */
const givenTo = (given: Source["given"]) => (given ? JSON.stringify([...given.keys()].sort()) : "");

/** Paged reads can see a moving record at both addresses. Settle disagreements by ID before writing either one. */
async function reconcile(source: Source, raws: Raw[], missing: Raw[], scope: ReadonlyMap<string, string>) {
  const check = new Set(missing.map((r) => r.id));
  const at = new Map<string, Key>();
  const idAt = new Map<Key, string>();
  for (const raw of raws) {
    const key = rawKey(raw);
    const otherKey = at.get(raw.id);
    const otherId = idAt.get(key);
    if (otherKey && otherKey !== key) check.add(raw.id);
    if (otherId && otherId !== raw.id) {
      check.add(otherId);
      check.add(raw.id);
    }
    at.set(raw.id, key);
    idAt.set(key, raw.id);
  }
  const found = await lookUp(source, [...check], scope);
  const gone = [...missing, ...raws.filter((r) => check.has(r.id))].map(rawKey);
  const list = [...raws.filter((r) => !check.has(r.id)), ...found];
  idAt.clear();
  for (const raw of list) {
    const key = rawKey(raw);
    const other = idAt.get(key);
    if (other && other !== raw.id) throw new Error("GitHub reported different records at the same address");
    idAt.set(key, raw.id);
  }
  return { list, gone };
}

export class Syncer {
  private running: Promise<void> | null = null;
  private again = false;
  private queued = Promise.resolve();
  private pulse = new Map<string, string>();
  /** The last full read, if it failed. */
  private failed: { delay: number; until: number; error: string } | null = null;
  /** What GitHub last said about an issue's links. It can count blockers that this token doesn't see, so our copy may differ for good. */
  private links = new Map<string, string>();
  /** What webhooks were about. Linking issues isn't an update for GitHub, so those have to be read by name. */
  private named = new Set<string>();
  private hook: { timer: ReturnType<typeof setTimeout> | null; at: number } = { timer: null, at: 0 };
  constructor(
    private store: Store,
    private source: Source,
    private pollSeconds = 60,
  ) {}

  /** Returns how to stop it. That is done once nothing is being read any more. */
  start(): () => Promise<void> {
    let next: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    const loop = async () => {
      // Whatever goes wrong, it looks again in a minute.
      await this.now().catch((e) => console.error("sync:", e));
      if (!over) next = setTimeout(loop, this.pollSeconds * 1000);
    };
    void loop();
    const ticks = setInterval(() => tick(this.store), 20_000);
    return async () => {
      over = true;
      this.again = false;
      clearTimeout(next);
      clearInterval(ticks);
      if (this.hook.timer) clearTimeout(this.hook.timer);
      await this.queued;
    };
  }

  /** Reads now. Calls that arrive in the middle share one more read after it. */
  now(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.serial(() => this.read()).finally(() => {
      this.running = null;
      if (this.again) {
        this.again = false;
        void this.now();
      }
    });
    return this.running;
  }

  /** Reads soon, for a webhook. `ids` are the records that it names. */
  soon(ids: string[] = []) {
    // Anybody's issue can be linked to one of ours. Only what is here already is read again.
    for (const id of ids) if (this.store.stamp(id)) this.named.add(id);
    if (this.hook.timer) return;
    const wait = Math.max(0, this.hook.at + HOOK_GAP - Date.now());
    this.hook.timer = setTimeout(() => {
      this.hook = { timer: null, at: Date.now() };
      void this.now();
    }, wait);
  }

  /** Lines has another way into GitHub now, so what went wrong with the last one is over. */
  connected() {
    this.failed = null;
    this.source.quota = NO_QUOTA;
    void this.now();
  }

  /** A plan refresh and a sync can touch the same records. Finish each read and write before the next one starts. */
  private serial(work: () => Promise<void>): Promise<void> {
    const next = this.queued.then(work);
    this.queued = next.catch(() => {});
    return next;
  }

  /** Reads one issue and everything below it now. Linking issues isn't an update for GitHub, so an old one could wait a day. */
  look(root: Key): Promise<void> {
    return this.serial(async () => {
      await this.scope();
      const found = await fetchTree(this.source, root);
      const ids = new Set(found.map((r) => r.id));
      // What was taken out of it still says otherwise here.
      const gone = this.store.below(root).filter((id) => !ids.has(id));
      if (this.store.saveRaw([...found, ...(await fetchByIds(this.source, gone))]).length) this.store.changed();
    });
  }

  private async scope() {
    const given = await this.source.access.given();
    this.source.given = given && new Map(given.map((r) => [r.name, r.isPrivate]));
  }

  private async read() {
    const { store, source } = this;
    const started = new Date();
    const at = started.toISOString();
    const full = store.get("fullAt");
    const first = !store.size;
    const teamBefore = store.team;
    if (first) {
      store.sync = { ...store.sync, busy: true };
      store.changed();
    }
    let diff = 0;
    let error: string | null = null;
    let all = false;
    try {
      const { quota } = source;
      if (quota.remaining < 300 && new Date(quota.resetAt) > started) throw new Error(`Waiting for GitHub's quota until ${quota.resetAt}`);
      await this.scope();
      const given = givenTo(source.given);
      const due =
        !full || store.get("shape") !== SHAPE || (store.get("fullGiven") ?? "") !== given || +started - +new Date(full) > FULL_EVERY;
      all = due && +started >= (this.failed?.until ?? 0);
      if (all) {
        const { raws, listed, scope, missed } = await fetchAll(source, 60);
        // The organization has repos, so this says something about GitHub or the token.
        const wasListed = store.get("fullListed");
        if (!listed && (store.size || Number(wasListed) || (full && wasListed === null)))
          throw new Error("GitHub listed no repositories, so Lines keeps what it had");
        const previous = new Map(Object.entries(JSON.parse(store.get("fullRepos") ?? "{}") as Record<string, string>));
        const missing = store.missing(raws, (r) => missed(r, previous.get(r.repository.name)));
        const team = await fetchTeam(source, store.team, scope.keys());
        const { list, gone } = await reconcile(source, raws, missing, scope);
        for (const {
          repository: { name },
        } of list) {
          const known = previous.get(name);
          if (known && !scope.has(name)) scope.set(name, known);
        }
        diff += store.saveRaw(list, gone, { at, full: { shape: SHAPE, listed, repos: Object.fromEntries(scope), team, given } }).length;
        const open = new Set(store.openPullIds());
        for (const id of this.pulse.keys()) if (!open.has(id)) this.pulse.delete(id);
        for (const id of this.links.keys()) if (store.links(id) === undefined) this.links.delete(id);
        this.failed = null;
      } else if (!full) {
        // Nothing to go on from until the first full read works.
        error = this.failed?.error ?? null;
      } else {
        const linked = (id: string) => this.links.get(id) ?? store.links(id);
        const [a, now] = await Promise.all([changedIds(source, store.stamp, linked, full), pulses(source, store.openPullIds())]);
        const ids = new Set([...a.ids, ...this.named]);
        const named = [...this.named];
        for (const [id, p] of now) if (this.pulse.get(id) !== p) ids.add(id);
        diff += store.saveRaw([...a.raws, ...(await fetchByIds(source, [...ids]))], [], { at }).length;
        for (const id of named) this.named.delete(id);
        for (const [id, p] of now) this.pulse.set(id, p);
        for (const [id, l] of a.links) this.links.set(id, l);
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      console.error("sync:", error);
      if (all) {
        const delay = this.failed ? Math.min(FULL_RETRY_MAX, this.failed.delay * 2) : FULL_RETRY;
        this.failed = { delay, until: Date.now() + delay, error };
      }
    }
    const was = store.sync;
    // The changes of the last minute can still arrive when the full read doesn't work, but the user should know.
    store.sync = { at: error ? was.at : at, error: error ?? this.failed?.error ?? null, busy: false };
    if (diff || teamBefore !== store.team || was.busy || was.error !== store.sync.error) store.changed();
    tick(store);
  }
}

/** Moves everybody's runs along. The queue and all limits are each person's own, and so is what goes wrong. */
function tick(store: Store) {
  for (const my of store.everybody().filter((p) => !p.out))
    try {
      rabbitTick(my);
      followTick(my);
    } catch (e) {
      console.error(`runs of ${my.login}:`, e);
    }
}

/**
 * CodeRabbit triggers go out one at a time: its limit counts per person, so a second one right after the first would
 * only hit the limit again. A run waits for the limit to lift, posts, then watches what CodeRabbit answers.
 */
export function rabbitTick(my: Person, at = Date.now()) {
  const runs = my.activeRuns().filter((r) => r.kind === "rabbit-trigger");
  if (!runs.length) return;
  const m = my.model();
  const over = (r: Run, summary: string) => my.updateRun(r.id, { state: "reported", summary });
  const closed = (r: Run) => over(r, "The pull request was closed in the meantime.");
  const later = (r: Run, lifts: string) =>
    my.updateRun(r.id, { state: "scheduled", notBefore: new Date(+new Date(lifts) + 60_000).toISOString() });

  // A command can wait in the queue while the dispatcher is off. Clear it before it can hold up the next one.
  const pending: Run[] = [];
  for (const r of runs) {
    if ((r.state === "scheduled" || r.state === "queued") && (!r.on || m.pull(r.on)?.state !== "open")) closed(r);
    else pending.push(r);
  }

  let busy = false;
  for (const r of pending.filter((x) => x.state === "working" || x.state === "queued")) {
    const b = r.on ? m.pull(r.on)?.rabbit : null;
    if (r.state === "queued") {
      busy = true;
      continue;
    }
    if (b && ["running", "clean", "found"].includes(b.state) && !b.stale)
      over(r, b.state === "running" ? "CodeRabbit is reviewing." : `CodeRabbit reviewed: ${b.open} open.`);
    else if (b?.state === "limited" && b.lifts && +new Date(b.lifts) > at) later(r, b.lifts);
    else if (at - +new Date(r.updated) > TRIGGER_TIMEOUT)
      my.updateRun(r.id, {
        state: "failed",
        unsure: !r.posted,
        error: r.posted
          ? "CodeRabbit didn't answer the comment within 20 minutes."
          : `CodeRabbit didn't react within 20 minutes, and ${my.box} couldn't tell if the comment went out. Check the pull request.`,
      });
    else busy = true;
  }
  if (busy) return;

  // One limit covers all of a person's pull requests, so the latest one known holds every trigger back.
  const lifts = pending.map((r) => (r.on ? m.pull(r.on)?.rabbit?.lifts : null)).filter((x) => !!x && +new Date(x) > at) as string[];
  const hold = lifts.sort().at(-1);
  // Active runs come newest first, also those from the same millisecond.
  const waiting = pending.filter((r) => my.getRun(r.id).state === "scheduled").reverse();
  for (const r of waiting) {
    const p = r.on ? m.pull(r.on) : undefined;
    if (p?.state !== "open") {
      closed(r);
      continue;
    }
    if (p.rabbit && ["running", "clean", "found"].includes(p.rabbit.state) && !p.rabbit.stale) {
      over(r, "CodeRabbit had already started by itself.");
      continue;
    }
    if (hold) {
      const next = new Date(+new Date(hold) + 60_000).toISOString();
      if (r.notBefore !== next) my.updateRun(r.id, { notBefore: next });
      continue;
    }
    if (r.notBefore && +new Date(r.notBefore) > at) continue;
    my.updateRun(r.id, { state: "queued", brief: rabbitCommand(p), tried: null, tries: 0, posted: null, notBefore: null });
    return;
  }
}
