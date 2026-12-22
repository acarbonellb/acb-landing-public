import type { AgentProject, Product } from "@/shared/profile";
import { ExternalLink, Tag } from "../ui";
import { SourceLink } from "./source-link";

/**
 * One of Alberto's products in the projects section, styled like an agent
 * card. The whole card is a link to the product's public site, the only
 * place off the page it links to; under it, links to its agents' cards.
 */
export function ProductCard({
  product: p,
  agentProjects,
}: {
  product: Product;
  /** The agent projects that belong to it. */
  agentProjects: AgentProject[];
}) {
  const headingId = `product-${p.slug}`;
  return (
    <article
      aria-labelledby={headingId}
      className="group retro-shadow relative flex flex-col rounded-md border border-border bg-bg-dark p-5 transition-all hover:-translate-y-1 hover:border-blue"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h3 id={headingId} className="font-bold text-fg">
          <ExternalLink href={p.url} className="after:absolute after:inset-0 after:content-['']">
            <span className="text-comment">./</span>
            {p.name}
          </ExternalLink>
        </h3>
        <div className="flex shrink-0 items-center gap-2">
          <span className="rounded border border-magenta px-2 py-0.5 text-xs text-magenta lowercase">
            {p.stage}
          </span>
          <span aria-hidden className="text-comment transition-colors group-hover:text-blue">
            ↗
          </span>
        </div>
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
      {agentProjects.length > 0 && (
        // Above the card's stretched link, so each stays clickable.
        <p className="relative z-10 mt-4 flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {agentProjects.map((a) => (
            <SourceLink key={a.slug} source={{ label: a.name, href: `#agent-${a.slug}` }} />
          ))}
        </p>
      )}
    </article>
  );
}
