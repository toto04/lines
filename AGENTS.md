# Lines

The user's overview of PoliNetworkOrg's GitHub work, and their line to the agents on Naydra. One user for now. PoliNetwork sign-in comes later. Read `README.md` for how the parts fit together.

## Setup

```sh
mise install
bun install
bun run build
LINES_AUTH=off GITHUB_TOKEN=$(gh auth token) bun run dev     # picks a free port and prints it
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
- Meaning goes in `src/shared/logic.ts`, never in a component. The page, the widgets and the MCP server must agree.
- `src/server/derive.ts` is pure: GitHub's data in, items out.
- Colour has meaning. Action colours (`--merge`, `--review`, …) are only for actions, plan colours only for plans.
- Every animation stops with `prefers-reduced-motion`.
- React effects must not return the result of `scrollTo` or `scrollIntoView`. New browsers return a promise there, and React then tries to call it.

## Never

- Write to GitHub from the server. The user wants to read and open only. Merging may come later.
- Let the dispatcher post anything except the two CodeRabbit commands.
- Set `LINES_AUTH=off` anywhere but on a development machine.
- Put production data in fixtures.
