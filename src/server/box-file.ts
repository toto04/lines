/** `lines-box` as a package that `npx` can run, with the address of this Lines in it. */
import { join } from "node:path";
import { BOX_VERSION } from "../shared/box";

/** Node doesn't run TypeScript from `node_modules`, so `bun run build` makes this from `src/dispatcher/box.ts`. */
const PROGRAM = "lines-box.js";

/** `lines`: where the machine reaches this Lines. */
export async function boxFile(dist: string, lines: string): Promise<Response> {
  const program = Bun.file(join(dist, PROGRAM));
  if (!(await program.exists())) return new Response("lines-box isn't built yet. Run `bun run build`.", { status: 503 });
  const about = {
    name: "lines-box",
    version: `${BOX_VERSION}.0.0`,
    type: "module",
    bin: PROGRAM,
    engines: { node: ">=22" },
    license: "UNLICENSED",
    lines,
  };
  const files = { "package/package.json": JSON.stringify(about, null, 2), [`package/${PROGRAM}`]: await program.text() };
  return new Response(await new Bun.Archive(files, { compress: "gzip" }).blob(), {
    // Another Lines may answer at the same address one day, and then it has another address in it.
    headers: { "content-type": "application/gzip", "cache-control": "no-cache" },
  });
}
