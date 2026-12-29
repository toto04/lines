import { motion } from "motion/react";
import { DEPENDABOT, plural } from "../../shared/logic";
import { select, useModel } from "../state";
import { Face, Flow, flow, Go, Mini, planStyle } from "../ui/bits";

export function People() {
  const m = useModel();
  const week = new Date(m.now - 7 * 864e5).toISOString();
  const mine = m.duties(m.w.me).todo;
  const doing = m.w.tasks.flatMap((t) => (t.state !== "done" && t.assignee) || []);
  const names = [...new Set([...m.pulls.flatMap((p) => [p.author, ...p.requested]), ...doing])].filter(
    (u) => u !== DEPENDABOT && u !== "ghost",
  );
  const rows = names
    .map((u) => {
      const d = m.duties(u);
      const own = m.pulls.filter((p) => p.author === u);
      const merged = own.filter((p) => p.merged && p.merged > week);
      const c = new Map<string, number>();
      for (const p of merged) c.set(p.plan, (c.get(p.plan) ?? 0) + 1);
      return {
        u,
        merged,
        open: own.filter((p) => p.state === "open").length,
        plans: [...c].sort((a, b) => b[1] - a[1]),
        d,
        // Theirs, but somebody has to answer or something has to be merged first.
        still: [...d.wait, ...d.later].filter((x) => m.task(x.key)).length,
        owe: u === m.w.me ? [] : mine.filter((t) => m.byKey.get(t.key)?.author === u),
      };
    })
    .filter((x) => x.merged.length + x.open + x.d.todo.length + x.still)
    .sort((a, b) => b.merged.length - a.merged.length || b.open - a.open);
  return (
    <>
      <header className="plain-hero">
        <h1>
          <span>Who is on what</span>
        </h1>
        <p className="soft">The ring shows where each person’s merges went this week. Below it, what they have to do now.</p>
      </header>
      <div className="persons">
        <Flow>
          {rows.map((x) => {
            let at = 0;
            const wheel = x.plans.map(([p, n]) => {
              const a = at;
              at += (n / x.merged.length) * 100;
              return `var(--${m.plans.get(p)?.color ?? "stream"}) ${a + 1}% ${at - 1}%, transparent ${at - 1}% ${at + 1}%`;
            });
            const parked = x.d.parked.length;
            const rest = [
              x.d.todo.length > 4 && `and ${x.d.todo.length - 4} more`,
              x.still > 0 && `${plural(x.still, "to-do")} waiting for an answer or a merge`,
              !x.d.todo.length && !x.owe.length && parked > 0 && plural(parked, "parked PR"),
            ].filter(Boolean);
            if (!rest.length && !x.d.todo.length && !x.owe.length) rest.push("Nothing to do right now");
            return (
              <motion.article
                key={x.u}
                {...flow}
                className="person glass card"
                data-key={`person:${x.u}`}
                onClick={() => select(`person:${x.u}`)}
              >
                <header>
                  <span className="wheel" style={{ background: wheel.length ? `conic-gradient(${wheel.join(",")})` : "var(--rule)" }}>
                    <Face u={x.u} size={58} />
                  </span>
                  <span>
                    <b>{x.u}</b>
                    <small>
                      {x.merged.length} merged, {x.open} open
                    </small>
                  </span>
                </header>
                {x.plans.length > 0 && (
                  <div className="tags">
                    {x.plans.slice(0, 4).map(([p, n]) => (
                      <Go key={p} k={`plan:${p}`}>
                        <i style={planStyle(m.plans.get(p))} />
                        {m.plans.get(p)?.name} <b>{n}</b>
                      </Go>
                    ))}
                  </div>
                )}
                {x.owe.length > 0 && (
                  <div className="owe">
                    <small>Waits on you</small>
                    {x.owe.map((t) => (
                      <Mini key={t.key} k={t.key} act={t.act} />
                    ))}
                  </div>
                )}
                <div>
                  {x.d.todo.slice(0, 4).map((t) => (
                    <Mini key={t.key} k={t.key} act={t.act} />
                  ))}
                  {rest.length > 0 && <span className="soft">{rest.join(", ")}</span>}
                </div>
              </motion.article>
            );
          })}
        </Flow>
      </div>
    </>
  );
}
