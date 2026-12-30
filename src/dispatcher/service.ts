/** Keeps `lines-box` at work in the background, with what each system has for that: systemd on Linux, launchd on macOS. */
import { accessSync, constants, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Exec, exec as run } from "./t3.ts";

const NAME = "lines-box";

/** What a terminal has in its environment and the background needs too. Never a token: those stay in the terminal. */
const KEEP = [
  "PATH",
  "T3CODE_HOME",
  "GH_CONFIG_DIR",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((k) => [k, k.toLowerCase()]),
  "NODE_USE_ENV_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];
/** The system sets these by itself. */
const OWN = ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "TMPDIR", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];
type Env = Record<string, string | undefined>;

/** The folders with commands that are still there tomorrow. `npx` and fnm add some that aren't. */
export function lasting(path: string): string {
  const dirs = path.split(delimiter).filter((d) => isAbsolute(d) && !/\/node_modules\//.test(`${d}/`));
  return [...new Set(dirs.map((d) => (d.includes("fnm_multishells") && existsSync(d) ? realpathSync(d) : d)))].join(delimiter);
}
/**
 * The app of T3 Code keeps its command `t3` in a folder that isn't in the `PATH`. So that goes to the end, if there is no other
 * `t3` or only one that is gone tomorrow.
 */
export function withT3(env: Env): string {
  const path = env.PATH ?? "";
  const has = (dir: string) => {
    try {
      accessSync(join(dir, "t3"), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const app = join(env.T3CODE_HOME || join(env.HOME || homedir(), ".t3"), "bin");
  const there = lasting(path)
    .split(delimiter)
    .some((d) => d && has(d));
  return there || !has(app) ? path : [path, app].filter(Boolean).join(delimiter);
}
export function environment(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of KEEP) {
    const v = k === "PATH" ? lasting(env.PATH ?? "") : env[k];
    if (v && !/[\r\n\0]/.test(v)) out[k] = v;
  }
  // The one from a terminal over SSH is gone when that closes. macOS sets it by itself.
  const agent = env.SSH_CONNECTION ? undefined : env.SSH_AUTH_SOCK;
  if (agent && process.platform === "linux" && (agent.startsWith("/run/") || agent.startsWith(homedir()))) out.SSH_AUTH_SOCK = agent;
  return out;
}
/** Leaves this process only what the background has. So what is checked here is what works there. */
export function asInBackground(env: Env) {
  const keep = environment(env);
  for (const k of Object.keys(env)) if (!(k in keep) && !OWN.includes(k)) delete env[k];
  Object.assign(env, keep);
}

/** This Node, by a path that is there tomorrow and that an upgrade leaves in place. Homebrew's own has the version in it. */
export function node(path = process.env.PATH ?? "", me = process.execPath): string {
  const real = realpathSync(me);
  const same = (p: string) => {
    try {
      return realpathSync(p) === real;
    } catch {
      return false;
    }
  };
  return (
    lasting(path)
      .split(delimiter)
      .map((d) => join(d, "node"))
      .find(same) ?? me
  );
}

export interface Service {
  /** It starts by itself on this machine. */
  there(): boolean;
  start(env: Record<string, string>): Promise<void>;
  /** Also for the next time the machine starts. */
  stop(): Promise<void>;
  /** The command that shows what it said. */
  log: string;
  /** The SSH agent that the system gives it. It may not be the terminal's, and has another address after a reboot. */
  agent?(): Promise<string>;
  /** What to know about when it runs. */
  note(): Promise<string | null>;
}
export interface Place {
  /** What to run. */
  command: string[];
  exec?: Exec;
  home?: string;
}

/** In a unit, `%` means something everywhere, and a quoted word ends with a quote. */
const word = (s: string) => `"${s.replace(/[\\"]/g, "\\$&").replaceAll("%", "%%")}"`;
export const unit = (command: string[], env: Record<string, string>) => `[Unit]
Description=Lines: gives the agents on this machine what you send them
StartLimitIntervalSec=0

[Service]
ExecStart=/usr/bin/env ${command.map((w) => word(w).replaceAll("$", "$$$$")).join(" ")}
${Object.entries(env)
  .map(([k, v]) => `Environment=${word(`${k}=${v}`)}\n`)
  .join("")}Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`;

/** Null: no systemd looks after this user, as in many containers. */
export async function systemd({ command, exec = run, home = homedir() }: Place): Promise<Service | null> {
  const ctl = (...args: string[]) => exec(["systemctl", "--user", ...args]);
  // `su` and `sudo` don't say where it is.
  const mine = `/run/user/${userInfo().uid}`;
  if (!process.env.XDG_RUNTIME_DIR && existsSync(mine)) process.env.XDG_RUNTIME_DIR = mine;
  try {
    await ctl("show-environment");
  } catch {
    return null;
  }
  const file = join(home, ".config", "systemd", "user", `${NAME}.service`);
  return {
    there: () => existsSync(file),
    start: async (env) => {
      put(file, unit(command, env));
      await ctl("daemon-reload");
      // By its path: with an XDG_CONFIG_HOME of its own, systemd doesn't look there.
      await ctl("enable", file);
      await ctl("restart", `${NAME}.service`);
    },
    stop: async () => {
      if (!existsSync(file)) return;
      await ctl("disable", "--now", `${NAME}.service`);
      rmSync(file);
      await ctl("daemon-reload");
    },
    log: `journalctl --user -u ${NAME}`,
    note: async () => {
      const linger = await exec(["loginctl", "show-user", userInfo().username, "--property=Linger", "--value"]).catch(() => "");
      return linger.trim() === "no"
        ? "It works while you're signed in to this machine. To let it go on without you, also after a reboot, run once: loginctl enable-linger"
        : null;
    },
  };
}

const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export const plist = (command: string[], env: Record<string, string>, log: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${NAME}</string>
  <key>ProgramArguments</key>
  <array>
${command.map((w) => `    <string>${xml(w)}</string>\n`).join("")}  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env)
  .map(([k, v]) => `    <key>${k}</key>\n    <string>${xml(v)}</string>\n`)
  .join("")}  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;

/** `pause`: between two tries, while the one before is still leaving. */
export function launchd({ command, exec = run, home = homedir(), log, pause = 500 }: Place & { log: string; pause?: number }): Service {
  const domain = `gui/${userInfo().uid}`;
  const file = join(home, "Library", "LaunchAgents", `${NAME}.plist`);
  const leave = () => exec(["launchctl", "bootout", `${domain}/${NAME}`]).catch(() => {});
  return {
    there: () => existsSync(file),
    start: async (env) => {
      put(file, plist(command, env, log));
      await leave();
      // Somebody may have switched it off in the settings, and then the next line fails without saying why.
      await exec(["launchctl", "enable", `${domain}/${NAME}`]).catch(() => {});
      for (let left = 10; ; left--)
        try {
          await exec(["launchctl", "bootstrap", domain, file]);
          return;
        } catch (e) {
          if (left === 0) throw e;
          await sleep(pause);
        }
    },
    stop: async () => {
      if (!existsSync(file)) return;
      await leave();
      rmSync(file);
    },
    log: `tail -n 50 ${log}`,
    agent: async () => (await exec(["launchctl", "getenv", "SSH_AUTH_SOCK"]).catch(() => "")).trim(),
    note: async () => null,
  };
}

/** Only for this user: an address of a proxy can have a password in it. */
function put(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  rmSync(file, { force: true });
  writeFileSync(file, text, { mode: 0o600 });
}
