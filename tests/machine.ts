/** A machine for `lines-box`: a home of its own, and stand-ins for every command that would reach something real. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const real = (name: string) => Bun.which(name) as string;
/** Not what a version manager puts in its place: that wants to know the folder. */
const NODE = Bun.spawnSync([real("node"), "-p", "process.execPath"])
  .stdout.toString()
  .trim();

/**
 * Each writes down in `~/calls` how it was called, and fails with what is in `~/<name>.no`. T3 Code knows every folder without
 * a `.unknown` in it. `mcp add` is remembered in `~/<name>.knows`.
 */
const script = (name: string, answer: string) => `#!/bin/sh
echo "${name} $*" >> "$HOME/calls"
[ -f "$HOME/${name}.no" ] && { cat "$HOME/${name}.no" >&2; exit 1; }
case "$*" in
  "thread list --project"*) [ -f "$4/.unknown" ] && { echo "No T3 Code project matches '$4'." >&2; exit 1; } ;;
  "mcp get "*) [ -f "$HOME/${name}.knows" ] && exec cat "$HOME/${name}.knows"; echo "No MCP server named lines" >&2; exit 1 ;;
  "mcp add "*) for url; do :; done; echo '${answer}' | sed "s|@|$url|" > "$HOME/${name}.knows"; exit 0 ;;
esac
echo '${answer}'
`;
export const COMMANDS = {
  t3: "[]",
  gh: "marco",
  claude: "lines:\n  URL: @",
  codex: '{"transport":{"url":"@"}}',
  loginctl: "yes",
};

/** `home`: the folder. `bin`: all that is in its PATH. */
export function house(home = mkdtempSync(join(tmpdir(), "lines-home-"))) {
  const bin = join(home, "bin");
  const at = (file: string) => join(home, file);
  if (!existsSync(bin)) {
    mkdirSync(bin);
    const put = (name: string, text: string) => {
      writeFileSync(join(bin, name), text);
      chmodSync(join(bin, name), 0o755);
    };
    symlinkSync(NODE, join(bin, "node"));
    for (const name of ["cat", "sed"]) symlinkSync(real(name), join(bin, name));
    // Only what would reach GitHub is made up.
    put(
      "git",
      `#!/bin/sh\ncase "$*" in *ls-remote*) echo "git fetches with $SSH_AUTH_SOCK" >> "$HOME/calls"; [ ! -f "$HOME/git.no" ] || { cat "$HOME/git.no" >&2; exit 1; } ;; *) exec "${real("git")}" "$@" ;; esac\n`,
    );
    for (const [name, answer] of Object.entries(COMMANDS)) put(name, script(name, answer));
    for (const name of ["systemctl", "launchctl"])
      put(name, `#!/bin/sh\nexec "${NODE}" "${join(import.meta.dir, "stand-ins/service.mjs")}" ${name} "$@"\n`);
  }
  return {
    home,
    bin,
    calls: () => (existsSync(at("calls")) ? readFileSync(at("calls"), "utf8").trim().split("\n") : []),
    /** From now on this command fails like this, or works again. */
    breaks: (name: string, how: string | null) => (how === null ? rmSync(at(`${name}.no`)) : writeFileSync(at(`${name}.no`), how)),
    /** It was never installed. */
    without: (...names: string[]) => names.forEach((n) => void rmSync(join(bin, n))),
    /** T3 Code is only here as an app, which has its command in a folder of its own. */
    app: () => {
      mkdirSync(at(".t3/bin"), { recursive: true });
      renameSync(join(bin, "t3"), at(".t3/bin/t3"));
    },
    knows: (name: string, what: string) => writeFileSync(at(`${name}.knows`), what),
    clone: (path: string, from: string, known = true) => {
      mkdirSync(at(path), { recursive: true });
      for (const args of [
        ["init", "-q"],
        ["remote", "add", "origin", from],
      ])
        Bun.spawnSync(["git", "-C", at(path), ...args]);
      if (!known) writeFileSync(at(`${path}/.unknown`), "");
    },
    /** What the one in the background has said. */
    journal: () => (existsSync(at("journal")) ? readFileSync(at("journal"), "utf8") : ""),
    end: () => {
      const pid = at("service.pid");
      try {
        if (existsSync(pid)) process.kill(Number(readFileSync(pid, "utf8")));
      } catch {
        // It has stopped by itself.
      }
      rmSync(home, { recursive: true, force: true });
    },
  };
}
