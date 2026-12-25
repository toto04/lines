# Lines

PoliNetwork's pull requests, issues and plans as a metro network, and a direct line to the agents on Naydra.

A solid coloured sign is something to do. A ring is a plan, a stop is an issue, a capsule is a pull request, an amber diamond is a to-do outside GitHub.

## How it fits together

```
GitHub ──read──▶ Lines (Nayru, behind Cloudflare Access) ◀── you, on the Mac and iPhone
                   ▲ poll for jobs        ▲ MCP: to-dos, notes, questions, reports
                   └── dispatcher ──▶ T3 Code ──▶ agents (all on Naydra)
```

- **Server** (`src/server`): Bun and SQLite. Reads GitHub every minute and never writes to it.
- **Rules** (`src/shared/logic.ts`): what needs whom, what blocks what. The page, the widgets and the MCP server all use this one file.
- **Page** (`src/web`): React.
- **Dispatcher** (`src/dispatcher`): runs on Naydra and only connects outward. It starts T3 Code threads, passes your answers on, and posts CodeRabbit's `review` and `resume` commands. It posts nothing else by itself.

## Plans

Any open issue with three or more sub-issues becomes a plan. `config/plans.ts` gives known ones a better name and colour. A pull request finds its plan through the issue it closes, then its title's scope, then the issues it mentions, then its repo.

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
