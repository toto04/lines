/** `node --import` with this: a program that thinks it's on a Mac. */
Object.defineProperty(process, "platform", { value: "darwin" });
