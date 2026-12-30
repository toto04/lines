/** `lines-box`, the program that people run on their machine. It comes from their own Lines, so that the two fit. */

/**
 * The version of `src/dispatcher`, which it also says when it asks for work. It goes up with every change there: `npx` keeps
 * what it has downloaded under an address, and people only hear about a newer one if the number is higher.
 */
export const BOX_VERSION = 6;
export const BOX_FILE = `/box-${BOX_VERSION}.tgz`;
/**
 * What to run on the machine. `lines`: the address of Lines. `version`: the one that the server has, since a page that has
 * been open for long knows an older one. From npm 12 on, `npx` only takes a package from an address if it's told to.
 */
export const boxCommand = (lines: string, version: number, ...words: string[]) =>
  ["npx --allow-remote=root", `${lines}/box-${version}.tgz`, ...words].join(" ");
