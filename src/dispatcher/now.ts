/**
 * What the `lines-box` that works on this machine says about itself, over a socket that only its user can open. As long as
 * it answers there, no second one starts: both would get the same jobs.
 */
import { rmSync } from "node:fs";
import { connect, createServer } from "node:net";

export interface Now {
  pid: number;
  version: number;
  /** What Lines calls this machine. Missing until Lines has answered. */
  name?: string;
  /** Why Lines can't be asked for work right now. */
  trouble?: string;
  /** Why agents can't reach the MCP server here. */
  mcp?: string;
}

/** Null: none is at work. */
export const working = (at: string): Promise<Now | null> =>
  new Promise((resolve, reject) => {
    let text = "";
    const s = connect(at);
    s.setEncoding("utf8").setTimeout(5000, () => s.destroy(new Error("The lines-box that runs here doesn't answer")));
    s.on("data", (d: string) => {
      text += d;
    });
    s.on("end", () => {
      try {
        // Without a word, it is just stopping.
        resolve(text ? (JSON.parse(text) as Now) : null);
      } catch (e) {
        reject(e);
      }
    });
    // One that was killed leaves its socket behind.
    s.on("error", (e: NodeJS.ErrnoException) =>
      ["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(e.code ?? "") ? resolve(null) : reject(e),
    );
  });

/** From now on this is the one. `now` can change while it works. False: there is one already. */
export async function claim(at: string, now: Now): Promise<boolean> {
  if (await working(at)) return false;
  rmSync(at, { force: true });
  await new Promise<void>((ok, no) =>
    createServer((s) => s.on("error", () => {}).end(JSON.stringify(now)))
      .on("error", no)
      .listen(at, ok),
  );
  return true;
}
