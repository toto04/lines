/** The default reviewer, on your own page: whom your machine asks when a pull request of yours is ready. */
import { useState } from "react";
import { send, useModel } from "../state";
import { Face, Section } from "../ui/bits";
import { useDispatcher } from "./Agents";

/** `look`: reads the choice again. */
export function Reviewer({ who, look }: { who: string | null; look: () => Promise<void> }) {
  const m = useModel();
  const link = useDispatcher();
  /** Until the server has it, the page shows what was pressed. */
  const [next, setNext] = useState<{ who: string | null } | null>(null);
  const shown = next ? next.who : who;
  const team = m.w.team.filter((u) => u !== m.w.me);
  const gone = !!shown && !team.includes(shown);
  const choose = async (reviewer: string | null) => {
    if (next || reviewer === who) return;
    setNext({ who: reviewer });
    await send("settings", { reviewer });
    await look();
    setNext(null);
  };
  return (
    <Section title="Default reviewer">
      <div className="way glass card">
        <div className="ask-row choice" role="group" aria-label="Default reviewer">
          {[null, ...(gone ? [shown] : []), ...team].map((u) => (
            <button key={u ?? ""} type="button" className="btn" aria-pressed={shown === u} onClick={() => void choose(u)}>
              {u && <Face u={u} size={22} />}
              {u ?? "Nobody"}
            </button>
          ))}
        </div>
        <p>
          {shown
            ? `When a pull request of yours is ready, your machine asks ${shown} for a review on GitHub, with your account.`
            : "Nobody is asked by itself. You ask somebody with the button on a pull request."}
        </p>
        {shown && (
          <p className="soft">
            Ready means no draft, no conflicts, no failed checks, quiet for two minutes, or twenty while checks or CodeRabbit run, and none
            of your agents still at work on it. It asks once, and only if nobody was asked and nobody has reviewed it. What was open before
            you chose somebody doesn’t count.
          </p>
        )}
        {gone && <p className="note">{shown} isn’t on the team any more, so nobody is asked. Choose somebody else.</p>}
        {shown && !gone && !link.on && <p className="note">Your machine isn’t connected, so nobody is asked until it is.</p>}
        {shown && !gone && link.on && !m.w.dispatcher.firstReview && (
          <p className="note">Your machine has a version of lines-box that can’t do this yet. Update it, and it starts asking.</p>
        )}
      </div>
    </Section>
  );
}
