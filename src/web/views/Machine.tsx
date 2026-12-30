/** The machine with your agents, on your own page. */
import { useState } from "react";
import { age } from "../../shared/logic";
import { atStart, MACHINE } from "../../shared/org";
import type { AccountInfo } from "../../shared/types";
import { send, toast, useModel } from "../state";
import { Flow, Item, Section } from "../ui/bits";
import { Icon } from "../ui/icons";
import { useDispatcher } from "./Agents";
import { Connect, useConnect } from "./Connect";

/** `look`: reads the page again. */
export function Machine({ x, look }: { x: NonNullable<AccountInfo["machine"]>; look: () => Promise<void> }) {
  const m = useModel();
  const link = useDispatcher();
  const connect = useConnect();
  /** It ends what the agents are on, so it takes two taps. */
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  /** The name that is being typed. null: none is. */
  const [draft, setDraft] = useState<string | null>(null);
  const name = x.name ?? MACHINE;
  const disconnect = async () => {
    setBusy(true);
    if (await send("box/disconnect", { since: x.since }, "POST", false)) {
      toast(`${atStart(name)} isn’t connected any more`);
      await look();
    }
    setBusy(false);
    setSure(false);
  };
  const rename = async (to: string) => {
    setBusy(true);
    if (await send("box/name", { name: to })) {
      await look();
      toast(to ? `Lines calls it ${to} now` : "It has its own name again");
      setDraft(null);
    }
    setBusy(false);
  };
  return (
    <Section title="Your machine">
      <div className="members glass card">
        <div className="member">
          <div>
            {draft === null ? (
              <b>{atStart(name)}</b>
            ) : (
              <form
                className="rename"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (draft.trim() === (x.name ?? "")) setDraft(null);
                  else void rename(draft.trim());
                }}
              >
                <input
                  // biome-ignore lint/a11y/noAutofocus: it replaces the button that was pressed
                  autoFocus
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => e.key === "Escape" && setDraft(null)}
                  maxLength={40}
                  autoComplete="off"
                  placeholder="Empty: what it calls itself"
                  aria-label="What Lines calls your machine"
                />
                <div className="btns">
                  <button type="button" className="btn" disabled={busy} onClick={() => setDraft(null)}>
                    Cancel
                  </button>
                  <button type="submit" className="btn" disabled={busy}>
                    Save
                  </button>
                </div>
              </form>
            )}
            <small>
              {link.on ? "Connected" : x.at ? `Not connected since ${age(x.at, m.now)}` : "It hasn’t asked for work yet"}
              {x.since
                ? `, linked ${age(x.since, m.now)}`
                : ". It uses the token in the settings of Lines, so it can only be disconnected there."}
            </small>
            {sure && (
              <small className="still">
                What your agents are on is cancelled. Lines can’t reach the machine after this, so an agent that is working there goes on
                until you stop it in T3 Code.
              </small>
            )}
          </div>
          {draft === null && (
            <div className="btns">
              {!sure && (
                <button type="button" className="btn" onClick={() => setDraft(x.name ?? "")}>
                  Rename
                </button>
              )}
              {!connect.way && !sure && (
                <button type="button" className="btn" disabled={connect.busy} onClick={connect.start}>
                  Connect another
                </button>
              )}
              {!x.since ? null : sure ? (
                <>
                  <button type="button" className="btn" disabled={busy} onClick={() => setSure(false)}>
                    Keep
                  </button>
                  <button type="button" className="btn p a-start" disabled={busy} onClick={() => void disconnect()}>
                    <Icon n="x" />
                    Disconnect and cancel
                  </button>
                </>
              ) : (
                <button type="button" className="btn" onClick={() => setSure(true)}>
                  Disconnect
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      <Flow>
        {connect.way && (
          <Item key="connect" className="way glass card connect">
            <Connect c={connect} />
          </Item>
        )}
      </Flow>
    </Section>
  );
}
