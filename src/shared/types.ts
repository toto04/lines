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
  /** The issue it comes from, and all of them when several are joined. */
  root?: Key;
  roots?: Key[];
  /** One of these issues is still open on GitHub. */
  rootOpen?: boolean;
  /** Words in a title that put work in this plan: `feat(groups): …`, `[Groups] …`. */
  scopes?: string[];
  /** Colour name (see styles/tokens.css). Streams have none. */
  color?: string;
}

/** What an agent has set for a plan. Everything else comes from GitHub and the layout (see src/server/layout.ts). */
export interface PlanSetup {
  /** The plan's id. */
  id: string;
  /** The issue it comes from. Plans made of a whole repo have none. */
  root: Key | null;
  name?: string;
  code?: string;
  /** A colour name from styles.css. */
  color?: string;
  scopes?: string[];
  /** Other issues whose sub-issues belong to it too. */
  also?: Key[];
  created: string;
  updated: string;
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
  /** Findings that are only in the text of its latest review. They have no thread, so nobody can resolve them. */
  extra: number;
}

export interface Review {
  by: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
  /** Their latest review of any kind. It tells if they were asked again since they last said something. */
  at: string;
  /** When they approved or asked for changes. `at` moves on when they only comment later. It tells if a fix came after it. */
  decided: string;
  /** The commit it looked at. */
  commit: string | null;
  /** It has a text, or they opened threads. GitHub also makes a review out of every answer in somebody else's thread. */
  own: boolean;
  /** Threads they opened: still open, and resolved. */
  left: number;
  settled: number;
}

/**
 * Something on a pull request that waits for a reaction: an open thread, a review or a comment. Only from the team and
 * CodeRabbit. The repos are public, and nobody else may set an agent in motion.
 */
export interface Talk {
  kind: "thread" | "review" | "comment";
  from: string;
  /** Who spoke last. */
  last: string;
  at: string;
  url: string;
  /**
   * The author and whoever opened the thread have both answered `ANSWERS` times, and it's still open. Their agents leave it
   * alone from then on, and the two people decide. Everybody sees the same: it only depends on what is on GitHub.
   */
  stuck?: Side[];
}
/** One of the two in a thread that goes nowhere. */
export interface Side {
  by: string;
  /** What they said last. Only for the page: it must never get into a message for an agent. */
  text: string;
  at: string;
  /** When they answered, oldest first. */
  answers: string[];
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
  /** How the plan was found. says: its description has a line like "Part of backend#306". */
  via: "closes" | "says" | "mentions" | "scope" | "repo" | "deps";
  merged: string | null;
  lines: number;
  closes: Key[];
  refs: Key[];
  draft: boolean;
  checks: "SUCCESS" | "FAILURE" | "PENDING" | null;
  conflicts: boolean;
  decision: string | null;
  lastCommit: string | null;
  branch: string;
  /** The newest commit. */
  head: string | null;
  /** From a fork, whoever's it is. */
  fork: boolean;
  /** From a fork of somebody outside the team. */
  outside: boolean;
  talk: Talk[];
  requested: string[];
  /** When each of them was asked last. */
  askedAt?: Record<string, string>;
  /** A whole team was asked for a review. Lines doesn't know who that is. */
  askedTeam?: boolean;
  /** Somebody was asked at some point, also if the request was taken back. */
  wasAsked?: boolean;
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
  /** The login of whoever does it. Nobody: anybody can take it. */
  assignee: string | null;
  /** New each time somebody takes it, so that nobody frees it by a page from before that. */
  claim?: string;
  /** Who has to be asked: "Board", "Legal", a login… Nobody: it's done by hand. */
  asks: string | null;
  /** The login of whoever wrote it, themselves or through their agent. */
  by: string;
  /** Who else has changed what it says since. */
  also?: string[];
  plan: string;
  /** The issue or PR it comes from. */
  from: Key | null;
  /** What can't move until this is done. */
  gates: Key[];
  /** What has to be merged or closed before this can be done. Without it, Lines looks for it in the text. */
  after?: Key[];
  /** Text ready to send. */
  message: string | null;
  state: "todo" | "asked" | "done";
  /** "agent" when one wrote it. */
  origin: "agent" | "person" | "import";
  run: string | null;
  created: string;
  updated: string;
}

/** Two pull requests that should be merged one after the other. GitHub has no place for that, so agents tell Lines. */
export interface MergeOrder {
  id: string;
  first: Key;
  next: Key;
  /** Goes on after "… goes first because". */
  why: string;
  /** Something breaks the other way round. Otherwise it's only the better order. */
  must: boolean;
  /** The runs that said so. */
  runs: string[];
  /** The login of whoever doesn't want to follow it. It counts for everybody. */
  ignored?: string;
  /** The agents took back an order that the user ignores. Kept, so that it's still ignored if one of them says it again. */
  withdrawn?: boolean;
  /** The first is merged, and the agent on the next one has checked that it still fits. Only the server knows when. */
  checked?: string;
  created: string;
  updated: string;
}

export type RunKind = "review" | "look-after" | "ask-review" | "rabbit-fix" | "rabbit-trigger" | "prepare" | "work" | "custom";
export type RunState =
  | "scheduled" // waits for `notBefore`
  | "queued" // waits for the dispatcher
  | "working"
  | "question" // waits for the user
  | "watching" // done for now: Lines wakes it when something happens on its pull request
  | "reported"
  | "failed"
  | "cancelled";

/** How a run stays with its pull request. Lines watches, so the agent costs nothing while it waits. */
export interface Follow {
  as: "reviewer" | "author";
  /** When the user asked for it. An approval from before doesn't end it. */
  from: string;
  /** What happened before this has been handed over already. */
  since: string;
  /** The newest commit the agent knows. */
  sha: string | null;
  /** The commit it was last told failing checks or conflicts about. */
  failed: string | null;
  clash: string | null;
  /** The user's other agent has reviewed the pull request. Its comments carry the user's name, so they need their own signal. */
  nudge: string | null;
  /** The reviewer knows that the author asked for another look. GitHub doesn't say when they asked. */
  asked?: boolean;
  /** Pull requests that had to be merged before this one, and the agent knows that they are. */
  landed?: Key[];
  /** The threads by address that the user let this agent go on with, and when. `told`: the agent knows. */
  goOn?: Record<string, { at: string; told?: boolean }>;
  rounds: number;
}

export interface Run {
  id: string;
  kind: RunKind;
  on: Key | null;
  title: string;
  brief: string;
  state: RunState;
  notBefore: string | null;
  /** For one that starts with a wake: how it was before, in case that is taken back before the dispatcher starts it. */
  was?: { brief: string; follow: Follow | null };
  /** T3 Code thread. */
  thread: string | null;
  /** Opens the thread in T3 Code. */
  link: string | null;
  /** The thread shows a question or a confirmation in T3 Code. */
  waiting: boolean;
  /** The pull request it opened or takes care of. */
  pr: Key | null;
  follow: Follow | null;
  summary: string | null;
  links: { label: string; url: string }[];
  error: string | null;
  seen: boolean;
  /** When Lines told the dispatcher to settle its thread in T3 Code. Empty again when the thread gets a new message. */
  settled?: string | null;
  /** When its last turn started, if Lines woke it, and when it ended. Commits in between can be anybody's: see `pushed`. */
  woken?: string;
  ended?: string;
  /** When the dispatcher last began a launch or a command for GitHub, and how often it tried or looked for it. */
  tried?: string | null;
  tries?: number;
  /** When the dispatcher said it posted the CodeRabbit command. */
  posted?: string | null;
  /** Matching GitHub comments already present before this CodeRabbit command. */
  priorComments?: string[];
  /** It ended as `failed`, but it may have worked: nobody could tell Lines. */
  unsure?: boolean;
  /** The PR head read by the dispatcher before it delivered the round, and when delivery was acknowledged. */
  reviewRound?: { head: string; from: string };
  /** The newest commit the agent says it pushed, and the bounds of the turn that reported it. */
  pushed?: { sha: string; from: string; until: string };
  /**
   * The head and review that prompted an automatic request, or how a job without evidence got here. `first`: it goes to the
   * default reviewer, and there is no review yet.
   */
  reviewRequest?: { head: string; at: string; first?: true } | "manual" | "discarded";
  /** Lines started it by itself: they were asked for the review, or the pull request was ready. */
  auto?: "asked" | "ready";
  /** When the user said that they go on with the issue it gave back. */
  kept?: string;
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

export interface OpenRoadmapRoot {
  key: Key;
  title: string;
  plan: string;
}

/** That somebody else's agent is on something. Nothing more about it leaves the server: not what it does, nor how far it is. */
export interface Busy {
  on: Key;
  who: string;
  since: string;
  /** Only on a pull request of its owner's: it isn't done there, so nobody should merge it yet. */
  holds?: true;
}

export interface World {
  /** The organization on GitHub that all of this is about. */
  org: string;
  /** What the user calls the machine with their agents. */
  box: string;
  /** Whose dashboard this is. */
  me: string;
  /** They can free a to-do that somebody else has. */
  admin?: boolean;
  now: string;
  version: number;
  sync: { at: string | null; error: string | null; busy: boolean };
  /**
   * `old`: it runs a version that can't wake agents or ask for reviews yet. `behind`: it can't assign issues or settle
   * threads yet. `none`: this person has no machine. `since`: when it was linked with a code. `update`: Lines has a newer
   * `lines-box` for it, and which. `repos`: those on it that an agent can start in, or null if it hasn't said.
   * `firstReview`: it can ask the default reviewer.
   */
  dispatcher: {
    at: string | null;
    old: boolean;
    behind?: boolean;
    reviewEvidence?: boolean;
    firstReview?: boolean;
    none?: boolean;
    since?: string | null;
    update?: number | null;
    repos?: string[] | null;
  };
  /** Start of the time you were away, kept until the next long absence. */
  awaySince: string;
  plans: Plan[];
  items: Item[];
  /** Roadmap issues may block work even though they are left out of the item list. */
  openRoots?: OpenRoadmapRoot[];
  /** People who can be asked for a review, the busiest reviewers first. */
  team: string[];
  /** Whom Lines asks to review the user's new pull requests, and since when. null: nobody. */
  reviewer?: DefaultReviewer | null;
  /** Who has reviewed in each repo lately, most often first. */
  reviewers: Record<string, string[]>;
  tasks: Task[];
  /** Which pull request goes before which. A copy that a browser saved earlier doesn't have it. */
  orders?: MergeOrder[];
  runs: Run[];
  /** What the agents of others are on. */
  busy?: Busy[];
  questions: Question[];
  notes: Note[];
  /** Your private notes by key. */
  mine: Record<Key, string>;
}

/** Somebody with an account. `out`: they left the organization, or an admin removed them. */
export interface Member {
  id: string;
  login: string;
  admin: boolean;
  created: string;
  out: "left" | "removed" | null;
}
/** What a token is for: a widget reads the summary, an agent has the tools of the MCP server. */
export type TokenKind = "widget" | "agent";
/** `name`: where its owner uses it. `used`: null if nothing ever did. */
export interface Token {
  id: string;
  kind: TokenKind;
  name: string;
  created: string;
  used: string | null;
}
/** Which first reviews start without a click: none, those that somebody asks for, or all of the team's. */
export type AutoReviews = "off" | "asked" | "team";
/** `since`: what was open before doesn't count. */
export interface DefaultReviewer {
  login: string;
  since: string;
}
/** Your own page. */
export interface AccountInfo {
  /** false: nobody has to sign in here, on a development machine. */
  signOut: boolean;
  /** Your own, the newest first. */
  tokens: Token[];
  /**
   * The one with your agents. `at`: when it last asked for work. `since`: when it was linked, or null if it uses the token in
   * the settings of Lines.
   */
  machine: { name: string | null; at: string | null; since: string | null } | null;
  reviews: AutoReviews;
  /** The login of the default reviewer, also of one who has left. */
  reviewer: string | null;
  /** Everybody with an account, for admins. */
  members: Member[] | null;
}

/** What links a machine. `version`: of the `lines-box` that Lines has. `access`: Cloudflare Access is in front of Lines, and lets no new machine through. */
export interface LinkCode {
  code: string;
  until: string;
  version: number;
  access: boolean;
}

/** Where the setup stands. `code`: whoever runs the server has to go on. `sign-in`: it's done, and this browser is nobody's yet. */
export interface SetupState {
  step: "code" | "org" | "install" | "who" | "done" | "sign-in";
  /** A code has been typed in this browser, so it may see "Status". */
  opened?: boolean;
  org: string | null;
  /** Where to go on GitHub for this step. */
  app: { name: string; url: string; settings: string } | null;
  /** What went wrong on the way back from GitHub. */
  problem: string | null;
}

/** How Lines and GitHub get along, for the page "Status". */
export interface StatusInfo {
  /** `app`: with its own GitHub App. `token`: with GITHUB_TOKEN. */
  by: "app" | "token" | "nothing";
  app: {
    name: string;
    settings: string;
    /** Where to choose its repos, once it's installed. */
    repos: string | null;
    /** Where to install it, if it isn't. */
    install: string | null;
    /** Somebody has deleted it on GitHub. */
    gone: boolean;
  } | null;
  /** GITHUB_TOKEN is still set, though Lines has an App. */
  leftover: boolean;
  read: { at: string | null; error: string | null; full: string | null };
  hooks: { on: boolean; at: string | null; problem: string | null };
  quota: { left: number; limit: number; resets: string } | null;
  repos: { read: string[]; left: { name: string; why: string }[] };
  /** What couldn't be found out right now, and other things that need an admin. */
  problems: string[];
}

export interface Widget {
  at: string;
  total: number;
  counts: Partial<Record<Action, number>>;
  next: { key: Key; action: Action; verb: string; title: string; why: string; plan: string; url: string }[];
  plans: { id: string; name: string; code: string; color: string; done: number; total: number; blocked: number }[];
  agents: { working: number; waiting: number };
}
