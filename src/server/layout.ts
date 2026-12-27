/**
 * What plans and repos look like before anybody changes them. An issue with sub-issues becomes a plan by itself, and each
 * repo is a group for its other work, so an organization needs none of this. What is saved as its layout gives some of them
 * other names, and agents change plans with `lines_plan` while Lines runs. That wins over the layout.
 */
export interface PlanConfig {
  id: string;
  name: string;
  code: string;
  color?: string;
  /** Issues whose sub-issue tree is this plan. The first one is where the plan links to. */
  roots?: string[];
  /** Repos where every issue belongs to it. In a group, "*" stands for all that no other group has. */
  repos?: string[];
  /** Commit scopes in PR titles, e.g. feat(groups): … */
  scopes?: string[];
}
export interface Layout {
  plans: PlanConfig[];
  groups: PlanConfig[];
}
export const NO_LAYOUT: Layout = { plans: [], groups: [] };

/** Every organization has these two. */
export const DEPS: PlanConfig = { id: "deps", name: "Dependency updates", code: "UP" };
export const OTHER: PlanConfig = { id: "other", name: "Everything else", code: "OT" };

/** Colours for plans that nobody has given one. */
export const SPARE_COLORS = ["indigo", "mint", "rose", "sand"];

/** What agents call the colours, and their names in styles.css. Each has a dark and a light version there. */
export const COLORS = {
  red: "people",
  green: "assoc",
  lime: "groups",
  blue: "links",
  purple: "webeep",
  orange: "broadcast",
  cyan: "crypto",
  pink: "projects",
  indigo: "indigo",
  mint: "mint",
  rose: "rose",
  sand: "sand",
} as const;
export type ColorName = keyof typeof COLORS;

/** A root needs at least this many sub-issues to become a plan by itself. One that an agent has set up needs only one. */
export const MIN_SUB_ISSUES = 3;
