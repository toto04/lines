/** `lines_plan`: how an agent sets up a plan, and what it hears about the links that are still missing on GitHub. */
import { z } from "zod";
import { age, type Model, plural } from "../shared/logic";
import type { Key, Plan, PlanSetup } from "../shared/types";
import { mentions, planId } from "./derive";
import { COLORS, type ColorName } from "./layout";
import { type RawIssue, rawKey } from "./raw";
import { Conflict, NotFound, type Store } from "./store";

const KEY = /^[\w.-]+#\d+$/;
const NAMES = Object.keys(COLORS) as [ColorName, ...ColorName[]];

export const PlanInput = z.object({
  plan: z.string().min(2).max(120).describe('Its roadmap issue as "repo#12", or a plan\'s id from lines_context'),
  name: z.string().trim().min(2).max(32).optional().describe('One to three words, without "plan" or "roadmap": "Switches"'),
  code: z
    .string()
    .regex(/^[\p{L}\d]{2}$/u, "Exactly two letters")
    .optional()
    .describe("Two letters for its ring. Without it they come from the name."),
  color: z.enum(NAMES).optional().describe("Pick one that no other plan under way has. The answer lists the free ones."),
  scopes: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[\p{L}\d][\p{L}\d ._/-]{0,30}$/u),
    )
    .max(8)
    .optional()
    .describe("Words that put work in this plan: feat(<scope>): … in a pull request, [<scope>] … in an issue. Replaces the old list."),
  also: z
    .array(z.string().regex(KEY, 'Use the form "repo#12"'))
    .max(6)
    .optional()
    .describe("Other roadmap issues that belong to the same plan. Replaces the old list."),
  reset: z.boolean().default(false).describe("Forget what was set before, and start from what GitHub says"),
});
type Input = z.infer<typeof PlanInput>;

/** Which plan an agent means, and since when Lines knows its issues. */
export interface Target {
  id: string;
  roots: Key[];
  stale: boolean;
}

const issueOf = (store: Store, k: Key): RawIssue => {
  const r = store.raw(k);
  if (!r) throw new NotFound(`${k} isn't in Lines. Check the repo name and number.`);
  if (r.__typename !== "Issue") throw new Conflict(`${k} is a pull request. A plan comes from an issue.`);
  return r;
};
const rootedAt = (m: Model, k: Key) => m.w.plans.find((p) => p.roots?.includes(k));

export async function setUpPlan(store: Store, look: (root: Key) => Promise<void>, a: Input): Promise<Target> {
  const byKey = KEY.test(a.plan);
  let stale = false;
  const fresh = async (keys: Key[]) => {
    for (const k of keys)
      await look(k).catch((e) => {
        console.error("plan:", e instanceof Error ? e.message : e);
        stale = true;
      });
  };
  const named = byKey ? undefined : store.model().plans.get(a.plan);
  if (!byKey && !named) throw new NotFound(`There is no plan "${a.plan}". Use its roadmap issue, or an id from lines_context.`);
  if (named && !named.road)
    throw new Conflict(
      `"${named.name}" only groups a repo's other work, so there is nothing to set. A plan needs an issue with sub-issues.`,
    );
  await fresh([...new Set([...(byKey ? [a.plan] : (named?.roots ?? [])), ...(a.also ?? [])])]);

  const m = store.model();
  let plan = named;
  if (byKey) {
    issueOf(store, a.plan);
    plan = rootedAt(m, a.plan);
    const inside = m.issue(a.plan);
    const home = inside?.tree ? m.plans.get(inside.plan) : undefined;
    if (!plan && home) throw new Conflict(`${a.plan} is a part of "${home.name}". To change that plan, use "${home.root ?? home.id}".`);
  }
  const id = plan?.id ?? planId(a.plan);
  const root = plan ? (plan.root ?? null) : a.plan;

  for (const k of a.also ?? []) {
    issueOf(store, k);
    const other = rootedAt(m, k);
    if (other && other.id !== id && (other.roots?.length !== 1 || planId(k) !== other.id))
      throw new Conflict(`${k} belongs to "${other.name}" already.`);
    const inside = m.issue(k);
    if (inside?.tree && inside.plan !== id) throw new Conflict(`${k} is a part of "${m.plans.get(inside.plan)?.name}" already.`);
  }
  for (const s of a.scopes ?? []) {
    const other = m.w.plans.find((p) => p.id !== id && p.scopes?.includes(s) && !(a.also ?? []).some((k) => p.root === k));
    if (other) throw new Conflict(`The scope "${s}" belongs to "${other.name}" already. One word can't put work in two plans.`);
  }

  const set: Partial<PlanSetup> = {
    ...(a.name && { name: a.name }),
    ...(a.code && { code: a.code.toUpperCase() }),
    ...(a.color && { color: COLORS[a.color] }),
    ...(a.scopes && { scopes: [...new Set(a.scopes)] }),
    ...(a.also && { also: [...new Set(a.also)].filter((k) => k !== root) }),
  };
  if (a.reset) store.resetPlan(id);
  if (Object.keys(set).length) store.setPlan(id, root, set);
  return { id, roots: byKey && !plan ? [a.plan, ...(set.also ?? [])] : [], stale };
}

const colorName = (token?: string) => NAMES.find((n) => COLORS[n] === token);

/** How a plan looks now, and what its issues say in words but not in links. */
export function checkPlan(store: Store, t: Target) {
  const m = store.model();
  const p: Plan | undefined = m.plans.get(t.id);
  const roots = p?.roots?.length ? p.roots : t.roots;
  const line = m.line(t.id);
  const done = line.filter((s) => s.state === "done").length;
  const at = m.finished(t.id);
  const taken = new Set(
    m
      .roads()
      .going.filter((x) => x.id !== t.id)
      .map((x) => x.color),
  );
  return {
    plan: p
      ? { id: p.id, name: p.name, code: p.code, color: colorName(p.color), scopes: p.scopes ?? [], issues: roots }
      : "Not a plan yet. What you set is saved and counts as soon as the issue has sub-issues.",
    ...(p && {
      state: at
        ? `Finished ${age(at, m.now)}, so it's put away. It comes back by itself when something new is opened for it.`
        : `${done} of ${line.length} issues done. Can start now: ${
            line
              .filter((s) => s.state === "ready")
              .map((s) => s.issue.key)
              .join(", ") || "none"
          }`,
    }),
    missing: missing(store, m, roots),
    freeColors: NAMES.filter((n) => !taken.has(COLORS[n])),
    ...(t.stale && { careful: "GitHub didn't answer just now, so this comes from Lines' last copy. Check again in a few minutes." }),
  };
}

const TASK = /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\].*$/gm;
const BLOCKED = /\b(?:blocked by|depends on)\b[^.\n]*/gi;

/** Links that only exist as text. Nothing but issue numbers leaves the descriptions: anybody may have written the rest. */
function missing(store: Store, m: Model, roots: Key[]): string[] {
  const out: string[] = [];
  const find = store.finder();
  const issues = (k: Key) => {
    const x = find(k);
    return x && store.raw(x)?.__typename === "Issue" ? x : undefined;
  };
  const inside = new Set<Key>(roots);
  for (const k of roots) for (const s of m.line(rootedAt(m, k)?.id ?? "")) inside.add(s.issue.key);
  for (const k of roots) {
    const r = store.raw(k);
    if (r?.__typename !== "Issue") continue;
    const [repo, n] = k.split("#");
    const how = `gh api -X POST repos/${store.org.name}/${repo}/issues/${n}/sub_issues -F sub_issue_id=$(gh api repos/${store.org.name}/<repo>/issues/<number> --jq .id)`;
    const named = mentions(store.org, r, issues, (r.body?.match(TASK) ?? []).join("\n")).filter((x) => !inside.has(x));
    if (named.length)
      out.push(
        `${k} lists ${named.join(", ")}, but ${named.length === 1 ? "it isn't a sub-issue" : "they aren't sub-issues"} of it. For each: ${how}`,
      );
    else if (!r.subIssues.totalCount) out.push(`${k} has no sub-issues. For each: ${how}`);
  }
  const loose = [...inside].flatMap((k) => {
    const r = store.raw(k);
    if (r?.__typename !== "Issue" || r.state !== "OPEN" || roots.includes(k)) return [];
    const linked = new Set(r.blockedBy.nodes.flatMap((b) => (b ? rawKey(b) : [])));
    const says = mentions(store.org, r, issues, (r.body?.match(BLOCKED) ?? []).join("\n"));
    return says.filter((b) => !linked.has(b) && !roots.includes(b) && m.isOpen(b)).map((b) => `${k} by ${b}`);
  });
  if (loose.length)
    out.push(
      `${plural(loose.length, "blocker")} only written in the text: ${loose.join(", ")}. If they are real, for each: gh api -X POST repos/${store.org.name}/<repo>/issues/<number>/dependencies/blocked_by -F issue_id=$(gh api repos/${store.org.name}/<blocker's repo>/issues/<blocker's number> --jq .id)`,
    );
  return out;
}
