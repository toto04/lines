/** Connects a machine: one command with a code, until the machine is there. */
import { useState } from "react";
import { boxCommand } from "../../shared/box";
import { atStart } from "../../shared/org";
import type { LinkCode } from "../../shared/types";
import { ask, useModel } from "../state";
import { Copy, countdown, useNow } from "../ui/bits";
import { Icon } from "../ui/icons";

/** `was`: when the machine before was linked. Once that is something else, there is a new one. */
type Way = LinkCode & { was: string | null };

export function useConnect() {
  const { since = null, at } = useModel().w.dispatcher;
  const [way, setWay] = useState<Way | null>(null);
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    const got = await ask<LinkCode>("box/code", undefined);
    if (got) setWay({ ...got, was: since });
    setBusy(false);
  };
  /** It has used the code. That comes before the checks, so it may not work yet. */
  const linked = !!way && !!since && since !== way.was;
  return { way, busy, start: () => void start(), close: () => setWay(null), linked, there: linked && !!at };
}

/** What is in the card, once there is a `way`. */
export function Connect({ c }: { c: ReturnType<typeof useConnect> }) {
  const m = useModel();
  const now = useNow(1000);
  if (!c.way) return null;
  const left = +new Date(c.way.until) > now;
  const close = (
    <button type="button" className="btn" onClick={c.close}>
      Close
    </button>
  );
  return (
    <>
      {c.there ? (
        <div className="made" role="status">
          <p>
            <b>{atStart(m.w.box)} is connected.</b> Your agents work there from now on.
          </p>
          <div className="btns">{close}</div>
        </div>
      ) : c.linked ? (
        <div className="made" role="status">
          <p>
            <b>{atStart(m.w.box)} has used the code, and is getting ready.</b> If something is missing there, the terminal says what to do.
            The same command goes on from there, without a new code.
          </p>
          <div className="btns">{close}</div>
        </div>
      ) : left ? (
        <div className="made">
          <p>
            <b>Run this on the machine where your agents should work.</b> It needs Node 22 or newer, T3 Code, and{" "}
            <span className="where">gh</span> signed in as {m.w.me}.
          </p>
          <Command text={boxCommand(location.origin, c.way.version, "link", c.way.code)} />
          <p className="soft">
            The code works once, for another {countdown(c.way.until, now)}.
            {m.machine && ` The machine takes the place of ${m.w.box}, and asks you before it does.`}
          </p>
          {c.way.access && (
            <p>Cloudflare Access is in front of Lines and lets no new machine through, so this only works once it’s gone.</p>
          )}
          <p className="soft">Whoever runs this Lines can give work to the agents there. Only connect a machine if you trust them.</p>
          <div className="btns">{close}</div>
        </div>
      ) : (
        <div className="made">
          <p>
            <b>This code is too old.</b> It only worked for ten minutes.
          </p>
          <div className="btns">
            <button type="button" className="btn p a-agent" disabled={c.busy} onClick={c.start}>
              <Icon n="plus" />
              New code
            </button>
            {close}
          </div>
        </div>
      )}
    </>
  );
}

export function Command({ text }: { text: string }) {
  return (
    <>
      <code>{text}</code>
      <Copy text={text} what="Command" />
    </>
  );
}
