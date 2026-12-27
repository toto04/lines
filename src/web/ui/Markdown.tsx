/** Loaded on demand by `Md`: the parser is large, and most screens have no text by an agent. */
import type { ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Model } from "../../shared/logic";
import { type Org, perOrg } from "../../shared/org";
import { select, useModel } from "../state";
import { cx } from "./bits";

interface Node {
  type: string;
  value?: string;
  url?: string;
  children?: Node[];
}
const REF = perOrg((org) => new RegExp(String.raw`(?<![\w/#.-])(?:${org.pattern}/)?([A-Za-z][\w.-]*#\d+)\b`, "gi"));

/** Turns `repo#12` into a link when Lines knows it, and keeps line breaks like GitHub's comments do. */
const refs = (m: Model) => () => (tree: Node) => {
  const text = (value: string): Node[] =>
    value.split("\n").flatMap((line, i): Node[] => {
      const out: Node[] = i ? [{ type: "break" }] : [];
      let at = 0;
      for (const x of line.matchAll(REF(m.org))) {
        const k = x[1] as string;
        if (!m.byKey.has(k)) continue;
        out.push(
          { type: "text", value: line.slice(at, x.index) },
          { type: "link", url: `#now/${encodeURIComponent(k)}`, children: [{ type: "text", value: k }] },
        );
        at = x.index + x[0].length;
      }
      out.push({ type: "text", value: line.slice(at) });
      return out;
    });
  const walk = (n: Node) => {
    if (!n.children || n.type === "link") return;
    n.children = n.children.flatMap((c) => {
      if (c.type === "text") return text(c.value ?? "");
      walk(c);
      return [c];
    });
  };
  walk(tree);
};

/** Agents write these addresses, and a broken one must not take the page down. */
function keyIn(org: Org, href: string) {
  if (!href.startsWith("#now/")) return org.thing(href);
  try {
    return decodeURIComponent(href.slice(5));
  } catch {
    return null;
  }
}

function Link({ href = "", children }: { href?: string; children?: ReactNode }) {
  const m = useModel();
  const inside = keyIn(m.org, href);
  const known = inside && m.byKey.has(inside);
  return (
    <a
      href={known ? `#now/${encodeURIComponent(inside)}` : href}
      className={cx(known ? "inside" : "outside")}
      title={known ? m.title(inside) : href}
      {...(known ? {} : { target: "_blank", rel: "noopener noreferrer" })}
      onClick={(e) => {
        e.stopPropagation();
        // With a modifier key the browser opens it in a new tab, as for any link.
        if (!known || e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        select(inside);
      }}
    >
      {/* A bare address says less than the name of the thing. */}
      {known && children === href ? inside : children}
    </a>
  );
}

/** HTML stays text, and pictures become links: agents write this, partly from what they read on public pages. */
export default function Markdown({ text }: { text: string }) {
  const m = useModel();
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, refs(m)]}
      components={{
        a: ({ href, children }) => <Link href={href}>{children}</Link>,
        img: ({ src, alt }) => <Link href={typeof src === "string" ? src : ""}>{alt || "Picture"}</Link>,
        table: ({ children }) => (
          <div className="scroll">
            <table>{children}</table>
          </div>
        ),
      }}
    >
      {text}
    </ReactMarkdown>
  );
}
