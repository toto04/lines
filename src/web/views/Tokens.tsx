/** Your tokens, on your own page: for widgets, and for agents that aren't on your machine. */
import { motion } from "motion/react";
import { useState } from "react";
import { age } from "../../shared/logic";
import type { Token, TokenKind } from "../../shared/types";
import { ask, send, toast, useModel } from "../state";
import { Flow, flow, Item, Section, Seg } from "../ui/bits";
import { Icon } from "../ui/icons";

const KINDS: Record<TokenKind, { name: string; opens: string; where: string }> = {
  widget: { name: "Widget", opens: "It can only read your counts, what to do next and how the plans go.", where: "/api/widget" },
  agent: { name: "Agent", opens: "It has the tools that Lines gives your agents, and acts as you with them.", where: "/mcp" },
};

/** `look`: reads the list again. */
export function Tokens({ tokens, look }: { tokens: Token[]; look: () => Promise<void> }) {
  const [kind, setKind] = useState<TokenKind>("widget");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  /** Only here, and only until the user has it. */
  const [made, setMade] = useState<{ token: string; kind: TokenKind; name: string } | null>(null);
  const make = async () => {
    setBusy(true);
    const got = await ask<{ token: string }>("tokens", { kind, name: name.trim() });
    if (got) {
      setMade({ token: got.token, kind, name: name.trim() });
      setName("");
    }
    // Also if the answer got lost: the list then says that there is one.
    await look();
    setBusy(false);
  };
  return (
    <Section title="Tokens">
      <p className="soft">For what can’t sign in. Make one for each place, so that you can revoke it alone.</p>
      <div className="way glass card">
        <Flow>
          {made ? (
            <Item key="made" className="made">
              <p>
                <b>The token for “{made.name}”.</b> Copy it now: Lines doesn’t keep it, so you won’t see it again.
              </p>
              <code>{made.token}</code>
              <div className="btns">
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    void navigator.clipboard.writeText(made.token).then(
                      () => toast("Token copied"),
                      () => toast("Copying is blocked here. Select the text instead."),
                    )
                  }
                >
                  <Icon n="copy" />
                  Copy
                </button>
                <button type="button" className="btn" onClick={() => setMade(null)}>
                  I have it
                </button>
              </div>
              <p className="soft">
                It’s the bearer token for{" "}
                <span className="where">
                  {location.origin}
                  {KINDS[made.kind].where}
                </span>
                . If Cloudflare Access is in front of Lines, that needs a service token too.
              </p>
            </Item>
          ) : (
            <Item key="new" className="made">
              <Seg
                label="What the token is for"
                value={kind}
                onChange={setKind}
                options={[
                  ["widget", KINDS.widget.name],
                  ["agent", KINDS.agent.name],
                ]}
              />
              <p>{KINDS[kind].opens}</p>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void make();
                }}
              >
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={60}
                  autoComplete="off"
                  placeholder={kind === "widget" ? "Where it is, like “iPhone”" : "Where it is, like “Work laptop”"}
                  aria-label="Where you use it"
                />
                <button type="submit" className="btn" disabled={busy || !name.trim()}>
                  Make a token
                </button>
              </form>
            </Item>
          )}
        </Flow>
      </div>
      <Flow>
        {tokens.length > 0 && (
          <Item key="all" className="members glass card">
            <Flow>
              {tokens.map((t) => (
                <Row key={t.id} t={t} look={look} />
              ))}
            </Flow>
          </Item>
        )}
      </Flow>
    </Section>
  );
}

function Row({ t, look }: { t: Token; look: () => Promise<void> }) {
  const m = useModel();
  /** Whatever uses it stops working, and the same token never comes back, so it takes two taps. */
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const revoke = async () => {
    setBusy(true);
    if (await send(`tokens/${t.id}/revoke`, undefined, "POST", false)) {
      toast(`The token for “${t.name}” opens nothing any more`);
      await look();
    }
    setBusy(false);
    setSure(false);
  };
  return (
    <motion.div {...flow} className="member">
      <div>
        <b>{t.name}</b> <small className="tag">{KINDS[t.kind].name}</small>
        <small>
          Made {age(t.created, m.now)}, {t.used ? `last used ${age(t.used, m.now)}` : "not used yet"}
        </small>
      </div>
      <div className="btns">
        {sure ? (
          <>
            <button type="button" className="btn" disabled={busy} onClick={() => setSure(false)}>
              Keep
            </button>
            <button type="button" className="btn p a-start" disabled={busy} onClick={() => void revoke()}>
              <Icon n="x" />
              Revoke for good
            </button>
          </>
        ) : (
          <button type="button" className="btn" onClick={() => setSure(true)}>
            Revoke
          </button>
        )}
      </div>
    </motion.div>
  );
}
