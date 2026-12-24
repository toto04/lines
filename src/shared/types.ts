/** Keys used everywhere: "repo#12" (PR or issue), "plan:id", "person:login", "task:id", "run:id". */
export type Key = string;

export type Action = "merge" | "review" | "ask" | "fix" | "decide" | "hand" | "agent" | "start" | "wait" | "stop" | "draft" | "done";

export interface Plan {
  id: string;
  name: string;
  /** Two letters for the ring. */
  code: string;
  /** A road has an issue tree on GitHub. The others only group a repo's work. */
  road: boolean;
  root?: Key;
  /** Colour name (see styles/tokens.css). Streams have none. */
  color?: string;
}

/**
 * clean: finished, nothing open. found: open comments. running: reviewing now. limited: out of reviews until `lifts`.
 * paused / skipped: needs a command to start. none: not installed or has not looked yet.
 */
export type RabbitState = "clean" | "found" | "running" | "limited" | "paused" | "skipped" | "none";

export interface Finding {
  path: string;
  line: number | null;
  title: string;
  severity: string | null;
  url: string;
}

export interface Rabbit {
  state: RabbitState;
  open: number;
  total: number;
  /** When the next review becomes available. */
  lifts: string | null;
  /** Commits were pushed after its last review. */
  stale: boolean;
  findings: Finding[];
}

export interface Review {
  by: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
  at: string;
}

interface Base {
  key: Key;
  title: string;
  plan: string;
  author: string;
  created: string;
  updated: string;
  closed: string | null;
  excerpt: string;
}

export interface Issue extends Base {
  type: "issue";
  open: boolean;
  /** Part of a plan's issue tree. */
  tree: boolean;
  assignees: string[];
  blockedBy: Key[];
}

export interface Pull extends Base {
  type: "pull";
  state: "open" | "merged" | "closed";
  /** How the plan was found. */
  via: "closes" | "mentions" | "scope" | "repo" | "deps";
  merged: string | null;
  lines: number;
  closes: Key[];
  refs: Key[];
  draft: boolean;
  checks: "SUCCESS" | "FAILURE" | "PENDING" | null;
  conflicts: boolean;
  decision: string | null;
  lastCommit: string | null;
  requested: string[];
  reviews: Review[];
  /** Open review threads started by people. CodeRabbit's are in `rabbit`. */
  threads: number;
  rabbit: Rabbit | null;
  warning: string | null;
}

export type Item = Issue | Pull;

export interface Task {
  id: string;
  title: string;
  why: string;
  detail: string;
  /** Who has to act or answer: "You", "Direttivo", "DPO", a login… */
  who: string;
  kind: "decide" | "hand";
  plan: string;
  /** The issue or PR it comes from. */
  from: Key | null;
  /** What can't move until this is done. */
  gates: Key[];
  /** Text ready to send. */
  message: string | null;
  state: "todo" | "asked" | "done";
  /** "agent" when one wrote it. */
  origin: "agent" | "you" | "import";
  run: string | null;
  created: string;
  updated: string;
}

export type RunKind = "review" | "rabbit-fix" | "rabbit-trigger" | "prepare" | "work" | "custom";
export type RunState =
  | "scheduled" // waits for `notBefore`
  | "queued" // waits for the dispatcher
  | "working"
  | "question" // waits for the user
  | "reported"
  | "failed"
  | "cancelled";

export interface Run {
  id: string;
  kind: RunKind;
  on: Key | null;
  title: string;
  brief: string;
  state: RunState;
  notBefore: string | null;
  /** T3 Code thread. */
  thread: string | null;
  summary: string | null;
  links: { label: string; url: string }[];
  error: string | null;
  seen: boolean;
  created: string;
  updated: string;
}

export interface Question {
  id: string;
  run: string;
  on: Key | null;
  text: string;
  options: string[];
  answer: string | null;
  created: string;
}

export interface Note {
  id: string;
  run: string | null;
  on: Key | null;
  kind: "progress" | "finding" | "warning";
  text: string;
  created: string;
}

export interface World {
  /** Whose dashboard this is. */
  me: string;
  now: string;
  version: number;
  sync: { at: string | null; error: string | null; busy: boolean };
  dispatcher: { at: string | null };
  /** Start of the time you were away, kept until the next long absence. */
  awaySince: string;
  plans: Plan[];
  items: Item[];
  tasks: Task[];
  runs: Run[];
  questions: Question[];
  notes: Note[];
  /** Your private notes by key. */
  mine: Record<Key, string>;
}

export interface Widget {
  at: string;
  total: number;
  counts: Partial<Record<Action, number>>;
  next: { key: Key; action: Action; verb: string; title: string; why: string; plan: string; url: string }[];
  plans: { id: string; name: string; code: string; color: string; done: number; total: number; blocked: number }[];
  agents: { working: number; waiting: number };
}
