/** Automatic reviews, on your own page: which first reviews your agents start without a click. */
import { useState } from "react";
import { listed } from "../../shared/logic";
import type { AutoReviews } from "../../shared/types";
import { send, useModel } from "../state";
import { Section, Seg } from "../ui/bits";
import { useDispatcher } from "./Agents";

const SAYS: Record<AutoReviews, string> = {
  off: "Nothing starts by itself. You send an agent with the button on a pull request.",
  asked: "When somebody asks you by name for a review, your agent starts as soon as the pull request is ready.",
  team: "Your agent reviews each pull request by the rest of the team as soon as it’s ready. Everybody who chooses this sends an agent to the same pull request.",
};

/** `look`: reads the choice again. */
export function Reviews({ mode, look }: { mode: AutoReviews; look: () => Promise<void> }) {
  const link = useDispatcher();
  /** Until the server has it, the page shows what was pressed. */
  const [next, setNext] = useState<AutoReviews | null>(null);
  const shown = next ?? mode;
  const m = useModel();
  const missing = m.reviewsNotHere(shown);
  const choose = async (reviews: AutoReviews) => {
    if (next || reviews === mode) return;
    setNext(reviews);
    await send("settings", { reviews });
    await look();
    setNext(null);
  };
  return (
    <Section title="Automatic reviews">
      <div className="way glass card">
        <Seg
          label="Automatic reviews"
          value={shown}
          onChange={(v) => void choose(v)}
          options={[
            ["off", "Off"],
            ["asked", "When I’m asked"],
            ["team", "Every pull request"],
          ]}
        />
        <p>{SAYS[shown]}</p>
        {shown !== "off" && (
          <p className="soft">
            Ready means no draft, no conflicts, no failed checks, and quiet for two minutes, or twenty while checks or CodeRabbit run. What
            was ready before you chose this doesn’t count, and neither do forks, bots and people outside the team. At most three of your
            agents review at once.
          </p>
        )}
        {shown !== "off" && !link.on && <p className="note">Your machine isn’t connected, so these reviews wait until it is.</p>}
        {missing.length > 0 && (
          <p className="note">
            Nothing starts in <b>{listed(missing)}</b> yet, because {missing.length > 1 ? "they aren’t" : "it isn’t"} on {m.w.box}. Clone{" "}
            {missing.length > 1 ? "them there and add the folders as projects" : "it there and add the folder as a project"} in T3 Code.
            Lines sees it within a few minutes.
          </p>
        )}
      </div>
    </Section>
  );
}
