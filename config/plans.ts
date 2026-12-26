/**
 * How plans look before anybody changes them. An issue with sub-issues becomes a plan by itself (see derive.ts), and agents
 * set names, colours and scopes with `lines_plan` while Lines runs. What they save wins over this file, so a new plan
 * doesn't belong here. The streams do: they group each repo's other work.
 */
export interface PlanConfig {
  id: string;
  name: string;
  code: string;
  color?: string;
  /** Issues whose sub-issue tree is this plan. The first one is where the plan links to. */
  roots?: string[];
  /** Repos where every issue belongs to the plan. */
  repos?: string[];
  /** Commit scopes in PR titles, e.g. feat(groups): … */
  scopes?: string[];
}

export const ROADS: PlanConfig[] = [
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
];

export const STREAMS: PlanConfig[] = [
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
  { id: "deps", name: "Dependency updates", code: "UP" },
  { id: "other", name: "Everything else", code: "OT" },
];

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
