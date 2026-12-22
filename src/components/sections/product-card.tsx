import type { AgentProject, Product } from "@/shared/profile";
import { Tag } from "../ui";
import { SourceLink } from "./source-link";

/**
 * One of Alberto's products in the projects section, styled like an agent
 * card. It links to the product's public site and to the cards of its agents.
 */
export function ProductCard({
  product: p,
  agents,
}: {
  product: Product;
  /** The agent projects that belong to it. */
  agents: AgentProject[];
}) {
  const headingId = `product-${p.slug}`;
  return (
    <article
      aria-labelledby={headingId}
      className="retro-shadow relative flex flex-col rounded-md border border-border bg-bg-dark p-5 transition-all hover:-translate-y-1 hover:border-blue"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h3 id={headingId} className="font-bold text-fg">
          <span className="text-comment">./</span>
          {p.name}
        </h3>
        <span className="shrink-0 rounded border border-magenta px-2 py-0.5 text-xs text-magenta">
          {p.stage.toLowerCase()}
        </span>
      </div>
      <p className="mt-1 text-xs text-comment">{p.kind}</p>
      <p className="mt-3 font-sans text-sm leading-relaxed">{p.description}</p>
      <ul className="mt-3 flex-1 space-y-2 border-l-2 border-green pl-3 font-sans text-sm leading-relaxed text-fg">
        {p.highlights.map((h) => (
          <li key={h}>{h}</li>
        ))}
      </ul>
      <div className="mt-4 flex flex-wrap gap-2">
        {p.stack.map((t) => (
          <Tag key={t}>{t}</Tag>
        ))}
      </div>
      <p className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        <SourceLink source={{ label: new URL(p.url).host, href: p.url }} />
        {agents.map((a) => (
          <SourceLink key={a.slug} source={{ label: a.name, href: `#agent-${a.slug}` }} />
        ))}
      </p>
    </article>
  );
}
