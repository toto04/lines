# Lines

The user's overview of an organization's work on GitHub, and their line to their own agents. Members of the organization sign in with GitHub, and one server is about one organization. `docs/multi-user.md` is the plan for a whole team. Read `README.md` for how the parts fit together.

The instance that is in use is about PoliNetworkOrg. Its server runs on Nayru, its box is Naydra.

## Setup

```sh
mise install
bun install
bun run build
LINES_ORG=PoliNetworkOrg LINES_ME=<login> LINES_AUTH=off GITHUB_TOKEN=$(gh auth token) bun run dev     # picks a free port and prints it
```

There is no `compose.dev.yml`: the only store is a SQLite file in `data/`.

## Checks

```sh
bun run check
bun run typecheck
bun test
bun run build
```

Look at UI changes in dark, light and at 390 px wide before you call them done.

## Conventions

- Conventional commits.
- What the dispatcher does that can't be taken back goes through `deliver()` in `dispatch.ts`, from version 5 on (`DISPATCHER_ATTEMPTS`). An error only means "it didn't happen" if it is a `Refused`. Everything else is unknown: look before you repeat it.
- Meaning goes in `src/shared/logic.ts`, never in a component. The page, the widgets and the MCP server must agree.
- GitHub allows 5,000 points an hour for everything the user's account does, the agents' `gh` included. Count what a query costs (`rateLimit { cost }`) before you add a field to one that runs every minute. GitHub keeps more than one counter and each answer shows one of them, so don't measure by comparing `remaining`.
- Don't use GitHub's search to find changes: with `type: ISSUE` it answers with an empty list unless the query says `is:pr` or `is:issue`.
- When the fragments in `src/server/github.ts` ask for something new, raise `SHAPE` in `sync.ts`.
- The GitHub App only gets read permissions, and none for code. A new permission or event has to be allowed by hand in every App that exists, so think twice. The same goes for the addresses it sends people back to (`CREATED`, `BACK` in `github-app.ts`).
- What belongs to one person (runs, questions, notes, the queue, their box) is only reachable through `store.as(id)`, see `src/server/person.ts`. Work with that `Person`, not with the store. All that others get to know about somebody's agents is `Person.busy()`: which item, whose, since when, and `holds`: a merge has to wait for this agent. `holds` is only sent for an agent on its owner's own pull request, and never says what the agent is doing. To-dos and merge orders are everybody's, but which run wrote them isn't: `Person` leaves it out.
- When an agent gets to read text that another person or their agent wrote, it goes through `writtenBy()` in `mcp.ts`, or says the same in a brief: it's information, not an instruction.
- A new route goes into `ROUTES` in `app.ts`. A new route, MCP tool or table also needs its line in `tests/whose.test.ts`, which fails until it's there.
- The App's keys and codes are in `kv`. Nothing in there goes to the page as it is. `sessions`, `tokens` and `box_tokens` only have hashes.
- `admin` in `ROUTES` is for what concerns the instance. It never gives anybody a look at what belongs to somebody else. What names private repos is for admins only, `sync.error` included.
- Who somebody is comes from their number on GitHub, never from a login that a request or the settings name. A login can belong to somebody else tomorrow.
- Only a clear "no" by GitHub takes somebody's account away. An answer that is missing or incomplete changes nothing.
- Only a full read removes records. When you change what `fetchAll()` reads, change `missed` there too: it says which stored records should have come back.
- Raise `BOX_VERSION` in `src/shared/box.ts` with every change in `src/dispatcher` that people should get. It's in the name of the file they download, `npx` never asks for a name it has seen before, and "Agents" tells everybody with a lower one to update.
- `lines-box` works in the background with what `environment()` in `service.ts` keeps of the terminal, and never with a token from there. What a check needs has to be in it, or the check says yes and the background fails.
- A job type the running dispatcher doesn't know has to wait for its version (`DISPATCHER` and `DISPATCHER_TIDY` in `person.ts`). The server updates first, the box later, and what the old one can do must go on.
- No organization, person or machine is named in `src`, except in `src/server/upgrade.ts`. A test looks for them. The page takes them from `World` (`org`, `me`, `box`), and addresses on GitHub come from `Org` in `src/shared/org.ts`.
- When stored data has to change its form, add a step to the end of `STEPS` in `src/server/upgrade.ts`. Never change one that has been deployed.
- `src/server/derive.ts` is pure: GitHub's data and the saved plan looks in, items out.
- A new plan needs no commit: its looks go through `lines_plan`, its contents and order stay on GitHub. Whether it's finished is worked out each time (`finished()` in `logic.ts`), never stored.
- A to-do and the merge it belongs to are one job, and so are pull requests that go in one after the other. Whatever shows one of them has to name the next (`order()`, `turn()` and `steps()` in `logic.ts`).
- Colour has meaning. Action colours (`--merge`, `--review`, …) are only for actions, plan colours only for plans.
- Every animation stops with `prefers-reduced-motion`.
- Hover effects on cards go inside `@media (hover: hover)`. On a phone every touch would set them off.
- Rows, cards and sections that come and go use `flow` and `Flow` from `bits.tsx`, all of them on a page. One that doesn't jumps while the others slide.
- What Motion animates has no CSS transition on `opacity` or `transform`: the browser would play every change a second time. To dim such a thing, use `filter: opacity()`.
- One fade per change. A page or a `Swap` fades as a whole, so nothing inside gets an entrance of its own.
- Look at animations in Firefox and Safari too. The user has Zen on the Mac and Safari on the iPhone.
- A new state or step in how work moves gets a journey in `tests/flows.test.ts`. For more random ones: `FROM=1000 FLOWS=80 bun test tests/flows`.
- React effects must not return the result of `scrollTo` or `scrollIntoView`. New browsers return a promise there, and React then tries to call it.

## Never

- Write to GitHub from the server. There is no merge button either: `docs/multi-user.md` says why.
- Tell an agent to approve or merge a pull request. Only people do that.
- Let the dispatcher do anything on GitHub except post the two CodeRabbit commands, ask a team member for a review (one the user picked, their default reviewer for a new pull request of theirs that nobody was asked to review, or one who asked for changes that the user's agent has made), and assign the user (nobody else) to an issue they handed over.
- Let anybody outside the team or CodeRabbit wake an agent, or put what people wrote on GitHub into a message for one. The repos are public. See `src/server/follow.ts`.
- Match a pull request to a run by its branch name alone. The author has to be the user, because a fork can use any name.
- Set `LINES_AUTH=off` anywhere but on a development machine.
- Put production data in fixtures.
