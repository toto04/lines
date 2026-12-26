# Lines

PoliNetwork's pull requests, issues and plans as a metro network, and a direct line to the agents on Naydra.

A solid coloured sign is something to do. A ring is a plan, a stop is an issue, a capsule is a pull request, an amber diamond is a to-do outside GitHub.

## How it fits together

```
GitHub ──read──▶ Lines (Nayru, behind Cloudflare Access) ◀── you, on the Mac and iPhone
                   ▲ poll for jobs        ▲ MCP: to-dos, notes, questions, reports
                   └── dispatcher ──▶ T3 Code ──▶ agents (all on Naydra)
```

- **Server** (`src/server`): Bun and SQLite. Reads GitHub every minute and never writes to it. It asks each repo for its latest changes and only reads those in full, about 400 of the 5,000 points an hour that GitHub allows.
- **Rules** (`src/shared/logic.ts`): what needs whom, what blocks what. The page, the widgets and the MCP server all use this one file.
- **Page** (`src/web`): React.
- **Dispatcher** (`src/dispatcher`): runs on Naydra and only connects outward. It starts T3 Code threads, passes your answers on, posts CodeRabbit's `review` and `resume` commands, asks people for the reviews you pick, asks them to look again when an agent has made the changes they wanted, and assigns you the issues that you hand over. It does nothing else on GitHub by itself.

## Agents that stay with a pull request

An agent ends its turn when its work is posted. From then on Lines watches the pull request, which costs nothing, and writes to the same T3 Code thread when there is something to do (`src/server/follow.ts`).

|          | Wakes up for                                                   | Ends when                                  |
| -------- | -------------------------------------------------------------- | ------------------------------------------ |
| Reviewer | new commits, answers in its own threads                        | it approves, or the pull request is closed |
| Author   | comments by the team and CodeRabbit, failing checks, conflicts | it's merged or closed                      |

- Lines waits until two minutes pass without a change, so several comments make one round. At most three agents are awake at once this way, and one stops after ten rounds until you say "Keep watching".
- If the thread is busy, for example because you are talking to it, Lines tries again five minutes later.
- Only people who can be assigned issues in the organization, and CodeRabbit, wake an agent. CodeRabbit's answers to anybody else don't count. Messages carry links, never the text of a comment.
- Pull requests from outside the team are read once. Their code isn't run, and nobody approves them for you.
- GitHub doesn't let you approve or request changes on your own pull requests, so there a reviewer only comments. It and the author wake each other until the reviewer finds nothing more.
- What you write yourself on your own pull request wakes nobody: agents use your account, so Lines can't tell you apart. Write in the thread instead.

## Who has what

"Now" shows each thing in one place only, and `board()` in `src/shared/logic.ts` decides which:

| Section           | What is there                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| Things need you   | an agent's question first, then what to merge, review, ask for, fix or decide, and issues an agent gave back |
| With your agents  | what an agent works on, starts soon or will take care of. A pull request comes back when its turn ends       |
| Assigned to you   | your open issues without a pull request or an agent, and why                                                 |
| Ready to hand off | issues of a plan that nobody has and nothing blocks                                                          |
| You're waiting on | other people                                                                                                 |

- **Handing over an issue** assigns it to you on GitHub once the agent has really started. Whoever was assigned before stays. If you cancel, or the agent fails, it stays yours, and "Things need you" asks if it still is: send another agent, unassign yourself on GitHub, or say "I'm on it". That moves it to "Assigned to you", and Lines asks again after a week without a pull request.
- **When an agent has made the changes a reviewer asked for**, Lines asks that reviewer to look again, once for each of their reviews. It waits for checks and CodeRabbit, up to 20 minutes, and asks nobody while checks fail. If you pushed the changes yourself, sent an agent for something else, the agent left a thread without an answer, or the request failed, "Ask again" is on your list instead.
- An issue takes one agent at a time. Before you send one, Lines says if somebody else is assigned or has a pull request open.
- **Threads in T3 Code are settled** when their pull request is merged or closed, or, without one, when their issue is closed. A thread that is busy is left alone until it's free, and a new message brings it back. This needs T3 Code 0.1.18 on Naydra. Until then the threads wait in line.
- What waited while Naydra was off and has become pointless isn't sent any more.

`tests/flows.test.ts` plays these journeys, and random ones, against a made-up GitHub and T3 Code.

## Plans

Any open issue with three or more sub-issues becomes a plan. No pull request here is needed for that. What a plan holds and in which order is read from GitHub's sub-issues and "blocked by" links, and lives nowhere else.

**How it looks** is up to the agents. `lines_plan` sets a name, two letters, a colour, the words that put work in it, and other roadmap issues that belong to it, and the page shows that at once. It also reads the plan from GitHub again and lists what its text says but no link does, with the commands that add the links. Whoever plans work for you should call it at the end, and for somebody else's plan it's enough to ask any agent. What it saves wins over `config/plans.ts`, which has the first plans and the repos' streams.

**What belongs to it**, in this order: the issue a pull request closes, the plan's own repo, the scope in a title (`feat(switches): …`, or `[Switches] …` for an issue by the team), a line such as "Part of backend#306" or "Follow-up to backend#307", the issues a pull request mentions, its repo. A mention alone doesn't count for work newer than the plan's last issue.

**When it's finished** it moves to "finished plans", below the others, by itself, and leaves the map and the widgets. Finished means that no issue, pull request or to-do of it is open. The roadmap issue itself may still be, and the plan then says so. Nothing is stored about this: when the team opens something that belongs to the plan, it's back, and once that is closed it's away again. Pull requests from outside the team don't bring it back.

GitHub doesn't count a new link as a change to an issue, so each minute Lines also compares the links of the ten issues last touched in each repo. A link on an older one shows up with the daily full read, or at once when an agent calls `lines_plan`.

## Development

```sh
mise install
bun install
bun run build
LINES_AUTH=off GITHUB_TOKEN=$(gh auth token) bun run dev     # prints the address it picked
bun run check && bun run typecheck && bun test
```

For live reload of the page, also run `LINES_DEV_API=<that address> bun run dev:web`.

## Deployment

`docs/setup.md` has every step: GitHub token, Cloudflare Access, service tokens, Naydra. A push to `main` publishes `ghcr.io/toto04/lines`, and `compose.yml` runs it.

### Naydra

The dispatcher needs `LINES_URL`, `LINES_AGENT_TOKEN`, `ACCESS_CLIENT_ID` and `ACCESS_CLIENT_SECRET`, plus a logged-in `gh` and `t3` on the same machine. Start it with `node src/dispatcher/index.ts` (Node 24 or newer) or `bun run dispatcher`. It has no dependencies. It works in the clones that T3 Code knows as projects: `~/code/polinetwork/<repo>` or `~/<repo>`.

With `LINES_MCP_PORT` set, the dispatcher also serves the MCP server at `http://127.0.0.1:<port>/mcp` and adds the credentials itself, so agents on the same machine need only that address. It accepts local agents only, never browsers.

An agent elsewhere can use `<LINES_URL>/mcp` with three headers: `Authorization: Bearer <LINES_AGENT_TOKEN>`, `CF-Access-Client-Id` and `CF-Access-Client-Secret`.

### Widgets

`GET /api/widget` returns the counts, the next things to do and each plan's progress. Use `LINES_WIDGET_TOKEN` as the bearer token, plus an Access service token.
