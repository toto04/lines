/** Your own page: this browser, your machine, automatic reviews, your tokens, and for admins who has an account. */
import { motion } from "motion/react";
import { useCallback, useEffect, useState } from "react";
import { age, plural } from "../../shared/logic";
import type { AccountInfo, Member } from "../../shared/types";
import { select, send, signOut, toast, useModel } from "../state";
import { cx, Face, Flow, flow, Section } from "../ui/bits";
import { Icon } from "../ui/icons";
import { Machine } from "./Machine";
import { Reviewer } from "./Reviewer";
import { Reviews } from "./Reviews";
import { Tokens } from "./Tokens";

export function You() {
  const m = useModel();
  const [info, setInfo] = useState<AccountInfo | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const look = useCallback(async () => {
    try {
      const res = await fetch("/api/account", { cache: "no-store", redirect: "manual" });
      if (!res.ok) throw new Error();
      setInfo((await res.json()) as AccountInfo);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  // Whatever happens to an account gives the world a new version. When a token was last used doesn't, so also with the clock.
  // biome-ignore lint/correctness/useExhaustiveDependencies: it's the reason to ask again
  useEffect(() => void look(), [look, m.w.version, m.now]);

  const out = async (everywhere: boolean) => {
    setBusy(true);
    await signOut(everywhere);
    setBusy(false);
  };
  const members = info?.members;
  return (
    <>
      <header className="plain-hero you">
        <h1>
          <Face u={m.w.me} size={58} />
          <span>{m.w.me}</span>
        </h1>
        <p className="soft">
          {m.w.admin ? "You’re an admin: you see all of “Status”, can free to-dos and say who can’t use Lines. " : ""}
          Your agents, questions and notes are only yours. Others see which issue or pull request an agent of yours is on.
        </p>
      </header>
      {!info && <p className="empty">{failed ? "Lines doesn’t answer. Try again in a moment." : "One moment…"}</p>}
      {info && (
        <Section title="This browser">
          <div className="way glass card">
            <p>
              {info.signOut
                ? "You stay signed in for 30 days. When you sign out, the copy that Lines keeps here for when you’re offline is deleted."
                : "Nobody has to sign in here, because LINES_AUTH is off."}
            </p>
            {info.signOut && (
              <div className="btns">
                <button type="button" className="btn" disabled={busy} onClick={() => void out(false)}>
                  Sign out
                </button>
                <button type="button" className="btn" disabled={busy} onClick={() => void out(true)}>
                  Sign out everywhere
                </button>
              </div>
            )}
          </div>
        </Section>
      )}
      {info?.machine && <Machine x={info.machine} look={look} />}
      {info && <Reviews mode={info.reviews} look={look} />}
      {info && <Reviewer who={info.reviewer} look={look} />}
      {info && <Tokens tokens={info.tokens} look={look} />}
      {members && (
        <Section title="Who has an account">
          <p className="soft">Everybody in {m.w.org} on GitHub can sign in. Whoever leaves it loses Lines within an hour.</p>
          <div className="members glass card">
            <Flow>
              {members.map((x) => (
                <Account key={x.id} x={x} />
              ))}
            </Flow>
          </div>
        </Section>
      )}
    </>
  );
}

function Account({ x }: { x: Member }) {
  const m = useModel();
  /** Removing somebody ends what their agents were on, so it takes two taps. */
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const me = x.login === m.w.me;
  const left = x.out ? m.w.tasks.filter((t) => t.state !== "done" && t.assignee === x.login) : [];
  const change = async (p: { admin?: boolean; out?: boolean }, says: string) => {
    setBusy(true);
    if (await send(`members/${x.id}`, p)) toast(says);
    setBusy(false);
    setSure(false);
  };
  return (
    <motion.div {...flow} className={cx("member", x.out && "out")}>
      <Face u={x.login} size={38} />
      <div>
        <b>{x.login}</b> {x.admin && !x.out && <small className="tag">Admin</small>}
        <small>
          {x.out === "left"
            ? `Isn’t in ${m.w.org} any more`
            : x.out === "removed"
              ? "Removed by an admin"
              : me
                ? "That’s you"
                : `Joined ${age(x.created, m.now)}`}
        </small>
        {left.length > 0 && (
          <small className="still">
            Still has {plural(left.length, "to-do")}:{" "}
            {left.map((t) => (
              <button key={t.id} type="button" className="quiet" onClick={() => select(`task:${t.id}`)}>
                {t.title}
              </button>
            ))}
          </small>
        )}
      </div>
      {!me && (
        <div className="btns">
          {x.out === "removed" && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void change({ out: false }, `${x.login} can sign in again`)}
            >
              Let back in
            </button>
          )}
          {!x.out && !sure && (
            <>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() =>
                  void change({ admin: !x.admin }, x.admin ? `${x.login} isn’t an admin any more` : `${x.login} is an admin now`)
                }
              >
                {x.admin ? "Take admin away" : "Make admin"}
              </button>
              <button type="button" className="btn" disabled={busy} onClick={() => setSure(true)}>
                Remove
              </button>
            </>
          )}
          {sure && (
            <>
              <button type="button" className="btn" disabled={busy} onClick={() => setSure(false)}>
                Keep
              </button>
              <button
                type="button"
                className="btn p a-start"
                disabled={busy}
                onClick={() => void change({ out: true }, `${x.login} can’t use Lines any more`)}
              >
                <Icon n="x" />
                Remove and free what their agents were on
              </button>
            </>
          )}
        </div>
      )}
    </motion.div>
  );
}
