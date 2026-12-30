/** `node --import` with this: a program that thinks it's on Linux, also on a Mac. */
Object.defineProperty(process, "platform", { value: "linux" });
