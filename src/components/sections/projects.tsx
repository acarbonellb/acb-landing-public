import type { AgentProject, Practice, Product } from "@/shared/profile";
import { Section } from "../ui";
import { AgentCard } from "./agent-card";
import { Practices } from "./practices";
import { ProductCard } from "./product-card";

export function Projects({
  products,
  agentProjects,
  practices,
}: {
  products: Product[];
  agentProjects: AgentProject[];
  practices: Practice[];
}) {
  return (
    <Section id="projects">
      <div className="grid gap-5 sm:grid-cols-2">
        {products.map((p) => (
          <ProductCard
            key={p.slug}
            product={p}
            agentProjects={agentProjects.filter((a) => a.product === p.slug)}
          />
        ))}
        {agentProjects.map((a) => (
          <AgentCard key={a.slug} agent={a} />
        ))}
      </div>
      <Practices practices={practices} />
    </Section>
  );
}
