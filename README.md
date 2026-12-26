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

### The daily full read

Once a day Lines reads every issue, every open pull request and those closed in the last 60 days. Only this read removes records from the copy: what was deleted, moved or renamed, and repos that are gone or left out by the settings.

- **All or nothing.** If a page fails, or GitHub sends errors along with the data, or it suddenly lists no repos at all, nothing is saved or removed. The page shows the problem. Lines tries again after two minutes, then less and less often, up to once an hour, and the reads every minute go on in between.
- **One kind of error is fine:** GitHub refuses a single field of a record that is there. A token without access to the organization's teams isn't told which team was asked for a review. Lines shows the pull request without it.
- **Missing from a list isn't enough.** Lines asks GitHub about each missing record by its id before it removes it. What still exists is read again, under its new address if it has one.
- Older merged and closed pull requests aren't read again. They stay as long as their repo is in scope.
- Your notes, runs, to-dos and questions stay, even when what they are about is gone.

## Agents that stay with a pull request

An agent ends its turn when its work is posted. From then on Lines watches the pull request, which costs nothing, and writes to the same T3 Code thread when there is something to do (`src/server/follow.ts`).

|          | Wakes up for                                                   | Ends when                                  |
| -------- | -------------------------------------------------------------- | ------------------------------------------ |
| Reviewer | new commits, answers in its own threads                        | it approves, or the pull request is closed |
| Author   | comments by the team and CodeRabbit, failing checks, conflicts | it's merged or closed                      |

- Lines waits until two minutes pass without a change, so several comments make one round. At most three agents are awake at once this way, and one stops after ten rounds until you say "Keep watching".
- If the thread is busy, for example because you are talking to it, Lines tries again five minutes later.
- A wake waits for dispatcher version 2 or later. Lines waits to check whether that round has finished until a dispatcher can send the wake.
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
- **When an agent has made the changes a reviewer asked for**, Lines asks that reviewer to look again, once for each of their reviews. It waits for checks and CodeRabbit, up to 20 minutes, and asks nobody while checks fail. Agents push with your account, so the agent reports the full SHA it pushed. Dispatcher version 4 reads the PR head before delivering the round and checks the head and latest review again before sending a request. Missing evidence, changes to the PR while the request waits, or a request that failed or may have failed leave "Ask again" on your list when the PR is ready for another review.
- **A comment after the fix** doesn't bring "Make changes" back, only a new request for changes does. If that comment is in a thread that is still open, answering it comes before asking for another look.
- An issue takes one agent at a time. Before you send one, Lines says if somebody else is assigned or has a pull request open.
- An agent can ask or report before Naydra has registered its thread. Lines keeps the question or report when the thread arrives. Until then an answer, or the news for its next round, waits in the queue.
- An agent that is cancelled, or whose issue or pull request is closed, while Naydra starts it is told to stop.
- Cancelling a run keeps its question history and drops answers that Naydra hasn't picked up yet.
- A to-do can hold up an issue or a pull request. A pull request that could otherwise be merged shows what it waits on until all those to-dos are done.
- An open roadmap issue still holds up any issue that GitHub says is blocked by it. The roadmap stays out of the plan's issue count.
- **Threads in T3 Code are settled** when their pull request is merged or closed, or, without one, when their issue is closed. A thread that is busy is left alone until it's free, and a new message brings it back. This needs T3 Code 0.1.18 on Naydra. Until then the threads wait in line.
- What waited while Naydra was off and has become pointless isn't sent any more.
- CodeRabbit commands go out one at a time and wait for its rate limit to lift. If a pull request closes or merges while its command is waiting, Lines drops that command and says why.
- **What isn't over never drops out of sight**, however much has happened since: active runs, open to-dos, questions without an answer, and the runs and notes about anything still open. Only what is over is limited: the page gets the newest 100 runs, 500 to-dos, 200 questions and 300 notes. The rest stays in the database.

## When something breaks on the way

GitHub comments and review requests reach people, and a message starts an agent's turn. So none of them may be lost, sent twice or called a failure when it wasn't one. The dispatcher tells Lines right before it begins, and Lines keeps the time (`deliver()` in `src/dispatcher/dispatch.ts`). It needs no file of its own for that, so it can restart at any moment.

| What is known                       | What happens                                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------- |
| It was never begun                  | It stays in the queue and goes out with the next poll. A job that fails doesn't stop the ones behind it |
| It was refused                      | A command has failed, and its run says why                                                              |
| It's done, but Lines wasn't told    | Only Lines is told again                                                                                |
| Nobody knows, for example a timeout | The dispatcher looks first. If it isn't there after a minute, it goes out again, five times at most     |
| Nobody can find out                 | It isn't repeated. The run says "May have worked" and what to check                                     |

- For commands, the dispatcher looks at the pull request's review requests, events and comments. Lines also sees a review request in its own copy of GitHub. Version 5 records any recent matching CodeRabbit comments before posting, so an earlier command can't stand in for the new one.
- After a GitHub command times out with an unknown outcome, version 5 can still confirm it for up to six hours. Those checks never send another command.
- For messages, it looks in the T3 Code thread for the job's id, which Lines puts at the end of the text. T3 Code doesn't show a message that still waits behind another turn, so in a busy thread the dispatcher waits until the agent is done. An agent isn't taken for finished in the meantime.
- **A thread that Lines was never told about** is registered later. Version 5 records the start before calling T3 Code and looks for the thread before repeating a start whose reply went missing. If the agent has asked, reported or been cancelled, Lines sends a `find` job instead. The dispatcher checks the first message for the run id and starts with those that have the run's title. The user can have renamed it, so other recent threads get a look too. A message waiting for a missing thread is given up after repeated searches, and Lines says so. Times when T3 Code didn't answer don't count.
- Dispatchers before version 5 leave recorded starts and messages that need a thread for version 5. A launch from an older dispatcher that was cancelled before registration may have no record to recover. The Lines tools turn cancelled agents away.
- T3 Code doesn't list answers to its own questions. If a message may have answered one, for example during a busy turn or one that began while it was being sent, a missing history entry can't settle it. The same goes for a thread with 500 newer messages, or one that can't be read for six hours. Lines leaves a warning and holds back a repeat.
- If you delete a waiting message from T3 Code's queue in that same moment, it looks as if it never arrived, and is sent again.
- "Stop" may arrive twice. It only says the same again, and waiting to find out would let the agent go on.
- An automatic request for another look is compared with GitHub right before every attempt, also before a repeat. After an unknown outcome the dispatcher looks for the request first, because one that arrived has changed the pull request itself. A wake that is only found later passes the commit its round started from on only if there was no other attempt. Otherwise nobody is asked, and "Ask again" stays on your list.
- Dispatchers before version 5 don't say when they begin. They get such commands once, one at a time and before everything else. If one can't say what happened, Lines waits for GitHub to show it, and calls it unknown after 5 minutes (review requests) or 20 (CodeRabbit). They repeat a message until they have told Lines that they sent it, as before. If the box goes back to one of them, a message that version 5 already began waits for version 5, for six hours at most, and then leaves the warning. When version 5 takes over a message from one of them and can't find it, it isn't sent again either.
- Messages for one thread go out in order, one at a time. While Lines doesn't know if one arrived, the next one for that thread waits, and the agent isn't taken for finished.

`tests/delivery.test.ts` breaks each step once.

`tests/flows.test.ts` plays these journeys, and random ones, against a made-up GitHub and T3 Code.

## Plans

Any open issue with three or more sub-issues becomes a plan. No pull request here is needed for that. What a plan holds and in which order is read from GitHub's sub-issues and "blocked by" links, and lives nowhere else.

**How it looks** is up to the agents. `lines_plan` sets a name, two letters, a colour, the words that put work in it, and other roadmap issues that belong to it, and the page shows that at once. It also reads the plan from GitHub again and lists what its text says but no link does, with the commands that add the links. Whoever plans work for you should call it at the end, and for somebody else's plan it's enough to ask any agent. What it saves wins over `config/plans.ts`, which has the first plans and the repos' streams.

**What belongs to it**, in this order: the issue a pull request closes, the plan's own repo, the scope in a title (`feat(switches): …`, or `[Switches] …` for an issue by the team), a line such as "Part of backend#306" or "Follow-up to backend#307", the issues a pull request mentions, its repo. A mention alone doesn't count for work newer than the plan's last issue.

**When it's finished** it moves to "finished plans", below the others, by itself, and leaves the map and the widgets. Finished means that no issue, pull request or to-do of it is open. The roadmap issue itself may still be, and the plan then says so. Nothing is stored about this: when the team opens something that belongs to the plan, it's back, and once that is closed it's away again. Pull requests from outside the team don't bring it back.

GitHub doesn't count a new link as a change to an issue, so each minute Lines also compares the links of the ten issues last touched in each repo. A link on an older one shows up with the daily full read, or at once when an agent calls `lines_plan`.

## How an open page keeps up

The server announces every change on `/api/events`, and the page then reads `/api/world` again (`src/web/feed.ts`).

- **Only the answer to the newest request counts**, whatever its version number. A server that restarts can count from a lower one. Announced changes stay pending through failed requests and are read when the page can reach the server again.
- The displayed snapshot, its tag and the offline copy come from the same accepted response when browser storage is available.
- **A visit is a page in front of you.** What it reads in the background keeps it up to date, but doesn't move "Since you left".
- **The dispatcher's connection** comes with the event stream's beat every 20 seconds. A connection, return or version change also updates the world. The page uses the age of the last poll to show a disconnection once 90 seconds have passed.
- After a minute without a beat, the page opens a new stream.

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
