/** The door: where people sign in, and how an empty Lines becomes a working one. */
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import type { AccountInfo, SetupState } from "../../shared/types";
import { signIn, signOut, useUI } from "../state";
import { cx } from "../ui/bits";
import { Icon } from "../ui/icons";
import { Details } from "./Status";

/** Sends something to the setup and returns what went wrong, if it did. */
export async function tell<T>(path: string, body: unknown): Promise<{ data?: T; error?: string }> {
  try {
    const res = await fetch(`/api/setup/${path}`, {
      method: "POST",
      headers: { "x-lines": "1", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
    return res.ok && data ? { data } : { error: data?.error ?? "That didn’t work. Try again." };
  } catch {
    return { error: "No connection to Lines. Try again." };
  }
}
/** GitHub takes the description of the App only from a form in the browser of an owner. Leaves the page if it works. */
export async function createApp(org?: string): Promise<string | undefined> {
  const { data, error } = await tell<{ action: string; manifest: string }>("app", { org });
  if (!data) return error;
  const form = document.createElement("form");
  form.method = "post";
  form.action = data.action;
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = data.manifest;
  form.append(field);
  document.body.append(form);
  form.submit();
  return undefined;
}

export const Reads = () => (
  <ul className="reads">
    <li>
      <Icon n="done" />
      <span>
        <b>It reads</b> issues, pull requests, reviews, checks and who is a member
      </span>
    </li>
    <li>
      <Icon n="x" />
      <span>
        <b>It can’t</b> read code, or write anything
      </span>
    </li>
  </ul>
);

/** Why GitHub sent somebody back without getting in. The address only names it. */
const NO: Record<string, string> = {
  old: "That took too long, or it began in another browser. Try again.",
  member:
    "That GitHub account isn’t a member of the organization. Ask one of its owners to add you, or switch to another account on GitHub.",
  removed: "An admin has removed that account from Lines.",
  github: "GitHub didn’t say who you are. Try again in a moment.",
};
/** Read once. After a reload it would be old news. */
function whyNot(): string | null {
  const why = new URLSearchParams(location.search).get("sign-in");
  if (why === null) return null;
  history.replaceState(null, "", location.pathname + location.hash);
  return NO[why] ?? null;
}

/** The page can't start, and what is there to leave it is on the page. */
function Leave() {
  const me = useUI((s) => s.model?.w.me);
  const [can, setCan] = useState(false);
  useEffect(() => {
    fetch("/api/account", { cache: "no-store", redirect: "manual" })
      .then(async (res) => res.ok && setCan(((await res.json()) as AccountInfo).signOut))
      .catch(() => {});
  }, []);
  if (!can || !me) return null;
  return (
    <div className="btns">
      <button type="button" className="btn" onClick={() => void signOut()}>
        Sign out {me}
      </button>
    </div>
  );
}

const STEPS = ["code", "org", "install", "who"] as const;

export function Setup({ error }: { error?: string }) {
  const [state, setState] = useState<SetupState | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const world = useUI((s) => s.model?.w);
  /** They can't sign in, and have a code from the server. */
  const [byCode, setByCode] = useState(false);
  const [no, setNo] = useState<string | null>(null);
  const step = byCode && state?.step === "sign-in" && !state.opened ? "code" : state?.step;
  useEffect(() => setNo(whyNot()), []);

  const look = useCallback(async () => {
    try {
      const res = await fetch("/api/setup", { cache: "no-store", redirect: "manual" });
      const s = (await res.json()) as SetupState & { error?: string };
      if (!res.ok) return setProblem(s.error ?? "Lines doesn’t answer. Try again in a moment.");
      setState(s);
      setProblem(s.problem);
    } catch {
      setProblem("No connection to Lines. This page tries again by itself.");
    }
  }, []);
  useEffect(() => void look(), [look]);
  // An owner may have to approve the App first, or somebody deletes it, and that can happen in another browser.
  useEffect(() => {
    if (step && step !== "install") return;
    const t = setInterval(() => !document.hidden && void look(), 5000);
    return () => clearInterval(t);
  }, [step, look]);
  // Set up in the meantime: the page can start. With an error, it has started already and GitHub is the one that's stuck.
  useEffect(() => {
    if (step === "done" && !error) location.reload();
  }, [step, error]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setProblem(null);
    setNo(null);
    const wrong =
      step === "sign-in"
        ? await signIn()
        : step === "code"
          ? (await tell("code", { code: text })).error
          : await createApp(state?.org ?? text);
    if (wrong) {
      setProblem(wrong);
      setBusy(false);
    } else if (step === "code") {
      // Whatever is behind the door, the page starts with it from the beginning.
      location.reload();
    }
  }

  const at = STEPS.indexOf(step as (typeof STEPS)[number]);
  let body: ReactNode = null;
  if (step === "sign-in")
    body = (
      <form onSubmit={submit}>
        <h1>Sign in</h1>
        <p>
          Lines asks GitHub who you are and if you’re in the organization. It remembers your name there, and gets no access to your account.
        </p>
        <button type="submit" className="btn p a-start" disabled={busy}>
          Sign in with GitHub
          <Icon n="out" />
        </button>
        {!state?.opened && (
          <details>
            <summary>Nobody can sign in?</summary>
            <p>
              Whoever runs the server can find out why with a code from it.{" "}
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  setNo(null);
                  setByCode(true);
                }}
              >
                Type the code
              </button>
            </p>
          </details>
        )}
      </form>
    );
  else if (step === "code")
    body = (
      <form onSubmit={submit}>
        <h1>Type the code</h1>
        <p>
          {byCode
            ? "It comes from the server, and opens the setup and “Status”. If you sign in after that, you’re an admin."
            : "Lines wrote it to its log, so that only somebody with access to the server gets in."}
        </p>
        <label>
          <span>Code</span>
          <input
            className="code"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="XXXX-XXXX-XXXX"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            required
          />
        </label>
        <button type="submit" className="btn p a-start" disabled={busy}>
          Go on
        </button>
        <details>
          <summary>Where is it?</summary>
          {byCode ? (
            <p>
              Run <code>docker compose exec lines bun run code</code> next to <code>compose.yml</code>. Each code works once.
            </p>
          ) : (
            <p>
              Run <code>docker compose logs lines</code> next to <code>compose.yml</code>. Each code works once. For another one, run{" "}
              <code>docker compose exec lines bun run code</code>.
            </p>
          )}
        </details>
      </form>
    );
  else if (step === "org")
    body = (
      <form onSubmit={submit}>
        <h1>Connect GitHub</h1>
        <p>Lines makes a GitHub App for your organization. You only confirm it, and choose the repos.</p>
        {state?.org ? (
          <p className="org">
            github.com/<b>{state.org}</b>
          </p>
        ) : (
          <label>
            <span>Your organization on GitHub</span>
            <span className="prefix">
              <i>github.com/</i>
              <input
                value={text}
                onChange={(e) => setText(e.target.value.replace(/^(https?:\/\/)?github\.com\//i, ""))}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
              />
            </span>
          </label>
        )}
        <Reads />
        <button type="submit" className="btn p a-start" disabled={busy}>
          Create the GitHub App
          <Icon n="out" />
        </button>
        <p className="soft">You have to be signed in to GitHub as an owner of the organization.</p>
      </form>
    );
  else if (step === "install" || step === "who")
    body = (
      <div>
        <h1>{step === "install" ? "Choose the repos" : "Who are you?"}</h1>
        <p>
          {step === "install" ? (
            <>
              “{state?.app?.name}” is there. Install it on {state?.org} and choose what Lines may read. Private repos are left out either
              way.
            </>
          ) : (
            "Lines shows what waits for you, so it has to know your GitHub account. You get the first account here, and you’re an admin."
          )}
        </p>
        <a className="btn p a-start" href={state?.app?.url}>
          {step === "install" ? "Install it on GitHub" : "Ask GitHub"}
          <Icon n="out" />
        </a>
        {step === "install" && (
          <details>
            <summary>The wrong organization?</summary>
            <p>
              <a href={state?.app?.settings} target="_blank" rel="noopener noreferrer">
                Delete the App on GitHub
              </a>{" "}
              (under Advanced). This page then starts again.
            </p>
          </details>
        )}
      </div>
    );
  else if (step === "done" && error)
    body = (
      <div>
        <h1>Can’t read GitHub</h1>
        <p>{error}</p>
        <p className="soft">Lines tries again every minute, and this page goes on by itself.</p>
      </div>
    );
  return (
    <div className="setup">
      <main className="glass card" aria-busy={busy}>
        <svg viewBox="0 0 220 70" aria-hidden="true">
          <path className="r1" d="M0 18H70l36 36H220" />
          <path className="r2" d="M0 54H70l36-36H220" />
          <circle cx="88" cy="36" r="13" />
        </svg>
        {body}
        {(problem ?? no) && (
          <p className="note warn" role="alert">
            {problem ?? no}
          </p>
        )}
        {error && <Leave />}
        {at > 0 && (
          <ol className="stops" aria-label={`Step ${at} of ${STEPS.length - 1}`}>
            {STEPS.slice(1).map((s, i) => (
              <li key={s} className={cx(i + 1 < at && "was", i + 1 === at && "here")} />
            ))}
          </ol>
        )}
      </main>
      {step === "done" && error && world?.admin && (
        <section className="view" aria-label="Status">
          <Details org={world.org} now={Date.now()} fresh={error} />
        </section>
      )}
      {step === "sign-in" && state?.opened && (
        <section className="view" aria-label="Status">
          <Details org={state.org ?? "the organization"} now={Date.now()} fresh="" />
        </section>
      )}
    </div>
  );
}
