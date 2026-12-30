# Lines for a whole team

The plan for taking Lines from one person's dashboard to something any GitHub organization can use. PoliNetwork is the first one, on Nayru until it has proven itself.

Status: [phase 1](#1-no-names-in-the-code) and [phase 2](#2-the-github-app) run. [Phase 3](#3-people) is built, and the second person is still to come. Of [phase 4](#4-boxes), the security review is done, and a machine can be linked, looks after itself and says which repos it has. Naydra still has to move over. [How it should feel](#how-it-should-feel) is agreed, and everything else follows from it.

## What Lines is, and isn't

Lines shows how a project is moving, tells each person what needs them, and hands work to their agent.

It is **not** a place to run or follow agents. That is T3 Code's job. Your teammates see that your agent is on something, and nothing more. It can start and stop agents for their owner, and by itself only what that person has switched on. [How agents work together](#how-agents-work-together) has the rules for that.

Three rules decide every question below:

1. **The person comes first.** Each part starts from what somebody sees and does. The code follows.
2. **Every setting has to earn its place.** If Lines can find something out or pick a good default, it doesn't ask.
3. **Lines explains itself where you are.** A page or a message says what is wrong and what to do about it. The guide is for before you start, not for when you're stuck.

## Decisions

| Question                         | Answer                                                                                                                                          |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Who runs it?                     | Each organization, on its own server. One instance is one GitHub organization                                                                   |
| What do I see of others' agents? | "Marco's agent is on this", since when, and on Marco's own pull request if a merge has to wait for it. No brief, question, report, note or link |
| Whose are the to-dos?            | Everybody sees them. One person does each, and anybody can take one that nobody has                                                             |
| Private repos?                   | Left out for now. [Kept possible](#keeping-the-door-open)                                                                                       |
| Does the server write to GitHub? | No, as today. Each person's box does, with their own account                                                                                    |
| Whose account do agents use?     | Their owner's own. [No bot and no machine account](#how-agents-work-together)                                                                   |
| Who approves and merges?         | A person, on GitHub. An agent does neither                                                                                                      |
| Where does it run?               | On Nayru, at `lines.tommasomorganti.com`. Maybe on PoliNetwork's cluster later, at [another address](#moving-to-another-address)                |
| Where does the code live?        | `toto04/lines`, for now                                                                                                                         |
| License?                         | None for now, so all rights are reserved                                                                                                        |

## How it should feel

### Running it for your team

You need Docker, an address people can open, and to be an owner of the GitHub organization.

1. Copy `compose.yml` and run `docker compose up -d`. There is no `.env` file to fill in.
2. Open the address. Lines asks for the setup code that it wrote to its log, so nobody else can claim it first.
3. Type your organization's name and press **Create the GitHub App**. GitHub shows what the App may read. Confirm, choose the repos, install.
4. Sign in with GitHub. You're the first admin, and Lines is already reading.
5. Send your team the address.

Lines makes the App, its keys and its webhook by itself, through [GitHub's manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest). Nobody copies a token.

### Joining

1. Open the link and press **Sign in with GitHub**.
2. You're on "Now", with your reviews, fixes and merges.

That's all. There is no tour and no profile to fill in. Somebody who never connects a machine still gets the full overview.

If the organization uses its own sign-in, as PoliNetwork will, there is one more step the first time: Lines asks which GitHub account is yours, and GitHub confirms it.

### Connecting a machine

You need T3 Code running on that machine, and `gh` signed in with your account.

1. On "Agents", press **Connect a machine**. Lines shows one command with a code that works once, for ten minutes:

   ```sh
   npx --allow-remote=root https://lines.example.org/box-8.tgz link K7QF-29XM
   ```

2. Run it on the machine. It checks what it needs, starts in the background and starts again after a reboot:

   ```
   ✓ T3 Code is running
   ✓ gh is signed in as marco, the same account as in Lines
   ✓ 4 repos are ready: admin, backend, telegram, web
   ✓ Claude Code and Codex can use Lines
   Done. Lines calls this machine "marco-mbp".
   ```

3. The page says "marco-mbp is connected" without a reload.

When a check fails, the line says what to run, and running the same command again picks up from there. `lines-box status` repeats the checks at any time.

If a repo isn't on your machine, the dialog says so **before** you send an agent, not after.

### Working next to each other

- An issue that somebody's agent works on says "Marco's agent is on this". You can't send a second one.
- An issue assigned to somebody else is theirs, as today. "Take it over" still asks first.
- Which pull request goes first is the same for everybody. "Ignore" in the panel counts for everybody too, and says who pressed it.
- Two people can each have an agent review the same pull request.
- "People" shows what everybody has to do, as today, now with their to-dos.

### How agents work together

One person's agent writes a pull request, and somebody else's reviews it. Between them there is only GitHub.

- **Everybody keeps their own GitHub account**, and their agents use it. There is no bot and no machine account: it stays right who did something, `me` in the rules stays a login, and nobody has to look after one more account.
- **An agent never approves and never merges.** A person does both, on GitHub. When an agent finds nothing more, Lines tells its owner that it's their turn.
- **Lines works with anybody's way of working.** It reacts to what GitHub has anyway, such as a review request or a commit, never to labels or names of its own. How to review or test something belongs in each repo's `AGENTS.md`. Somebody without Lines can do every step by hand, and the others' Lines goes on from there.
- **Nothing starts by itself until you switch it on**, and only your own agents do. Others can't start or stop them.
- **The server still doesn't write to GitHub.** Each person's box does, with their own account.

### To-dos

A to-do is something outside GitHub that holds up work: ask the board, test with a real account, change a DNS record.

| The to-do     | Where it shows                                            | What you can do                            |
| ------------- | --------------------------------------------------------- | ------------------------------------------ |
| Nobody has it | "Anyone can take", first those that hold up your own work | **I'll do it**                             |
| You have it   | "Things need you"                                         | Mark as asked or done, or **give it back** |
| Anna has it   | On what it holds up: "waits on Anna: ask the board"       | Read it                                    |

- What a to-do holds up always says so, whoever has it. If nobody does, **I'll do it** is right there.
- Nobody can take one that somebody else has. Its owner gives it back, or an admin frees it if they're gone.
- If two people press at once, the second reads "Anna has just taken this".
- One that an agent writes belongs to the agent's owner, unless the agent says that anyone can do it.
- One that waits for a merge stays out of "Anyone can take" until that merge.
- All of them are shared, with no private kind. For yourself there are the private notes that Lines already has.

## Every setting there is

This table is a budget. A new row needs a good reason.

| Setting                     | Who sets it | Where                           | Without it                                      |
| --------------------------- | ----------- | ------------------------------- | ----------------------------------------------- |
| Organization                | admin       | setup page                      | the only one that is required                   |
| Which repos                 | admin       | GitHub, when installing the App | all public ones                                 |
| Sign-in through OIDC        | admin       | settings page                   | members of the organization sign in with GitHub |
| Repo groups and their names | admin       | settings page                   | each repo is its own group, named after itself  |
| Address                     | admin       | `LINES_URL`                     | the one that the setup page was opened at       |
| Port                        | admin       | `compose.yml`                   | 3000                                            |
| Automatic reviews           | everybody   | your own page                   | off: an agent reviews when you press the button |
| Default reviewer            | everybody   | your own page                   | nobody: Lines says that you should ask somebody |
| The machine's name          | everybody   | your own page                   | its hostname                                    |
| Folders to look for repos   | everybody   | `lines-box`                     | the projects that T3 Code knows                 |

What is there today and goes away: `GITHUB_TOKEN`, `LINES_ME`, `LINES_ORG`, `LINES_AUTH=access`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `LINES_EMAILS`, `LINES_AGENT_TOKEN`, `LINES_WIDGET_TOKEN`, `LINES_WEBHOOK_SECRET`, `LINES_SKIP_REPOS`, and both Access service tokens.

CodeRabbit needs no setting. Its buttons appear once it has written on a pull request.

## How it works

```
GitHub ──App: reads, webhooks──▶ Lines ◀── everybody, each with their own view
                                  ▲ ▲
              Marco's box ────────┘ └──────── Anna's box
              T3 Code, gh as Marco             T3 Code, gh as Anna
```

### People

- **An account is a GitHub account**, recognized by its number, because logins can change. What somebody has belongs to the account's own id: the first one is older than sign-in, and Lines doesn't know its number yet. `me` in the rules stays the login.
- **With GitHub sign-in**, members of the organization get in. Lines checks that at sign-in, and asks the App for the list of members every hour. If GitHub doesn't answer in full, nobody loses anything.
- **With OIDC**, the provider decides who gets in, and GitHub only proves which account is theirs. An admin can require a claim to have a value. For PoliNetwork that is `lines:use` in `polinetwork_permissions`.
- **GitHub tokens of people are never kept.** Lines asks GitHub who it is and throws the token away.
- With GitHub, a session lasts 30 days, because Lines sees by itself who has left. With OIDC it can't, so there a session lasts 12 hours and is renewed by a round trip to the provider, usually without a click. This also picks up changed permissions.
- Somebody who loses access loses their sessions, box and tokens at the next check. What their agents were on is free again, and an admin frees their to-dos. With OIDC, where Lines can't ask in between, a box pauses when its owner hasn't signed in for 30 days.
- Admins can remove people, free to-dos, make others admins and change the settings. There are no other roles. Nobody can do that to themselves, so there is always an admin left.
- An OIDC change is tried with a real sign-in before it's saved. A command inside the container makes a new setup code, in case nobody can get in.

### What is shared and what isn't

| Everybody                                              | Only you                                        |
| ------------------------------------------------------ | ----------------------------------------------- |
| issues, pull requests, plans and how they look         | runs: brief, state, summary, errors, thread     |
| to-dos                                                 | questions and answers                           |
| merge orders, why, and who ignores one                 | which run said so                               |
| that an agent works on something, whose and since when | agents' notes, your own notes, "Since you left" |

The server leaves the right column out before it answers. Hiding it on the page isn't enough. The same goes for the MCP server and the widgets.

Agents' notes become private because text from one person's agent would otherwise reach another's, which can push code. Facts that the team needs belong on GitHub. To-dos and the reasons for merge orders do cross over, so an agent reads them marked as written by somebody else.

### The data

One SQLite file, as today.

| What                         | Change                                                                                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`                      | new: an id of its own, login, admin, away times. GitHub number, and why they can't use Lines any more. OIDC subject, last confirmed: in phase 6 |
| `sessions`, `tokens`         | new: hashes only. A token (3.5) belongs to a person and is for a widget or an agent elsewhere                                                   |
| `box_tokens`                 | new (4.2): the one token of each person's box, only as a hash, and when it was linked                                                           |
| `boxes`                      | new: owner, name, version, last seen, repos. Takes over `dispatcherAt` and `dispatcherV`                                                        |
| `box_names`                  | new: what somebody calls their machine, if that isn't what it calls itself                                                                      |
| `runs`, `questions`, `notes` | get `owner`, and so does the queue for the box (`outbox`)                                                                                       |
| `mine`                       | key becomes person and item                                                                                                                     |
| `tasks`                      | `who` becomes `assignee` (a login or nobody) and `asks` ("Direttivo", or nobody). `by`: who wrote it                                            |
| `orders`                     | `runs` stays on the server. `ignored` says who                                                                                                  |
| `plans`                      | stays as it is. Layout and names of plans from before phase 1 are in `kv`                                                                       |
| `kv`                         | settings, and the App's keys                                                                                                                    |

- `who` means two things today: who does it, and who has to answer. They have to be apart before anybody can take a to-do.
- Everything that exists goes to `LINES_ME` when the file is upgraded.
- The file gets a version number. Lines saves a copy before it upgrades.
- The App's private key is in that file. The guide says so where it explains backups.

### The rules

`src/shared/logic.ts` keeps deciding everything, still for one `me` at a time.

- `World` gets the organization's name, `busy` (whose agent is on what, since when, and if a merge has to wait for it) and the box's name.
- `order()`, `turn()` and `steps()` stay as they are: the line of merges and to-dos is the same for everybody. Only who has each step differs.
- To-dos move out of the part of `duties()` that only runs for `me`, so "People" shows them too.
- One agent works on an issue at a time, whoever sent it. One request for the same reviewer, and one CodeRabbit command, per pull request. Reviews by agents are counted per person.
- The limits in `follow.ts` and the CodeRabbit queue count per person. So do messages and what is known about a dispatcher's version.

### Reading GitHub

- The App only reads: issues, pull requests, checks, commit statuses, members and metadata. No code, and nothing to write.
- It has [its own limit](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api), at least 5,000 points an hour, more for larger organizations. Agents no longer use it up.
- [Webhooks](https://docs.github.com/en/webhooks/webhook-events-and-payloads) bring changes at once, now also new links between issues. As today, one only tells Lines to look.
- The read every minute stays. GitHub sends nothing when a pull request gets conflicts and [doesn't repeat a webhook that failed](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries). So a server that GitHub can't reach works too, a minute behind.

### Boxes

`lines-box` is today's dispatcher. It still only connects outward.

- **It comes from the Lines server, not from npm.** So nothing is published, and it always fits the server. The version is in the file's name because `npx` keeps what it has downloaded before. After linking it runs from its own folder, so `lines-box` works as a command.
- It never updates itself. "Agents" says when there is a newer one, with the command to get it.
- **One token, for one person.** It gets its owner's jobs and can touch only their runs. The MCP server behind it has the same limits.
- **One box per person** at first. Linking a second one asks if it should replace the first.
- It finds repos by their git remote, not by the folder's name, and tells Lines which ones it has.
- **The box has the last word.** It refuses repos outside the organization or that it doesn't know, job types it doesn't know, and a `gh` account that isn't its owner's.
- T3 Code is the only runner. `Threads` in `src/dispatcher/t3.ts` is where another one would go.

**What the guide has to say plainly:** whoever controls the Lines server can write to every connected agent, and those can push code with their owner's account. Connect a machine only to a server you trust.

### Moving to another address

The address may change once, so it's kept in one place and everything else follows from it.

1. Add the new address to the GitHub App and to the OIDC provider. Both can have two at a time.
2. Enter it in the settings. Lines tells every box, which keeps the old one until the new one answers.
3. Stop Lines, copy `/data`, start it at the new place. The two must never run at the same time.
4. Change the webhook's address on GitHub. The old address sends people on for a while.

People sign in again, and add Lines to their iPhone's home screen again. Nobody links a machine again.

PoliNetwork's cluster fits one SQLite file: it has one node, with local disks that are kept. Before moving, check that its backups include Lines' volume.

## The way there

Each phase is released on its own, and `lines.tommasomorganti.com` keeps working all the way through.

### 1. No names in the code

Nothing changes for you.

- [x] Version numbers and a safety copy for the database.
- [x] The organization comes from one instance object that is passed around, not from `env`. The GitHub links, the mentions and the briefs use it.
- [x] `config/plans.ts` moves into the database (`layout` in `kv`). Repos without a group get their own.
- [x] "Naydra" becomes the box's name, and "PoliNetwork" the organization's.
- [x] CodeRabbit's buttons hide where it isn't used.
- [x] The README says that all rights are reserved for now, and `package.json` says `UNLICENSED`.

**Done when** Lines runs against another organization with one setting changed, and nothing on the page mentions PoliNetwork or Naydra.

### 2. The GitHub App

Still one user, still behind Cloudflare Access.

- [x] Setup code, setup page and manifest flow. The page's security header has to allow a form to github.com.
- [x] Reading with the App's token, and webhooks with their own secret.
- [x] A status page: last read, last webhook, points left, repos left out and why.
- [x] Where nothing is in front of Lines, the setup code also signs the browser in. Accounts take its place in phase 3.
- [x] A try with a real App.
- [x] PoliNetwork moves over, and the personal token is deleted.

**Done when** an empty container becomes a working dashboard in under five minutes, without a file edited.

### 3. People

Still behind Cloudflare Access. The data comes first and the sign-in last, so nobody else gets in before a test shows that they only see what is theirs. Each step is a pull request of its own, and Lines keeps running after each.

**3.1 Whose is what.** Nothing changes for you.

- [x] `users`, with you as the first one and admin. Runs, questions, notes, private notes, away times and the box get an owner.
- [x] Everything personal is only reachable through one object for one person, `store.as(user)`. The page's API, the MCP server, `follow.ts`, the CodeRabbit queue and the dispatcher's poll get that object instead of the store. Somebody else's run answers like one that never existed.
- [x] The tag that says if a page is up to date names the person too. Otherwise a browser could keep the world of whoever was signed in before.
- [x] The test for "Done when" below (`tests/whose.test.ts`). It puts a mark into every private field of one person and asks for everything as the other. A new route or tool that it doesn't know makes it fail.

**3.2 Shared to-dos.**

- [x] The split of `who`. All to-dos that exist become yours. `kind` goes, because `asks` says the same.
- [x] Take, give back, and free for admins. Only the person who has a to-do can mark it as asked or done, and so can their agents. One that is given back starts again at "to do".
- [x] "Anyone can take" on "Now", who has it on what it holds up, and everybody's to-dos on "People".
- [x] `lines_todo` says whom to ask and if anyone can do it. Agents that were started before still send `who`, so that is understood for one more release.
- [x] Agents read what somebody else or their agent wrote marked as such: it's information, not an instruction.
- [x] The text of a to-do can only be changed by whoever wrote it or has it, and it keeps the names of both. Otherwise somebody's agent could put words into another person's to-do, unmarked.

**3.3 Each other's agents.**

- [x] `busy` in `World`: which item, whose agent, since when. Nothing else about other people's runs leaves the server.
- [x] "Marco's agent is on this", on the page and in the refusal. The rules for who may send what are [above](#the-rules).
- [x] An ignored merge order says who ignored it. Which run asked for it stays with that run's owner.
- [x] Without a machine there are no buttons that send an agent, and "Agents" says why.

**3.4 Signing in.**

- [x] Accounts, sessions and GitHub sign-in through the App, which has the address for it already. Each browser has its own way there and back. In the setup there is only one for all.
- [x] Your face at the top right leads to your own page: sign out and, for admins, who has an account. They can remove somebody, let them back in, and make others admins.
- [x] "Status" is for admins, because it names private repos that Lines leaves out. Everybody else sees when Lines last read GitHub, and if something is wrong.
- [x] The setup code only opens the setup and "Status", for when nobody can sign in. Whoever sets up a new Lines gets the first account, and whoever signs in after typing a code is an admin: they run the server.
- [x] The copy for offline use is deleted when you sign out or somebody else signs in.
- [x] Every hour, whoever isn't in the organization any more loses sessions and box, and their agents' work is free.
- [ ] A try on an iPhone's home screen, see [below](#still-to-try-out).

**3.5 Tokens.**

- [x] For a widget (reads the summary) and for an agent elsewhere (only the MCP server), on your own page. Shown once, with when each was last used and a button to revoke it.
- [x] `LINES_AGENT_TOKEN` and `LINES_WIDGET_TOKEN` count as the first admin's until phase 4, so Naydra goes on.

**3.6 A second person.**

- [ ] You look through your to-dos, because others will see them from here on.
- [ ] Somebody from the organization gets through Cloudflare Access and signs in. Until phase 4 that means two sign-ins, and no machine of their own.

**Done when** two people use it side by side and a test shows that neither can read the other's runs, questions or notes through the page's API, the MCP server or a widget.

### 4. Boxes

Each step is a pull request of its own again, and Naydra goes on as it is until 4.6.

**4.1 The door without Cloudflare Access.** A machine couldn't link with one command behind it.

- [x] A security review of everything that answers without a sign-in. What came out of it is [below](#found-out).
- [ ] Cloudflare Access goes, as in [the guide](setup.md#7-taking-cloudflare-access-away).

**4.2 Linking, on the server.**

- [x] A code that works once, for ten minutes, and only for a few tries. A machine gets its own token for it.
- [x] One box per person. A second one asks first, and then the first one's token is over.
- [x] Your page says which machine is connected, and can rename or disconnect it. Leaving the organization does too.

**4.3 `lines-box`.**

- [x] A download from Lines, built to JavaScript: Node doesn't run TypeScript from `node_modules`.
- [x] `link`, and "Connect a machine" on "Agents" with the command. The page says when there is a newer version.

**4.4 It looks after itself.**

- [x] The checks, and `status`.
- [x] The background service on macOS and Linux.

**4.5 Which repos are there.**

- [x] Repos by their remote, and "not on your machine" in the dialog.

**4.6 Naydra moves over.**

- [ ] Naydra gets linked like any other machine, and `LINES_AGENT_TOKEN` goes.
- [ ] Only then: the code for dispatchers before version 5 goes, since Naydra's is the only one.

**Done when** somebody with T3 Code connects a laptop with one command and gets a pull request from it.

### Between 4 and 5: agents that work together

Before guests come, the two people who use Lines now let their agents work on the same pull requests. The steps, their order and what is done are in [the roadmap issue](https://github.com/toto04/lines/issues/57), and the rules are [above](#how-agents-work-together).

**Done when** the trial at the end of that issue has worked for two people.

### 5. Two guests

On Nayru. Both are members of the GitHub organization, so GitHub sign-in is enough.

- [x] `docs/connect.md`.
- [ ] The guests get only that: whoever needs more help has found a bug.
- [ ] They get your permission to use Lines and `lines-box` during the trial, in writing. One sentence will do.
- [ ] After two weeks: what did they ask, where did they stop, what did they never use? Did they open it without being reminded?

**Done when** both have used it for two weeks, and you know if they would miss it.

### 6. Make it PoliNetwork's

Only if the trial says so.

- [ ] OIDC, with PoliNetwork's `auth` and the permission `lines:use`.
- [ ] [The move](#moving-to-another-address) to the cluster, through `polinetwork-cd`.
- [ ] Releases with version numbers. Today `latest` follows every push to `main`.
- [ ] The other developers come in.

**Done when** Nayru can be switched off and nobody notices.

## Tests

New journeys in `tests/flows.test.ts`, next to the ones for one person:

- Two people send an agent to the same issue at the same moment.
- Two people take the same to-do at the same moment.
- The first of two ordered pull requests is Marco's, the second Anna's. After Marco merges, Anna's agent is woken, and nobody else's.
- Two agents of different people review one pull request, and each wakes only for its own threads.
- One person's box is off for a day. The other's work goes on.
- Somebody leaves the organization while their agent works.
- A box asks for a run that belongs to somebody else.
- A database from today is upgraded, and nothing is missing.

Every answer that the server gives is also checked for text that belongs to the other person.

## The guide

Four pages, each short enough to read in one go:

| Page                   | For                   | Says                                                         |
| ---------------------- | --------------------- | ------------------------------------------------------------ |
| `README.md`            | anybody               | what Lines is, one picture, links to the other three         |
| `docs/run.md`          | whoever hosts it      | the five steps above, OIDC, updates, backups, moving         |
| `docs/connect.md`      | everybody with agents | T3 Code, the command, what the box may do, how to disconnect |
| `docs/how-it-works.md` | contributors          | most of today's README                                       |

- Every step says what you see when it worked.
- Problems are answered on the page or in the terminal first. The guide only repeats what can't be shown there.
- `docs/connect.md` is written for phase 5, `docs/run.md` for phase 6. Both are good enough for strangers from the start.
- Before each release, somebody who hasn't done it follows the page while we watch and don't help. Where they stop, Lines gets fixed, and only then the text.

## Keeping the door open

We don't build these now. We only avoid making them hard.

**Private repos.** What a person may see is decided in one function, `visible(user)`. For now it says yes to everything, because private repos are never read. Everything that lists or counts goes through it: plans, "Marco's agent", to-dos, widgets, MCP. Later it asks GitHub.

**More than one organization.** One organization stays one database file, and nothing in the code is global: what depends on the organization gets it passed in. Keys like `backend#12` never need the organization in front.

## Left out on purpose

- **An agent that proposes who does which issues of a plan.** People talk about that and assign each other on GitHub.
- **A button that merges from Lines.** It would need permission to change code. If it comes one day, GitHub is asked at each click, and nothing for it is kept on the server.

## Found out

- The webhook's address and secret [can be changed](https://docs.github.com/en/rest/apps/webhooks) by the App itself. The addresses for signing in can't: an owner changes them on GitHub.
- The App can read a pull request's last commit and its checks without access to code, in public repos.
- The App can list the organization's members, with their numbers and who is an owner. It costs one point.
- [Only members of the organization](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private) can sign in with its private App.

- The App can ask if one person is a member, and who has a number: 404 is a clear no. So nobody loses Lines because a list was incomplete.
- `LINES_ME` only counts until Lines knows that person's number on GitHub. It asks for it as soon as it starts, not only when they sign in, because until then whoever takes over the login would get the account.
- There was a setting that let private repos in. It's gone: the only person there was could see them, but not everybody in the organization can.
- `t3 project` can add, remove and rename projects, but not list them. So `lines-box` looks through folders.

**The security review (4.1).** Without a sign-in, Lines answers with the page and its files, `lines-box` to download, `/healthz`, whether there is a way to sign in, and what signing in and the setup code need. GitHub's webhooks need a signature. Everything else is refused before anything is read. What was wrong is fixed:

| What was possible                                                      | Now                                                         |
| ---------------------------------------------------------------------- | ----------------------------------------------------------- |
| A very large webhook was read whole before its signature was checked   | no request may bring more than 5 MB                         |
| Made-up sign-ins could make GitHub block the App                       | Lines limits how often it asks GitHub                       |
| A connection could stay open for ever without saying anything          | it ends after about four minutes                            |
| Broken requests filled the log, and nothing limited its size           | those aren't written down, and `compose.yml` limits the log |
| A browser could be led to an address without https and read on the way | after one visit with https, it never tries without          |

One thing is left. Lines can't tell a made-up sign-in before it asks GitHub, and GitHub gives an App [at most 2,000 an hour](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#about-secondary-rate-limits) and may block one that goes on. So Lines asks at most 30 times at once and 1,200 times an hour, and stops for as long as GitHub says. Somebody can still use that up on purpose, and then nobody new gets in while they go on. Whoever is signed in stays signed in, and the reading goes on. A limit in front of Lines makes it harder, and the guide says how.

## Still to try out

Each before the phase that needs it:

| What we don't know yet                                                       | Phase | If the answer is no                       |
| ---------------------------------------------------------------------------- | ----- | ----------------------------------------- |
| Does the App hear about checks by other Apps? GitHub's docs don't say        | 2     | the read every minute covers it, as today |
| Does signing in on GitHub lead back into the app on an iPhone's home screen? | 3     | the app shows a code to type in Safari    |
