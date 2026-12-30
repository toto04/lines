/** What `lines-box` tells systemd and launchd, and what it takes along from the terminal. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claim, type Now, working } from "../src/dispatcher/now";
import { asInBackground, environment, lasting, launchd, node, plist, unit, withT3 } from "../src/dispatcher/service";

let dir = "";
const folder = () => (dir ||= realpathSync(mkdtempSync(join(tmpdir(), "lines-service-"))));
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true });
  dir = "";
});

describe("what goes along into the background", () => {
  test("is where commands and their settings are, and no token", () => {
    const env = {
      PATH: "/usr/bin",
      T3CODE_HOME: "/srv/t3",
      HTTPS_PROXY: "http://proxy:3128",
      GH_TOKEN: "secret",
      LINES_AGENT_TOKEN: "secret",
      CODEX_HOME: "/two\nlines",
      SSH_AUTH_SOCK: "/tmp/ssh-x/agent.1",
      HOME: "/home/marco",
    };
    expect(environment(env)).toEqual({ PATH: "/usr/bin", T3CODE_HOME: "/srv/t3", HTTPS_PROXY: "http://proxy:3128" });
    if (process.platform === "linux")
      expect(environment({ SSH_AUTH_SOCK: "/run/user/1000/keyring/ssh" })).toEqual({ SSH_AUTH_SOCK: "/run/user/1000/keyring/ssh" });
    // One that came along over SSH leaves with it, wherever it is.
    expect(environment({ SSH_AUTH_SOCK: `${process.env.HOME}/.ssh/agent/s.1`, SSH_CONNECTION: "1 2 3 4" })).toEqual({});
    asInBackground(env);
    expect(env as object).toEqual({ PATH: "/usr/bin", T3CODE_HOME: "/srv/t3", HTTPS_PROXY: "http://proxy:3128", HOME: "/home/marco" });
  });

  test("has only folders that are still there tomorrow", () => {
    const shell = join(folder(), "fnm_multishells/123");
    mkdirSync(join(folder(), "fnm_multishells"));
    mkdirSync(join(folder(), "v26/bin"), { recursive: true });
    symlinkSync(join(folder(), "v26"), shell);
    const path = ["/x/_npx/1/node_modules/.bin", "bin", "/usr/bin", "", `${shell}/bin`, "/opt/two words", "/usr/bin"].join(":");
    expect(lasting(path)).toBe(["/usr/bin", join(folder(), "v26/bin"), "/opt/two words"].join(":"));
  });

  test("has the command of T3 Code's app if there is no other", () => {
    const put = (at: string) => {
      mkdirSync(join(folder(), at), { recursive: true });
      writeFileSync(join(folder(), at, "t3"), "", { mode: 0o755 });
      return join(folder(), at);
    };
    const env = { PATH: "/none", HOME: folder() };
    expect(withT3(env)).toBe("/none");
    const app = put(".t3/bin");
    expect(withT3(env)).toBe(`/none:${app}`);
    expect(withT3({ HOME: folder() })).toBe(app);
    expect(withT3({ ...env, T3CODE_HOME: join(folder(), "else") })).toBe("/none");
    const other = put("else/bin");
    expect(withT3({ ...env, T3CODE_HOME: join(folder(), "else") })).toBe(`/none:${other}`);
    // Somebody's own stays the one, unless it's only there for now.
    expect(withT3({ ...env, PATH: other })).toBe(other);
    const now = put("_npx/1/node_modules/.bin");
    expect(withT3({ ...env, PATH: now })).toBe(`${now}:${app}`);
  });

  test("starts Node where an upgrade leaves it", () => {
    const at = join(folder(), "Cellar/node/26.1/bin");
    mkdirSync(at, { recursive: true });
    mkdirSync(join(folder(), "bin"));
    mkdirSync(join(folder(), "other"));
    writeFileSync(join(at, "node"), "");
    writeFileSync(join(folder(), "other/node"), "");
    symlinkSync(join(at, "node"), join(folder(), "bin/node"));
    const path = ["/none", join(folder(), "other"), join(folder(), "bin")].join(":");
    expect(node(path, join(at, "node"))).toBe(join(folder(), "bin/node"));
    expect(node("/none", join(at, "node"))).toBe(join(at, "node"));
    // fnm has a folder for each terminal, and it's gone after a reboot.
    const shell = join(folder(), "fnm_multishells/123");
    mkdirSync(join(folder(), "fnm_multishells"));
    symlinkSync(join(folder(), "Cellar/node/26.1"), shell);
    expect(node(join(shell, "bin"), join(at, "node"))).toBe(join(at, "node"));
  });
});

const ODD = `/home/m "x" 100% $HOME \\ <&>/node`;

test("systemd gets every path as it is", () => {
  const text = unit([ODD, "service"], { PATH: ODD });
  expect(text).toContain('ExecStart=/usr/bin/env "/home/m \\"x\\" 100%% $$HOME \\\\ <&>/node" "service"\n');
  // There, a dollar is only a dollar.
  expect(text).toContain('Environment="PATH=/home/m \\"x\\" 100%% $HOME \\\\ <&>/node"\n');
  if (!Bun.which("systemd-analyze")) return;
  const file = join(folder(), "lines-box.service");
  writeFileSync(file, unit([process.execPath, "service"], { PATH: ODD }));
  const p = Bun.spawnSync(["systemd-analyze", "--user", "verify", file]);
  expect(p.stderr.toString()).not.toContain("lines-box.service:");
});

describe("launchd", () => {
  test("gets every path as it is", () => {
    const text = plist([ODD, "service"], { PATH: ODD }, "/log");
    expect(text).toContain(`<string>/home/m "x" 100% $HOME \\ &lt;&amp;&gt;/node</string>`);
    if (!Bun.which("plutil")) return;
    const file = join(folder(), "x.plist");
    writeFileSync(file, text);
    expect(Bun.spawnSync(["plutil", "-lint", file]).exitCode).toBe(0);
  });

  test("is asked again while the one before is still leaving", async () => {
    const calls: string[] = [];
    let busy = 2;
    const s = launchd({
      command: ["/node", "x"],
      home: folder(),
      log: "/log",
      pause: 1,
      exec: async ([, ...a]) => {
        calls.push(a[0] as string);
        if (a[0] === "bootstrap" && busy-- > 0) throw new Error("Bootstrap failed: 5: Input/output error");
        return "";
      },
    });
    expect(s.there()).toBe(false);
    await s.stop();
    expect(calls).toEqual([]);
    await s.start({ PATH: "/usr/bin" });
    expect(calls).toEqual(["bootout", "enable", "bootstrap", "bootstrap", "bootstrap"]);
    const file = join(folder(), "Library/LaunchAgents/lines-box.plist");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toContain("<string>/node</string>");
    await s.stop();
    expect(s.there()).toBe(false);
    busy = 100;
    expect(s.start({})).rejects.toThrow("Input/output error");
  });
});

test("only one is at work, and it says how it goes", async () => {
  const at = join(folder(), "now");
  expect(await working(at)).toBe(null);
  const now: Now = { pid: 1, version: 7 };
  expect(await claim(at, now)).toBe(true);
  now.name = "marco-mbp";
  expect(await working(at)).toEqual({ pid: 1, version: 7, name: "marco-mbp" });
  expect(await claim(at, { pid: 2, version: 7 })).toBe(false);
});
