import { describe, expect, test } from "bun:test";
import { createApp } from "../src/server/app";
import { derive, planCode, planName } from "../src/server/derive";
import { type Raw, rawKey } from "../src/server/raw";
import type { Store } from "../src/server/store";
import { issue, LAYOUT, ORG, pull, signedIn, store } from "./helpers";

const day = (n: number) => new Date(Date.now() - n * 864e5).toISOString();
const plan = (s: Store, id: string) => s.first.model().plans.get(id);
const homes = (raws: Raw[], team?: string[]) =>
  Object.fromEntries(derive(raws, { org: ORG, layout: LAYOUT, team }).items.map((i) => [i.key, i.plan]));

/** `github`: what a fresh look finds. */
function agent(s: Store, github: Raw[] | "down" = []) {
  const looked: string[] = [];
  const app = createApp({
    store: s,
    auth: signedIn(s, () => "agent"),
    poke: () => {},
    look: async (k) => {
      looked.push(k);
      if (github === "down") throw new Error("GitHub didn't answer");
      s.saveRaw(github);
    },
    dist: "/no",
    webhookSecret: "",
  });
  const set = async (args: unknown) => {
    const res = await app(
      new Request("http://x/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lines_plan", arguments: args } }),
      }),
    );
    const { result, error } = (await res.json()) as {
      result?: { content: { text: string }[]; isError?: boolean };
      error?: { message: string };
    };
    return { text: result?.content[0]?.text ?? error?.message ?? "", error: !!result?.isError || !!error };
  };
  return { set, looked };
}
const switches = [
  issue("backend#306", { title: "[Switches] Roadmap: turn features on", subs: 3 }),
  issue("auth#123", { parent: "backend#306" }),
  issue("backend#307", { parent: "backend#306" }),
  issue("backend#308", { parent: "backend#306", blockedBy: ["backend#307"] }),
];

describe("what a plan is called and holds", () => {
  test("names come from the title", () => {
    expect(planName("[Switches] Roadmap: turn backend features on and off from Admin")).toBe("Switches");
    expect(planName("[Epic] New shop roadmap")).toBe("New shop");
    expect(planName("Roadmap: new shop")).toBe("New shop");
    expect(planName("[Security] AES uses a fixed IV")).toBe("AES uses a fixed IV");
    expect(["Switches", "Group search", "È"].map(planCode)).toEqual(["SW", "GS", "È"]);
  });
  test("a tag, a scope or a line that says so puts work in a plan, by the team only", () => {
    const more = [
      issue("web#1", { title: "[Switches · Docs] Explain them", author: "anna" }),
      issue("web#2", { body: "Follow-up to Acme/backend#307.", author: "anna" }),
      issue("web#3", { title: "[Switches] Buy my course", author: "stranger" }),
      issue("web#4", { body: "This looks like backend#307.", author: "anna" }),
      pull("web#5", { title: "feat(switches): add one" }),
      pull("web#6", { body: "Part of backend#306" }),
      pull("web#7", { closes: ["web#1"] }),
    ];
    const h = homes([...switches, ...more], ["anna", "luigi"]);
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => h[`web#${n}`])).toEqual([
      "backend-306",
      "backend-306",
      "web",
      "web",
      "backend-306",
      "backend-306",
      "backend-306",
    ]);
  });
  test("a plan whose issue is closed stays, with the colour it had", () => {
    const a = issue("web#1", { title: "Old", subs: 3, created: day(90) });
    const kid = issue("web#2", { parent: "web#1", open: false });
    const before = derive([...switches, a, kid], { org: ORG }).plans;
    const after = derive([...switches, issue("web#1", { title: "Old", subs: 3, created: day(90), open: false }), kid], { org: ORG }).plans;
    expect(after.map((p) => [p.id, p.color])).toEqual(before.map((p) => [p.id, p.color]));
    expect(after.find((p) => p.id === "web-1")?.rootOpen).toBe(false);
  });
});

describe("finished", () => {
  const done = [
    issue("web#1", { title: "[Shop] Roadmap: sell things", subs: 3 }),
    issue("web#2", { parent: "web#1", open: false, closed: day(20) }),
    issue("web#3", { parent: "web#1", open: false, closed: day(10) }),
  ];
  test("means that nothing is open, whatever the plan issue says", () => {
    const m = store(...done).first.model();
    expect(m.finished("web-1")?.slice(0, 10)).toBe(day(10).slice(0, 10));
    expect(plan(store(...done), "web-1")?.rootOpen).toBe(true);
    expect(m.roads().over.map((x) => x.plan.id)).toEqual(["web-1"]);
    expect(m.finished("web")).toBeNull();
  });
  test("an old issue named in passing doesn't bring it back, and neither does a stranger", () => {
    const s = store(...done);
    s.setTeam(["luigi"]);
    s.saveRaw([
      pull("web#4", { body: "Like web#2 did" }),
      pull("web#5", { body: "Like web#2 did", state: "MERGED", merged: day(15) }),
      pull("web#6", { title: "feat(shop): spam", author: "stranger", fork: true }),
    ]);
    const m = s.first.model();
    expect(m.finished("web-1")).not.toBeNull();
    // What was merged in the plan's own time still counts as its history.
    expect([m.pull("web#4")?.plan, m.pull("web#5")?.plan]).toEqual(["web", "web-1"]);
    s.saveRaw([pull("web#7", { body: "Follow-up to web#2" })]);
    expect(s.first.model().finished("web-1")).toBeNull();
  });
  test("is news for whoever was away", () => {
    const m = store(...done).first.model();
    expect(m.since(day(30)).finished.map((x) => x.plan.name)).toEqual(["Shop"]);
    expect(m.since(day(5)).finished).toEqual([]);
  });
});

describe("lines_plan", () => {
  test("sets a plan up at once, keeps what it isn't told, and forgets on request", async () => {
    const s = store(...switches);
    const { set, looked } = agent(s);
    const r = JSON.parse((await set({ plan: "backend#306", name: "Feature switches", color: "mint", scopes: ["Flags"] })).text);
    expect(r).toMatchObject({ plan: { name: "Feature switches", code: "FS", color: "mint", scopes: ["flags"] }, missing: [] });
    expect(r.state).toContain("backend#307");
    expect(looked).toEqual(["backend#306"]);
    await set({ plan: "backend-306", code: "sw" });
    expect(plan(s, "backend-306")).toMatchObject({ name: "Feature switches", code: "SW", color: "mint" });
    s.saveRaw([pull("web#9", { title: "fix(flags): x" })]);
    expect(s.first.model().pull("web#9")?.plan).toBe("backend-306");
    await set({ plan: "backend#306", reset: true });
    expect(plan(s, "backend-306")).toMatchObject({ name: "Switches", color: "indigo" });
    // Only looking saves nothing.
    await set({ plan: "backend#306" });
    expect(s.setups()).toEqual([]);
  });
  test("changes a plan from the layout, one without an issue too", async () => {
    const s = store(issue("admin#80", { subs: 1 }), issue("admin#81", { parent: "admin#80" }), issue("webeep-sync#1"));
    const { set } = agent(s);
    await set({ plan: "admin#80", name: "Projects portal" });
    await set({ plan: "webeep", name: "WeBeep" });
    expect(plan(s, "projects")).toMatchObject({ name: "Projects portal", color: "projects", scopes: ["projects", "progetti"] });
    expect(plan(s, "webeep")?.name).toBe("WeBeep");
  });
  test("reads GitHub first, and says which links exist only as text", async () => {
    const root = issue("backend#306", {
      title: "[Switches] Roadmap: x",
      body: "See web#8.\n- [ ] 1. auth#123: a\n- [x] 2. backend#307: b",
    });
    const loose = [issue("auth#123"), issue("backend#307", { body: "Blocked by Acme/auth#123." }), issue("web#8")];
    const s = store(root, ...loose);
    const first = JSON.parse((await agent(s).set({ plan: "backend#306", color: "rose" })).text);
    expect(first.plan).toStartWith("Not a plan yet");
    expect(first.missing).toHaveLength(1);
    expect(first.missing[0]).toContain("lists auth#123, backend#307, but they aren't sub-issues");
    // Two are enough for a plan that somebody wanted.
    const linked = [
      { ...root, subIssues: { totalCount: 2 } },
      issue("auth#123", { parent: "backend#306" }),
      issue("backend#307", { parent: "backend#306", body: "Blocked by Acme/auth#123." }),
    ];
    const then = JSON.parse((await agent(s, linked).set({ plan: "backend#306" })).text);
    expect(then.plan).toMatchObject({ name: "Switches", color: "rose" });
    expect(then.missing).toHaveLength(1);
    expect(then.missing[0]).toContain("backend#307 by auth#123");
    s.saveRaw([issue("backend#307", { parent: "backend#306", blockedBy: ["auth#123"], body: "Blocked by auth#123." })]);
    expect(JSON.parse((await agent(s).set({ plan: "backend#306" })).text).missing).toEqual([]);
  });
  test("joins roadmaps, and gives them back", async () => {
    const other = [issue("web#1", { title: "Shop", subs: 3 }), issue("web#2", { parent: "web#1" })];
    const s = store(...switches, ...other);
    const { set } = agent(s);
    await set({ plan: "backend#306", also: ["web#1"] });
    expect(plan(s, "web-1")).toBeUndefined();
    expect(s.first.model().issue("web#2")?.plan).toBe("backend-306");
    expect(plan(s, "backend-306")?.roots).toEqual(["backend#306", "web#1"]);
    // Either issue leads to the plan.
    await set({ plan: "web#1", name: "Both" });
    expect(plan(s, "backend-306")?.name).toBe("Both");
    await set({ plan: "backend#306", also: [] });
    expect(s.first.model().issue("web#2")?.plan).toBe("web-1");
  });
  test("explains what can't work, and saves nothing then", async () => {
    const s = store(...switches, issue("admin#80", { subs: 1 }), issue("admin#81", { parent: "admin#80" }), pull("web#5"));
    const { set } = agent(s);
    const no = async (a: unknown, why: string) => {
      const r = await set(a);
      expect(r.error).toBe(true);
      expect(r.text).toContain(why);
    };
    await no({ plan: "backend#307", name: "Mine" }, 'use "backend#306"');
    await no({ plan: "backend#999", name: "Mine" }, "isn't in Lines");
    await no({ plan: "web#5", name: "Mine" }, "is a pull request");
    await no({ plan: "web", name: "Mine" }, "only groups");
    await no({ plan: "nothing", name: "Mine" }, "There is no plan");
    await no({ plan: "backend#306", scopes: ["projects"] }, 'belongs to "Projects"');
    await no({ plan: "backend#306", also: ["admin#80"] }, 'belongs to "Projects"');
    await no({ plan: "backend#306", color: "beige" }, "color");
    expect(s.setups()).toEqual([]);
  });
  test("still works while GitHub is down, and says so", async () => {
    const s = store(...switches);
    const r = JSON.parse((await agent(s, "down").set({ plan: "backend#306", name: "Flags" })).text);
    expect(r).toMatchObject({ plan: { name: "Flags" } });
    expect(r.careful).toContain("last copy");
  });
});

test("a to-do follows its issue into a new plan", () => {
  const s = store(issue("backend#307"));
  const t = { why: "x", detail: "", assignee: "me", asks: null, gates: [], message: null, origin: "person", run: null } as const;
  s.first.addTask({ ...t, title: "Try it", plan: "platform", from: "backend#307", gates: [] });
  s.saveRaw(switches);
  expect(s.first.model().w.tasks[0]?.plan).toBe("backend-306");
});
test("links are compared by themselves, because GitHub doesn't call a new one an update", () => {
  const s = store(...switches);
  expect(["backend#306", "backend#308", "web#1"].map(s.links)).toEqual([" 3 0", "backend#306 0 1", undefined]);
  expect(s.below("backend#306")).toEqual(switches.slice(1).map(rawKey));
});
