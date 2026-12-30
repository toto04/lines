# Connecting your machine

Lines shows you what to do. With a machine of your own connected, it can also give that work to your agents: they work there, in T3 Code, with your GitHub account. It takes one command. Everything else in Lines works without it.

## Before you start

**Only connect a machine to a Lines that you trust.** Whoever controls its server can write to every agent on your machine. With T3 Code's own settings, agents run commands without asking first, and they push code with your account. So trust the people who run it as much as you would trust them with that machine.

You need, on macOS or Linux (on Windows, inside WSL):

- **Node** 22 or newer. `node --version` says which one you have.
- **[T3 Code](https://t3.codes/docs/install)**, running, with an agent in it that you have used before, such as Claude Code or Codex.
- **[`gh`](https://cli.github.com)**, signed in with the account that you use in Lines: `gh auth login`.
- **A clone of each repo that agents should work in**, added to T3 Code as a project. You can also do that later.

It can be your laptop or a machine that is always on. While it's off, what you send waits for it. Everybody has one machine.

## Connect it

1. In Lines, open **Agents** and press **Connect a machine**. It shows a command with a code, which works once, for ten minutes:

   ```sh
   npx --allow-remote=root https://lines.example.org/box-9.tgz link K7QF-29XM
   ```

2. Copy it from there and run it on that machine. `npx` may ask if it can install the package: that is `lines-box`, and it comes from your Lines.
3. It checks what it needs and says so:

   ```
   ✓ T3 Code is running
   ✓ gh is signed in as marco, the same account as in Lines
   ✓ 4 repos are ready: web, api, docs, infra
   ✓ Claude Code and Codex can use Lines
   Done. Lines calls this machine "marco-mbp".
   ```

4. "Agents" in Lines now says that your machine is connected. You can close the terminal: `lines-box` goes on in the background, also after a reboot.

What the signs in front of a line mean:

- `✗` has to be solved first. The line says how. Then run the same command again: it goes on from there, and doesn't need a new code once it has used the first.
- `!` can wait. The rest works, and the line says what doesn't yet. On Linux, one of them can be that it only works while you're signed in, with the command that changes that.

**To try it,** open an issue that nobody is on, in a repo that is ready, and press **Hand to an agent**. "Agents" says when it has started, and T3 Code has a new thread. When the agent opens a pull request, that shows up in Lines too.

## What it does on your machine

- **It starts agents in T3 Code** and passes on what you, or Lines for you, write to them. An agent for a repo gets a new worktree and a branch of its own, so the files in your clone stay as they are.
- **It only starts agents in repos of your organization** that you have cloned and added to T3 Code, never in a fork or in your other projects. A task without a repo starts in T3 Code's own scratch folder.
- **It tells Lines** what the machine is called, which of those repos it has, and how your agents are doing: whether one works, asks or has finished, a link to its thread, and at the end its report or last message. In Lines, only you see that, though whoever controls the server could. Others only read that your agent is on an issue, or that a merge has to wait for it. To-dos that an agent writes down are for everybody.
- **On GitHub it changes three things itself**, with your account: it asks people for reviews (without a click only your default reviewer, if you choose one, and those whose changes your agent has made), assigns you the issues that you hand over, and posts CodeRabbit's `review` and `resume` commands.
- **It only works for you.** Nobody else who uses Lines can send your agents anywhere, unless you switch on **Automatic reviews** on your own page. Then a review starts without a click from you, and your agent reads what the teammate wrote: when somebody asks for yours, or for each of the team's pull requests, whichever you choose. It's off until you do. While `gh` is signed in as somebody else, it starts no agents and does nothing on GitHub.
- **It only connects outward**, to your Lines, and opens nothing to the network. Agents on the machine reach Lines through it, at `http://127.0.0.1:4870/mcp`.

**What it doesn't do is hold your agents back.** Those limits are for `lines-box`. An agent can do whatever T3 Code and your account let it do, also outside of its repo, and it reads what others write on GitHub. Lines tells agents never to approve or merge, but only GitHub can stop them: protect `main`. How much they may do without asking is in T3 Code, under **Settings → Threads → New threads → Permissions**.

## Every day

| Command            | What it does                                                    |
| ------------------ | --------------------------------------------------------------- |
| `lines-box status` | repeats the checks and says whether it works                    |
| `lines-box stop`   | stops it, also for the next reboot                              |
| `lines-box start`  | checks, then starts it again                                    |
| `lines-box run`    | works in this terminal instead, for example to see what it says |

- **If your shell doesn't know `lines-box`,** use `~/.local/bin/lines-box`.
- **Another repo:** clone it, for example into `~/code`, and run `t3 project add <folder>`. Lines sees it within a few minutes.
- **Reviews without a click:** choose under **Automatic reviews** on your own page when your agents start one, and under **Default reviewer** whom your machine asks when a pull request of yours is ready.
- **Updates:** it never updates itself. When there is a newer one, "Agents" shows the command for it.
- **Another name:** press **Rename** on your own page, behind your face at the top right.
- **Another machine:** press **Connect another** on your own page and run the command there. It asks before it takes the place of the first.

## If something doesn't work

`lines-box status` comes first: it says what is wrong and what to do about it. These need a bit more:

- **`gh` works in your terminal, but not for `lines-box`.** A `GH_TOKEN` in your terminal doesn't count in the background. Sign in with `gh auth login`.
- **A repo isn't found.** Its `origin` has to be the organization's repo, not your fork. Clones are found in `~/code`, `~/projects`, `~/src`, `~/dev` and `~/repos`, one folder below those, and in `~`.
- **`git` can't fetch in the background.** An SSH key with a passphrase needs an SSH agent that is always running. The easy way is to let `git` use `gh`: run `gh auth setup-git`, and use `https` addresses for your clones.
- **You moved or updated Node, `gh`, `t3` or an agent, and it isn't found any more.** Run `lines-box start` in a terminal that finds it: the background uses the `PATH` of that terminal.
- **Something else uses port 4870.** Run `LINES_MCP_PORT=4871 lines-box start` once. It keeps that port and says if an agent still looks for the old one.
- **There is no systemd,** as in many containers. Then it works as long as the command runs.

If that isn't enough, it's a fault in Lines or in this page. Please [open an issue](https://github.com/toto04/lines/issues) with what `lines-box status` says.

## Disconnect it

On your own page, press **Disconnect**. What your agents are on is cancelled and free for others, and the machine gets nothing from Lines any more. An agent that is working at that moment goes on until you stop it in T3 Code.

To remove `lines-box` as well, run this on the machine:

```sh
lines-box stop
rm -r ~/.lines-box ~/.local/bin/lines-box
claude mcp remove lines
codex mcp remove lines
```

Your clones, the threads in T3 Code and what agents have pushed all stay.
