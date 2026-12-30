# Lines

A GitHub organization's pull requests, issues and plans as a metro network, and a direct line to your own agents.

Everybody in the organization can sign in with GitHub and sees what waits for them. Whoever connects a machine can also send their own agents to work from there. [The plan for a whole team](docs/multi-user.md) says what comes next.

A solid coloured sign is something to do. A ring is a plan, a stop is an issue, a capsule is a pull request, an amber diamond is a to-do outside GitHub.

## How it fits together

```
GitHub ──read──▶ Lines (a container) ◀── you, on the Mac and iPhone
                   ▲ poll for jobs        ▲ MCP: to-dos, notes, questions, reports
                   └── dispatcher ──▶ T3 Code ──▶ agents (all on your box)
```

- **Server** (`src/server`): Bun and SQLite. Reads GitHub every minute and never writes to it. Each server and its database are about one organization. It asks each repo for its latest changes and only reads those in full, about 400 of the 5,000 points an hour that GitHub allows. Webhooks make it look at once, at most every 10 seconds.
- **Whose is what**: the store (`src/server/store.ts`) has what everybody shares. Runs, questions, notes and the box belong to one person, and only that person's `Person` gets to them (`src/server/person.ts`).
- **Rules** (`src/shared/logic.ts`): what needs whom, what blocks what. The page, the widgets and the MCP server all use this one file.
- **Page** (`src/web`): React.
- **Dispatcher** (`src/dispatcher`): runs on the box, the machine with your agents, and only connects outward. It starts T3 Code threads, passes your answers on, posts CodeRabbit's `review` and `resume` commands, asks people for the reviews you pick, asks your default reviewer when a pull request of yours is ready, asks them to look again when an agent has made the changes they wanted, and assigns you the issues that you hand over. It does nothing else on GitHub by itself.

### The daily full read

Once a day Lines reads every issue, every open pull request and those closed in the last 60 days. Only this read removes records from the copy: what was deleted, moved or renamed, and repos that are gone or left out by the settings.

- **All or nothing.** If a page fails, or GitHub sends errors along with the data, or it suddenly lists no repos at all, nothing is saved or removed. The page shows the problem. Lines tries again after two minutes, then less and less often, up to once an hour, and the reads every minute go on in between.
- **One kind of error is fine:** GitHub refuses a single field of a record that is there. A token without access to the organization's teams isn't told which team was asked for a review. Lines shows the pull request without it.
- **Missing from a list isn't enough.** Lines asks GitHub about each missing record by its id before it removes it. What still exists is read again, under its new address if it has one.
- Older merged and closed pull requests aren't read again. They stay as long as their repo is in scope.
- Your notes, runs, to-dos and questions stay, even when what they are about is gone.

## How it gets into GitHub

Lines has a GitHub App of its own (`src/server/github-app.ts`). An owner of the organization creates it from Lines' page, where GitHub shows what it may do, and chooses its repos. It reads issues, pull requests, checks, commit statuses, members and metadata. It can't read code or write anything.

- **Its keys** are in the database, and so in every backup of it. They never leave the server. Whoever has them can read what the App can read, which for public repos is nothing new.
- **Only the chosen repos** are read, and private ones never, because not everybody in the organization may see them. When the choice changes on GitHub, Lines reads everything again and forgets what it may no longer read.
- **Webhooks** come to `/webhooks/github`, signed with a secret of the App. One only tells Lines to look, and which stored issues it is about. If GitHub can't reach the address that the App was created from, there are none, and Lines is up to a minute behind.
- **"Status"**, behind the dot at the top, is for admins, because it names private repos. It says when GitHub was last read, what happened to the last webhook, how many points are left, which repos are left out, and what to do about it. Everybody else sees when GitHub was last read, and if something is wrong.
- **`GITHUB_TOKEN`** still works. Lines uses it until its App is installed. Nobody can sign in without an App, though.

## Who gets in

**Members of the organization sign in with GitHub**, through Lines' own App (`src/server/door.ts`, `setup.ts`). Lines asks GitHub who they are and if they are a member, and throws away the token that it did that with.

- **An account** is a number on GitHub, so somebody with a new login is still the same person, and somebody who takes over an old login isn't.
- **A browser stays signed in for 30 days.** The database only has hashes of the cookies. "Sign out" is on your own page, behind your face at the top right, and also deletes the copy that the page keeps for when you're offline.
- **Whoever leaves the organization** loses Lines within an hour: their sessions, their tokens and their box. What their agents were on is free for others (`members.ts`). Lines can't reach their machine any more, so an agent that is working there goes on until they stop it. Only a clear answer by GitHub counts. If it doesn't answer, or a list isn't complete, nobody loses anything.
- **Admins** see on their own page who has an account. They can remove somebody, let them back in, make others admins, and free to-dos. They don't get to see what belongs to somebody else, and can't change their own account, so there is always one left. Whoever sets Lines up is the first.
- **A code from the server** opens the setup and "Status", and nothing else, for when nobody can sign in: `docker compose exec lines bun run code`. Whoever then signs in with that browser is an admin, because they run the server.
- **A token** is for what can't sign in, and you make it on your own page. One for a widget only reads `/api/widget`, one for an agent elsewhere only reaches the MCP server, and both only get to what is yours. Lines shows it once and keeps a hash (`tokens.ts`). The page says when each was last used and has a button to revoke it, though a tool call that has already begun still finishes. Signing out everywhere doesn't touch them.
- **The machine with somebody's agents**, their box, gets a token of its own for a code from Lines (`link-codes.ts`). A code works once, for ten minutes, and five wrong tries end it. Everybody has one box: a second one has to say that it replaces the first, whose token is over then. Your page says which machine it is and can disconnect it, which cancels what your agents are on. **Connect a machine** on "Agents" shows the command with a code.
- **The tokens in the settings** (`LINES_AGENT_TOKEN`, `LINES_WIDGET_TOKEN`) belong to the first person: `LINES_ME`, or whoever set Lines up. Once Lines has asked GitHub for that person's number, `LINES_ME` doesn't count any more. The tokens stop working while that person is out, and work again when an admin lets them back in: to end them for good, change them in the settings. Once that person has linked a machine, `LINES_AGENT_TOKEN` gets no work any more and only reaches the MCP server, until they disconnect it.

Cloudflare Access can be in front of all that. Lines then checks its signature on every request (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`), and people sign in twice. Lines doesn't need it: whoever isn't signed in only gets the page and the way in, and `tests/open.test.ts` checks that. [The guide](docs/setup.md#7-taking-cloudflare-access-away) says how to take it away.

## Agents that stay with a pull request

An agent ends its turn when its work is posted. From then on Lines watches the pull request, which costs nothing, and writes to the same T3 Code thread when there is something to do (`src/server/follow.ts`).

|          | Wakes up for                                                   | Ends when                                  |
| -------- | -------------------------------------------------------------- | ------------------------------------------ |
| Reviewer | new commits, answers in its own threads                        | you approve, or the pull request is closed |
| Author   | comments by the team and CodeRabbit, failing checks, conflicts | it's merged or closed                      |

- **The first review can start by itself.** Everybody chooses on their own page: off, when they are asked by name, or every pull request by the rest of the team (`src/server/reviews.ts`). It's the same review as with the button. It starts once the pull request is ready: open, no draft, no conflicts, no failed checks, and quiet for two minutes, or twenty while checks or CodeRabbit are still running. It never starts for one from a fork or by a bot. It never starts either if they have reviewed the newest commit. What was open without a draft, conflicts or failed checks when somebody chose this doesn't count, unless they are asked later.
- Each pull request gets one such start, and a cancelled one stays cancelled until somebody asks for the review again. One that the machine hasn't taken yet is taken back when it doesn't fit any more, and that isn't the one start. With this on, at most three of a person's agents work on reviews at once, and the others wait, oldest first. While the machine is off they all wait. In a repo that isn't on the machine none starts until it is, and your own page says which ones those are. If a review can't start for another reason, for example because GitHub doesn't answer, Lines tries again in that repo after five minutes, and then after longer and longer waits, up to six hours. A machine with a version of `lines-box` before 8 doesn't say what it has. There, if the first review in a repo can't start, Lines starts no other until an agent has started in it or another machine is linked.
- Lines waits until two minutes pass without a change, so several comments make one round. At most three agents are awake at once this way, and one stops after ten rounds until you say "Keep watching".
- **Two agents that don't agree stop.** When the author and the reviewer have each answered three times in a thread that is still open, no agent is woken for it any more. Both people get "Decide", with the last comment of each and a link. Everything else on the pull request goes on. It's over when somebody resolves the thread, and "Let them go on" gives your own agent up to three more answers. Lines only counts how often the speaker changes in the last ten comments, so your own answers count too. A thread that was resolved and opened again is where it was, because GitHub doesn't say when that happened. On your own pull request a reviewer writes with your account as well. Lines can't tell the two apart, so there the ten rounds are the limit.
- If the thread is busy, for example because you are talking to it, Lines tries again five minutes later.
- A wake waits for dispatcher version 2 or later. Lines waits to check whether that round has finished until a dispatcher can send the wake.
- Only people who can be assigned issues in the organization, and CodeRabbit, wake an agent. CodeRabbit's answers to anybody else don't count. Messages carry links, never the text of a comment. The page shows it only under "Decide".
- Agents never approve, only people do. A reviewer that finds nothing more says so in a normal review. Its owner then has "Approve" on "Now", and the author reads who has to approve. Lines sees that on GitHub, so it's the same after a review by hand: somebody on the team has read the newest commit, left nothing open, and hasn't decided. After new commits the reviewer looks first. If changes were asked for before, that blocks the merge until the same person approves.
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
| Anyone can take   | to-dos that nobody has, first those that hold up your own work. **I'll do it** makes one yours               |
| Open for review   | pull requests by others that ask nobody by name, or only a team, until you have read their newest commit     |
| Ready to hand off | issues of a plan that nobody has and nothing blocks. "Ready to start" as long as you have no machine         |
| After a merge     | your to-dos that can't be done before something is merged. They come up by themselves                        |
| You're waiting on | other people                                                                                                 |
| By the others     | every other open pull request, folded away. Somebody else has the ball there                                 |

- **Handing over an issue** assigns it to you on GitHub once the agent has really started. Whoever was assigned before stays. If you cancel, or the agent fails, it stays yours, and "Things need you" asks if it still is: send another agent, unassign yourself on GitHub, or say "I'm on it". That moves it to "Assigned to you", and Lines asks again after a week without a pull request.
- **A default reviewer** is asked by itself, if you choose one on your own page. Once a pull request of yours is ready, in the same sense as for automatic reviews, and none of your agents still has something to do on it, your machine asks that person with your account. It's an ordinary request, so they don't need Lines. It asks once. If somebody was asked before, also if the request was taken back, or somebody has reviewed it, Lines leaves it alone. What was open before you chose somebody doesn't count, and choosing another person later doesn't change that. If it can't ask, because they left the team or can't review in the repo, "Ask for review" says so. This needs version 9 of `lines-box`.
- **When an agent has made the changes a reviewer asked for**, Lines asks that reviewer to look again, once for each of their reviews. It waits for checks and CodeRabbit, up to 20 minutes, and asks nobody while checks fail. Agents push with your account, so the agent reports the full SHA it pushed. Dispatcher version 4 reads the PR head before delivering the round and checks the head and latest review again before sending a request. Missing evidence, changes to the PR while the request waits, or a request that failed or may have failed leave "Ask again" on your list when the PR is ready for another review.
- **A comment after the fix** doesn't bring "Make changes" back, only a new request for changes does. If that comment is in a thread that is still open, answering it comes before asking for another look.
- **A merge is there for its author and for everybody on the team who approved the newest commit.** The button opens GitHub, and the merge happens there. What has to come first counts for all of them. While the author's agent isn't done, the others read "Don't merge yet" and that anna's agent is on it. After an approval of an older commit only the author has it. When you're the last one who is asked for a review and nothing else holds it up, the row says that you can merge it there too, so both take one visit.
- **An issue takes one agent at a time, whoever sent it.** While somebody else's is on it, the page says "anna's agent is on this" and since when, and doesn't offer another one. That, and whether a merge has to wait for it, is all anybody gets to know about other people's agents. Before you send one, Lines says if somebody else is assigned or has a pull request open.
- Two people can each have an agent review the same pull request. The same reviewer is only asked once at a time, though, and CodeRabbit gets one command at a time, whoever pressed. One that may have gone out counts for as long as Lines looks for it.
- Without a machine you can't send agents, so no button offers it. "Agents" says why. One that is only off gets its work when it's back.
- An agent can ask or report before the box has registered its thread. Lines keeps the question or report when the thread arrives. Until then an answer, or the news for its next round, waits in the queue.
- An issue is free as soon as its agent is cancelled, or has reported without a pull request. Its owner can cancel it from the page, also when their box is off.
- An agent that is cancelled, or whose issue or pull request is closed, while the box starts it is told to stop.
- Cancelling a run keeps its question history and drops answers that the box hasn't picked up yet.
- **An issue assigned to somebody else is theirs.** Lines takes it that they have started: it says who is on it, shows their face on the plan's map and doesn't offer it as something to start. "Take it over" asks first, and tells the agent whose it was. When you are assigned too, it's yours.
- An open roadmap issue still holds up any issue that GitHub says is blocked by it. The roadmap stays out of the plan's issue count.
- **Threads in T3 Code are settled** when their pull request is merged or closed, or, without one, when their issue is closed. A thread that is busy is left alone until it's free, and a new message brings it back. This needs T3 Code 0.1.18 on the box. Until then the threads wait in line.
- What waited while the box was off and has become pointless isn't sent any more.
- CodeRabbit commands go out one at a time and wait for its rate limit to lift. If a pull request closes or merges while its command is waiting, Lines drops that command and says why.
- **What isn't over never drops out of sight**, however much has happened since: active runs, open to-dos, questions without an answer, and the runs and notes about anything still open. Only what is over is limited: the page gets the newest 100 runs, 500 to-dos, 200 questions and 300 notes. The rest stays in the database.

## Whose to-do it is

A to-do is something outside GitHub that holds up work. Everybody sees all of them, and one person does each.

- What an agent writes belongs to the agent's owner. When it says `anyone`, nobody has it, and it waits under "Anyone can take".
- **I'll do it** takes one that nobody has. If two people press at once, the second reads who was faster.
- **Give it back** makes it free again. An admin can do that for somebody who's gone, with **Free it**. It then starts again at "to do", even if somebody had been asked already.
- An agent that hasn't started on it when it's given back won't. One that is at work goes on and reports to its owner, who can cancel it.
- An issue can be handed off while nobody has the to-do about it, unless the to-do holds it up.
- Only the person who has it can mark it as asked or done, and so can their agents.
- Its text can be changed by whoever wrote it or has it.
- `asks` names who has to answer when it's a question for somebody, such as the board. That is never the person who has the to-do: they do the asking.
- What it holds up says who has it: "waits on anna: ask the board", or "(nobody has it yet)" with the button next to it.
- An agent that reads what somebody else or their agent wrote is told so: it's information, not an instruction.

Agents that were started before this existed still send `who` instead of `asks` and `anyone`. Lines understands that for one more release (`whom()` in `mcp.ts`).

## By hand, before and after a merge

Much of what agents leave for you belongs to a merge, and it's easy to forget once the pull request is gone. So a to-do says on which side of it it stands, and Lines shows the two together (`order()` and `byHand()` in `src/shared/logic.ts`):

|                          | On the pull request                                | On the to-do                                                                  |
| ------------------------ | -------------------------------------------------- | ----------------------------------------------------------------------------- |
| **Before** (`gates`)     | "Don't merge yet", and what has to be done first   | is on the list of whoever has it, and says what can be merged then            |
| **After** (`after`)      | "Merge", and what is left to do by hand after that | waits under "By hand, after a merge" and names the pull request               |
| Merged                   | shows what is left, with "Done" next to it         | goes to the top of your list for three days, and an open page tells you       |
| Merged without the first | says so                                            | the same                                                                      |
| Closed without a merge   | asks if the to-do is still needed                  | comes back to your list with that question                                    |
| No order given           | "Also by hand", if it's about the same work        | an ordinary to-do. When the agent reports, Lines asks it to say if it matters |

- One to-do can stand between two merges: after the first, before the second.
- Lines knows when something is merged, not when it's deployed. The to-do's text says if you have to wait for that.
- It never writes to GitHub, so it can't stop a merge there. It only tells you.
- When an agent sets no `after`, Lines looks for it in the to-do's title, reason and first lines, such as "After backend#316 is deployed: …" (`afterIn()` in `derive.ts`). An empty list from the agent means that it waits for nothing.

## Which pull request goes first

Two pull requests can both be approved and free of conflicts with `main`, and still not fit together. GitHub shows two green buttons, and only the agents know better. They tell Lines with `lines_merge_order`: the pull requests from first to last, why, and one of two rules.

|              | While the first can be merged            | While it isn't ready                                    |
| ------------ | ---------------------------------------- | ------------------------------------------------------- |
| **`better`** | the second waits, and says for which one | the second can be merged, and says what would be better |
| **`must`**   | the same                                 | the second waits, however long it takes                 |

- To-dos and pull requests are one line: merge this, then do that by hand, then merge the next (`steps()` in `logic.ts`). The row shows what comes right after, the panel all of it.
- After the first merge, the agent that watches the second is woken to merge `main` and check that both still fit, even if GitHub sees no conflict: two migrations with the same number are none. Until it's done, the second isn't on your list. Without an agent it is, with a word of caution.
- "Ignore" in the panel switches an order off for everybody and says who did it. No agent can switch it on again. "Follow it" does, for anybody.
- The check after the first merge counts as done when that agent has reported. A newer commit alone doesn't say that anybody looked.
- An order that would go in a circle, with to-dos in between or not, is refused, and the agent hears what Lines knows already. It can take an order back with the rule `none`. A `must` goes no other way: `better` doesn't soften it, whoever says it. GitHub can still close a circle, when a pull request is opened again. Then nothing in it waits, and the pull requests say "Decide the order".
- When a report only writes about an order, Lines answers with a request to set it.
- It's about pull requests only. For issues there is "blocked by" on GitHub.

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
- **When another machine is linked** while the one before was starting an agent, that run ends as "May have worked", and nothing is started again. The new one only looks for the thread. If it's the same machine and the agent is there, the run goes on. If you have started another agent on the same thing by then, or disconnected the machine, the one that turns up is told to stop.
- Dispatchers before version 5 leave recorded starts and messages that need a thread for version 5. A launch from an older dispatcher that was cancelled before registration may have no record to recover. The Lines tools turn cancelled agents away.
- T3 Code doesn't list answers to its own questions. If a message may have answered one, for example during a busy turn or one that began while it was being sent, a missing history entry can't settle it. The same goes for a thread with 500 newer messages, or one that can't be read for six hours. Lines leaves a warning and holds back a repeat.
- If you delete a waiting message from T3 Code's queue in that same moment, it looks as if it never arrived, and is sent again.
- "Stop" may arrive twice. It only says the same again, and waiting to find out would let the agent go on.
- A request to the default reviewer is compared with GitHub in the same way, and the machine also makes sure that nobody else was asked and nobody has reviewed. If something has changed, nobody is asked, and Lines looks again at its next copy of GitHub.
- An automatic request for another look is compared with GitHub right before every attempt, also before a repeat. After an unknown outcome the dispatcher looks for the request first, because one that arrived has changed the pull request itself. A wake that is only found later passes the commit its round started from on only if there was no other attempt. Otherwise nobody is asked, and "Ask again" stays on your list.
- Dispatchers before version 5 don't say when they begin. They get such commands once, one at a time and before everything else. If one can't say what happened, Lines waits for GitHub to show it, and calls it unknown after 5 minutes (review requests) or 20 (CodeRabbit). They repeat a message until they have told Lines that they sent it, as before. If the box goes back to one of them, a message that version 5 already began waits for version 5, for six hours at most, and then leaves the warning. When version 5 takes over a message from one of them and can't find it, it isn't sent again either.
- Messages for one thread go out in order, one at a time. While Lines doesn't know if one arrived, the next one for that thread waits, and the agent isn't taken for finished.

`tests/delivery.test.ts` breaks each step once.

`tests/flows.test.ts` plays these journeys, and random ones, against a made-up GitHub and T3 Code.

## Plans

Any open issue with three or more sub-issues becomes a plan. No pull request here is needed for that. What a plan holds and in which order is read from GitHub's sub-issues and "blocked by" links, and lives nowhere else.

**How it looks** is up to the agents. `lines_plan` sets a name, two letters, a colour, the words that put work in it, and other roadmap issues that belong to it, and the page shows that at once. It also reads the plan from GitHub again and lists what its text says but no link does, with the commands that add the links. Whoever plans work for you should call it at the end, and for somebody else's plan it's enough to ask any agent. What it saves wins over everything else.

**Work without a plan** is grouped by repo, so an organization needs no setup. A database can also hold a layout: names for groups of repos, and plans that started before `lines_plan` (`src/server/layout.ts`).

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
LINES_ORG=<organization> LINES_ME=<your login> LINES_AUTH=off GITHUB_TOKEN=$(gh auth token) bun run dev     # prints the address it picked
bun run check && bun run typecheck && bun test
```

The database is `data/lines.sqlite` and remembers the first two, so later starts can leave them out. For another organization, also set `LINES_DB` to another file.

Leave out `LINES_ORG`, `LINES_ME` and the token to see the setup page. On `localhost` it creates an App without webhooks. `tests/github.ts` is a made-up GitHub that plays along without a real App.

For live reload of the page, also run `LINES_DEV_API=<that address> bun run dev:web`.

## Deployment

You need Docker, an address with TLS in front of it, and an owner of the organization.

1. Copy `compose.yml` and run `docker compose up -d`.
2. Open the address and type the code from `docker compose logs lines`.
3. Type the organization's name and press "Create the GitHub App". Confirm it on GitHub, choose the repos, install.

Lines then reads GitHub for about a minute, and you're on "Now", as the first admin. Send your team the address. A push to `main` publishes the image, `ghcr.io/toto04/lines`.

`docs/setup.md` has the steps for the one at lines.tommasomorganti.com, which is behind Cloudflare Access: service tokens, the box, the webhook.

**When a new version changes the database**, it first saves a copy next to it, such as `lines.sqlite.v0`. To go back, stop Lines, put the copy back in place of `lines.sqlite` (without the `-wal` and `-shm` files) and start the older version. What happened after the update is lost then. An older version that knows about this refuses a database it is too old for. The copies are never deleted: do that by hand once all is well.

### The box

On the machine where T3 Code runs and `gh` is signed in with your account, run the command that "Agents" shows under **Connect a machine**. It needs Node 22 or newer, on macOS or Linux:

```sh
npx --allow-remote=root https://lines.example.org/box-8.tgz link K7QF-29XM
```

It downloads `lines-box` from your Lines (nothing is on npm, and npm 12 only allows that with `--allow-remote=root`) and gets this machine a token of its own. Then it:

- checks T3 Code, `gh` and your repos, and says what to run if something is missing. The same command goes on from there, without a new code.
- tells Claude Code and Codex, whichever you use, about the MCP server of Lines at `http://127.0.0.1:4870/mcp`. That's how agents report to Lines and ask you there. An MCP server of yours that is called `lines` already stays, and it says so.
- works in the background, also after a reboot: a user service of systemd on Linux, a LaunchAgent on macOS. Without systemd, as in many containers, it works as long as the command runs.

| Command            | What it does                                                    |
| ------------------ | --------------------------------------------------------------- |
| `lines-box status` | repeats the checks and says whether it works                    |
| `lines-box stop`   | stops it, also for the next reboot                              |
| `lines-box start`  | checks, then starts it again                                    |
| `lines-box run`    | works in this terminal instead, for example to see what it says |

They are in `~/.local/bin`. It never updates itself. "Agents" says when there is a newer one, with the command for it.

**The background gets the `PATH` of the terminal you started it from**, and a few settings such as `CODEX_HOME` and the ones for a proxy, but no tokens. So `gh` has to be signed in with `gh auth login`: a `GH_TOKEN` in your terminal doesn't count. If that `PATH` has no `t3`, as with the app of T3 Code, `lines-box` takes the one that the app keeps in `~/.t3/bin`. An SSH key with a passphrase only works there with an agent that is always running: on macOS the system's own, not one that only your terminal knows. Without one, let `git` use `gh`: `gh auth setup-git`, and clones with an `https` address. After you moved one of those programs, run `lines-box start` again. For another port, start it once with `LINES_MCP_PORT=<port>`, and it keeps that. Agents that knew the old one don't know the new one until you run what it says then.

To remove all of it, disconnect the machine on your page, then:

```sh
lines-box stop
rm -r ~/.lines-box ~/.local/bin/lines-box
claude mcp remove lines
codex mcp remove lines
```

**Connect a machine only to a Lines you trust.** Whoever controls the server can write to every agent on it, and those can push code with your account.

This can't get past Cloudflare Access. There, and for the machine with `LINES_AGENT_TOKEN`, the dispatcher starts from a clone of this repo instead. It needs `LINES_URL`, `LINES_AGENT_TOKEN` (the one in the settings, or the box's own), `ACCESS_CLIENT_ID` and `ACCESS_CLIENT_SECRET`, plus a logged-in `gh` and `t3` on the same machine. Start it with `node src/dispatcher/index.ts` (Node 24 or newer) or `bun run dispatcher`. It has no dependencies.

Either way, Lines tells it which organization this is about. It works in the clones that T3 Code knows as projects, in `~/code`, `~/projects`, `~/src`, `~/dev` or `~/repos`, one folder below those, or in `~`. A clone counts if its `origin` is the organization's repo on GitHub, whatever its folder is called. A fork doesn't.

It tells Lines which of those repos it has, every minute, and only you see that. So the page says before you send an agent when its repo isn't there yet. After you cloned it and added it to T3 Code, there is nothing to link again: Lines sees it within a few minutes.

**The machine has the last word.** It starts agents only in those clones, does no job that it doesn't know, and works for no other organization than the one it was linked for. While `gh` is signed in as somebody else than you, it starts no agent and asks for no review, and Lines tells you.

The page calls the box by its hostname, until you give it a name: **Rename** on your own page. `--name` after the code does the same from the start, and so does `LINES_BOX` for one that runs from a clone. The name on your page comes before both.

`lines-box` always serves the MCP server for the agents on its machine, and one from a clone does with `LINES_MCP_PORT` set: at `http://127.0.0.1:<port>/mcp`. It adds the credentials itself, so they need only that address. It accepts local agents only, never browsers.

An agent elsewhere can use `<LINES_URL>/mcp` with the header `Authorization: Bearer <token>`. Its owner makes that token on their own page. It opens nothing that is meant for the box. Behind Cloudflare Access it also needs `CF-Access-Client-Id` and `CF-Access-Client-Secret`.

### Widgets

`GET /api/widget` returns the counts, the next things to do and each plan's progress. They are yours if the bearer token is one that you made for a widget on your own page, and the first person's with `LINES_WIDGET_TOKEN`. Behind Cloudflare Access it also needs a service token.

## Licence

There is none yet, so all rights are reserved for now.
