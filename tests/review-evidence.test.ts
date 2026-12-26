/** What counts as proof that a reviewer's wishes were met, and by whom. */
import { describe, expect, test } from "bun:test";
import { pull, store } from "./helpers";

/** The hours of one morning, yesterday. */
const at = (h: number) => new Date(Math.floor(Date.now() / 1000) * 1000 - (30 - h) * 36e5).toISOString();
const review = (login: string, state: string, h: number) => ({
  author: { login },
  state,
  submittedAt: at(h),
  url: "https://github.com/review",
  commit: { oid: "aaaaaaaaaa" },
});

describe("a request for changes and a later comment", () => {
  const asked = review("anna", "CHANGES_REQUESTED", 1);
  const need = (o: Parameters<typeof pull>[1]) => {
    const s = store(pull("web#2", { author: "me", opinions: [asked], ...o }));
    s.setTeam(["me", "anna", "bruno"]);
    const m = s.model();
    return m.need(m.pull("web#2") as never);
  };
  const comment = (h: number) => ({ reviews: [review("anna", "COMMENTED", h)] });

  test("the comment alone doesn't undo the fix, whichever came first", () => {
    for (const [fix, says] of [
      [2, 3],
      [3, 2],
    ] as const)
      expect(need({ ...comment(says), committed: at(fix) })).toMatchObject({
        verb: "Look again",
        by: ["anna"],
        why: "new commits since the changes were requested",
      });
  });
  test("a thread that she opened after the fix comes first, until it's answered", () => {
    const o = { ...comment(3), committed: at(2) };
    expect(need({ ...o, threads: [{ from: "anna", at: at(3) }] })).toMatchObject({
      act: "fix",
      verb: "Answer",
      why: "1 open comment from anna",
      by: ["me"],
    });
    expect(need({ ...o, threads: [{ from: "anna", last: "me", at: at(4) }] })?.verb).toBe("Look again");
    expect(need({ ...o, threads: [{ from: "anna", at: at(3), resolved: true }] })?.verb).toBe("Look again");
    // She has been asked already, so it's her turn.
    expect(need({ ...o, threads: [{ from: "anna", at: at(3) }], requested: ["anna"] })?.verb).toBe("Look again");
  });
  test("a thread from before the fix may be what it fixes", () => {
    expect(need({ ...comment(2), committed: at(3), threads: [{ from: "anna", at: at(2) }] })?.verb).toBe("Look again");
  });
  test("without a fix, or with a new request after it, there are changes to make", () => {
    expect(need({ ...comment(3), committed: at(0) })?.verb).toBe("Make changes");
    const again = review("anna", "CHANGES_REQUESTED", 3);
    expect(need({ reviews: [again], opinions: [again], committed: at(2) })).toMatchObject({
      verb: "Make changes",
      why: "anna asked for changes",
    });
    // She has asked for changes again, and commented after that.
    expect(need({ ...comment(4), opinions: [again], committed: at(2) })?.verb).toBe("Make changes");
  });
});
