/** How Lines and GitHub get along. */
import { type ReactNode, useEffect, useState } from "react";
import { age, plural } from "../../shared/logic";
import type { StatusInfo } from "../../shared/types";
import { useModel } from "../state";
import { Section } from "../ui/bits";
import { Icon } from "../ui/icons";
import { createApp, Reads } from "./Setup";

const Fact = ({ name, bad, children }: { name: string; bad?: boolean; children: ReactNode }) => (
  <div className={bad ? "bad" : undefined}>
    <dt>{name}</dt>
    <dd>{children}</dd>
  </div>
);
const Out = ({ to, children }: { to: string; children: ReactNode }) => (
  <a className="btn" href={to} target="_blank" rel="noopener noreferrer">
    {children}
    <Icon n="out" />
  </a>
);

export function Status() {
  const m = useModel();
  const { at, error } = m.w.sync;
  return (
    <>
      <header className="plain-hero">
        <h1>
          <span>Status</span>
        </h1>
        <p className="soft">
          {m.w.admin ? `How Lines reads ${m.w.org} on GitHub, and what is in the way.` : `Lines reads ${m.w.org} on GitHub every minute.`}
        </p>
      </header>
      {m.w.admin ? (
        // Every read of GitHub gives the page a new time, and then the rest may be different too.
        <Details org={m.w.org} now={m.now} fresh={`${at} ${error}`} />
      ) : (
        <dl className="vitals glass card">
          <Fact name="Last read" bad={!!error}>
            {at ? age(at, m.now) : "Not yet"}
            <small>{error ?? "Everything is fine."}</small>
          </Fact>
        </dl>
      )}
    </>
  );
}

/** Also without a world to look at: whoever has a code from the server sees it when nobody can sign in. */
export function Details({ org, now, fresh }: { org: string; now: number; fresh: string }) {
  const [s, setS] = useState<StatusInfo | null>(null);
  const [failed, setFailed] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: it's the reason to ask again
  useEffect(() => {
    let gone = false;
    // What went wrong on the way back from GitHub is said once, here.
    const setup = fetch("/api/setup", { cache: "no-store", redirect: "manual" }).then(
      (r) => r.json() as Promise<{ problem?: string | null }>,
    );
    setup.then((x) => !gone && x.problem && setProblem(x.problem)).catch(() => {});
    fetch("/api/status", { cache: "no-store", redirect: "manual" })
      .then(async (r) => {
        if (!r.ok) throw new Error();
        const x = (await r.json()) as StatusInfo;
        if (gone) return;
        setS(x);
        setFailed(false);
      })
      .catch(() => !gone && setFailed(true));
    return () => {
      gone = true;
    };
  }, [fresh]);

  const connect = async () => {
    setBusy(true);
    setProblem(await createApp());
    setBusy(false);
  };
  return (
    <>
      {problem && (
        <p className="note warn" role="alert">
          {problem}
        </p>
      )}
      {!s && <p className="empty">{failed ? "Lines doesn’t answer. Try again in a moment." : "Asking GitHub…"}</p>}
      {s && (
        <>
          {s.problems
            .filter((p) => p !== s.read.error)
            .map((p) => (
              <p key={p} className="note warn">
                {p}
              </p>
            ))}
          <dl className="vitals glass card">
            <Fact name="Last read" bad={!!s.read.error}>
              {s.read.at ? age(s.read.at, now) : "Not yet"}
              {s.read.error && <small>{s.read.error}</small>}
            </Fact>
            <Fact name="Last webhook" bad={s.hooks.on && !!s.hooks.problem}>
              {s.hooks.at ? age(s.hooks.at, now) : s.hooks.on ? "None yet" : "Off"}
              <small>{s.hooks.problem ?? (s.hooks.on ? "Changes show up at once." : "Changes show up within a minute.")}</small>
            </Fact>
            <Fact name="Points left this hour" bad={!!s.quota && s.quota.left < 300}>
              {s.quota ? `${s.quota.left.toLocaleString("en")} of ${s.quota.limit.toLocaleString("en")}` : "Unknown"}
              <small>{s.by === "app" ? "Only Lines uses these." : "Everything that uses your GitHub account shares these."}</small>
            </Fact>
            <Fact name="Everything read again">
              {s.read.full ? age(s.read.full, now) : "Not yet"}
              <small>Once a day, to find what was deleted or moved.</small>
            </Fact>
          </dl>
          <Section title="The way into GitHub">
            <div className="way glass card">
              {s.app?.install ? (
                <>
                  <p>
                    {s.by === "app" ? (
                      <>
                        The GitHub App <b>{s.app.name}</b> isn’t installed on {org} any more.
                      </>
                    ) : (
                      <>
                        The GitHub App <b>{s.app.name}</b> is there, but it isn’t installed yet. Until then Lines goes on as before.
                      </>
                    )}
                  </p>
                  <div className="btns">
                    <a className="btn p a-start" href={s.app.install}>
                      Install it on GitHub
                      <Icon n="out" />
                    </a>
                  </div>
                </>
              ) : s.by === "app" && s.app && !s.app.gone ? (
                <>
                  <p>
                    Lines reads with its own GitHub App, <b>{s.app.name}</b>.
                  </p>
                  {s.leftover && (
                    <p className="note">GITHUB_TOKEN isn’t used any more. Take it out of the settings and delete it on GitHub.</p>
                  )}
                  <div className="btns">
                    {s.app.repos && <Out to={s.app.repos}>Choose repos</Out>}
                    <Out to={s.app.settings}>The App on GitHub</Out>
                  </div>
                </>
              ) : (
                <>
                  <p>
                    {s.by === "token"
                      ? "Lines reads with a personal token, GITHUB_TOKEN. "
                      : s.app?.gone
                        ? `Somebody has deleted the GitHub App “${s.app.name}”, so Lines can’t read GitHub. `
                        : "Lines can’t read GitHub yet. "}
                    With a GitHub App of its own it has its own limit, hears about changes at once, and nobody has to renew anything.
                  </p>
                  <Reads />
                  <div className="btns">
                    <button type="button" className="btn p a-start" onClick={connect} disabled={busy}>
                      {s.app ? "Create a new GitHub App" : "Create the GitHub App"}
                      <Icon n="out" />
                    </button>
                  </div>
                  <p className="soft">You have to be signed in to GitHub as an owner of {org}.</p>
                </>
              )}
            </div>
          </Section>
          <Section title={plural(s.repos.read.length, "repo")}>
            <p className="soft">{s.repos.read.join(", ") || "None yet"}</p>
          </Section>
          {s.repos.left.length > 0 && (
            <Section title="Left out">
              <ul className="left glass card">
                {s.repos.left.map((r) => (
                  <li key={r.name}>
                    <b>{r.name}</b>
                    <span>{r.why}</span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </>
      )}
    </>
  );
}
