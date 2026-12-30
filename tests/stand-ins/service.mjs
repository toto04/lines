/** Does for the tests what `systemctl --user` and `launchctl` would do with the one service there is: `node service.mjs <which> …`. */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const home = process.env.HOME;
const [which, ...args] = process.argv.slice(2);
appendFileSync(`${home}/calls`, `${which} ${args.join(" ")}\n`);
if (existsSync(`${home}/${which}.no`)) {
  console.error(readFileSync(`${home}/${which}.no`, "utf8"));
  process.exit(1);
}

function unit() {
  const text = readFileSync(`${home}/.config/systemd/user/lines-box.service`, "utf8").split("\n");
  const words = (key) =>
    text
      .filter((l) => l.startsWith(`${key}=`))
      .flatMap((l) => [...l.matchAll(/"((?:[^"\\]|\\.)*)"/g)])
      .map((m) => m[1].replace(/\\(.)/g, "$1").replaceAll("%%", "%"));
  const env = words("Environment").map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)]);
  return { command: words("ExecStart"), env: Object.fromEntries(env) };
}
function plist() {
  const text = readFileSync(args.at(-1), "utf8");
  const [, list] = /<array>(.*?)<\/array>/s.exec(text);
  const [, dict] = /<key>EnvironmentVariables<\/key>\s*<dict>(.*?)<\/dict>/s.exec(text);
  return {
    command: [...list.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1]),
    env: Object.fromEntries([...dict.matchAll(/<key>(.*?)<\/key>\s*<string>(.*?)<\/string>/g)].map((m) => [m[1], m[2]])),
  };
}

// macOS has an SSH agent for everything it starts.
if (args.join(" ") === "getenv SSH_AUTH_SOCK") console.log("/launchd/agent");

const pid = `${home}/service.pid`;
const what = which === "systemctl" ? args[1] : args[0];
if (["disable", "restart", "bootout"].includes(what) && existsSync(pid)) {
  try {
    process.kill(Number(readFileSync(pid, "utf8")));
  } catch {}
  rmSync(pid);
}
if (["restart", "bootstrap"].includes(what)) {
  const { command, env } = which === "systemctl" ? unit() : plist();
  const log = openSync(`${home}/journal`, "a");
  const p = spawn(command[0], command.slice(1), { env: { HOME: home, ...env }, detached: true, stdio: ["ignore", log, log] });
  writeFileSync(pid, String(p.pid));
  p.unref();
}
