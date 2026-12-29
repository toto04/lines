/** From an empty Lines to a working one. Also the door for a browser that signs in with a code. */
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import type { SetupState } from "../../shared/types";
import { cx } from "../ui/bits";
import { Icon } from "../ui/icons";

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

const STEPS = ["code", "org", "install", "who"] as const;

export function Setup({ error }: { error?: string }) {
  const [state, setState] = useState<SetupState | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const step = state?.step;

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
    const wrong = step === "code" ? (await tell("code", { code: text })).error : await createApp(state?.org ?? text);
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
  if (step === "code")
    body = (
      <form onSubmit={submit}>
        <h1>Type the code</h1>
        <p>Lines wrote it to its log, so that only somebody with access to the server gets in.</p>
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
          <p>
            Run <code>docker compose logs lines</code> next to <code>compose.yml</code>. Each code works once. For another one, run{" "}
            <code>docker compose exec lines bun run code</code>.
          </p>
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
            "Lines shows what waits for you, so it has to know your GitHub account. It asks GitHub once and keeps only your name."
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
        {problem && (
          <p className="note warn" role="alert">
            {problem}
          </p>
        )}
        {at > 0 && (
          <ol className="stops" aria-label={`Step ${at} of ${STEPS.length - 1}`}>
            {STEPS.slice(1).map((s, i) => (
              <li key={s} className={cx(i + 1 < at && "was", i + 1 === at && "here")} />
            ))}
          </ol>
        )}
      </main>
    </div>
  );
}
