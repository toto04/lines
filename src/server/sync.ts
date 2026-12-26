/** Keeps the copy of GitHub fresh and moves CodeRabbit runs along. */
import { rabbitCommand } from "../shared/logic";
import type { Run } from "../shared/types";
import { env } from "./env";
import { followTick } from "./follow";
import { changedIds, fetchAll, fetchByIds, fetchTeam, pulses, quota } from "./github";
import type { Store } from "./store";

const FULL_EVERY = 24 * 36e5;
/** Raise it when the fragments in github.ts ask for something new, so that everything is read again once. */
const SHAPE = "4";
const TRIGGER_TIMEOUT = 20 * 60_000;

export class Syncer {
  private running: Promise<void> | null = null;
  private again = false;
  private pulse = new Map<string, string>();
  constructor(private store: Store) {}

  start() {
    const loop = async () => {
      await this.now();
      setTimeout(loop, env.pollSeconds * 1000);
    };
    void loop();
    setInterval(() => {
      rabbitTick(this.store);
      followTick(this.store);
    }, 20_000);
  }

  /** Reads now. Calls that arrive in the middle share one more read after it. */
  now(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.read().finally(() => {
      this.running = null;
      if (this.again) {
        this.again = false;
        void this.now();
      }
    });
    return this.running;
  }

  private async read() {
    const { store } = this;
    const started = new Date();
    const full = store.get("fullAt");
    const first = !store.size;
    if (first) {
      store.sync = { ...store.sync, busy: true };
      store.changed();
    }
    let diff = 0;
    let error: string | null = null;
    try {
      if (!env.githubToken) throw new Error("GITHUB_TOKEN is not set");
      if (quota.remaining < 300 && new Date(quota.resetAt) > started) throw new Error(`Waiting for GitHub's quota until ${quota.resetAt}`);
      if (!full || store.get("shape") !== SHAPE || +started - +new Date(full) > FULL_EVERY) {
        const team = await fetchTeam(store.team);
        if (team.length) store.setTeam(team);
        diff += store.saveRaw(await fetchAll(60)).length;
        store.set("shape", SHAPE);
        store.set("fullAt", started.toISOString());
      } else {
        const [a, now] = await Promise.all([changedIds(store.stamp, full), pulses(store.openPullIds())]);
        const ids = new Set(a.ids);
        for (const [id, p] of now) if (this.pulse.get(id) !== p) ids.add(id);
        diff += store.saveRaw([...a.raws, ...(await fetchByIds([...ids]))]).length;
        for (const [id, p] of now) this.pulse.set(id, p);
      }
      store.set("syncAt", started.toISOString());
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      console.error("sync:", error);
    }
    const was = store.sync;
    store.sync = { at: error ? was.at : started.toISOString(), error, busy: false };
    if (diff || was.busy || was.error !== error) store.changed();
    rabbitTick(store);
    followTick(store);
  }
}

/**
 * CodeRabbit triggers go out one at a time: its limit counts per person, so a second one right after the first would
 * only hit the limit again. A run waits for the limit to lift, posts, then watches what CodeRabbit answers.
 */
export function rabbitTick(store: Store, at = Date.now()) {
  const runs = store.activeRuns().filter((r) => r.kind === "rabbit-trigger");
  if (!runs.length) return;
  const m = store.model();
  const over = (r: Run, summary: string) => store.updateRun(r.id, { state: "reported", summary });
  const closed = (r: Run) => over(r, "The pull request was closed in the meantime.");
  const later = (r: Run, lifts: string) =>
    store.updateRun(r.id, { state: "scheduled", notBefore: new Date(+new Date(lifts) + 60_000).toISOString() });

  // A command can wait in the queue while Naydra is off. Clear it before it can hold up the next one.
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
      store.updateRun(r.id, {
        state: "failed",
        unsure: !r.posted,
        error: r.posted
          ? "CodeRabbit didn't answer the comment within 20 minutes."
          : "CodeRabbit didn't react within 20 minutes, and Naydra couldn't tell if the comment went out. Check the pull request.",
      });
    else busy = true;
  }
  if (busy) return;

  // One limit covers all of a person's pull requests, so the latest one known holds every trigger back.
  const lifts = pending.map((r) => (r.on ? m.pull(r.on)?.rabbit?.lifts : null)).filter((x) => !!x && +new Date(x) > at) as string[];
  const hold = lifts.sort().at(-1);
  const waiting = pending.filter((r) => store.getRun(r.id).state === "scheduled").sort((a, b) => (a.created < b.created ? -1 : 1));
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
      if (r.notBefore !== next) store.updateRun(r.id, { notBefore: next });
      continue;
    }
    if (r.notBefore && +new Date(r.notBefore) > at) continue;
    store.updateRun(r.id, { state: "queued", brief: rabbitCommand(p), tried: null, tries: 0, posted: null });
    return;
  }
}
