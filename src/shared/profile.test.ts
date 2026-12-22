import { describe, expect, it } from "vitest";
import * as content from "./profile";
import {
  practices,
  agentProjects,
  education,
  experience,
  languages,
  products,
  profile,
  skillGroups,
} from "./profile";

// Expected values are literals from the owner's CV.

describe("content module", () => {
  it("holds no lorem ipsum placeholder text", () => {
    expect(JSON.stringify(content)).not.toMatch(/lorem|ipsum|dolor sit/i);
  });

  it("describes Alberto with the CV title, location and links", () => {
    expect(profile.name).toBe("Alberto Carbonell");
    expect(profile.title).toBe("AI Product Engineer");
    expect(profile.tagline).toBe(
      "Product Engineer with 10+ years shipping production software in Node.js and TypeScript.",
    );
    expect(profile.summary).toHaveLength(1);
    expect(profile.summary[0]).toMatch(/^Full-stack engineer with 10\+ years .* recorded evals\.$/);
    expect(profile.location).toBe("Spain · Remote");
    expect(profile.links).toEqual({
      github: "https://github.com/acarbonellb",
      linkedin: "https://www.linkedin.com/in/albertocarbonell/",
    });
  });

  it("lists the two agents, each with an accurate status", () => {
    expect(agentProjects.map((a) => [a.name, a.status])).toEqual([
      ["Fraud Detection Agent", "deployed"],
      ["Portfolio Agent", "personal-project"],
    ]);
  });

  it("presents Satella and Mesero as products, linked only to their public sites", () => {
    expect(products.map((p) => [p.name, p.kind, p.stage, p.url])).toEqual([
      ["Satella", "Online event ticketing platform", "Launch stage", "https://satellatickets.com"],
      ["Mesero", "Restaurant ordering SaaS", "In production", "https://meseroapp.com"],
    ]);
    expect(products[0].description).toBe(
      "Organizers publish events and sell tickets, with an organizer panel, QR ticket scanning and admin review of new events and organizers, backed by its own fraud detection agent. In its launch stage.",
    );
    expect(products[1].description).toBe(
      "Multi-tenant SaaS for bars and restaurants, in production: table orders, kitchen and online orders. The product is complete and the user base is still small, with one restaurant so far. They use it every day and run all their sales through it, though.",
    );
    for (const product of products) expect(product.highlights).toHaveLength(3);
    // No launch date, no repository.
    expect(JSON.stringify(products)).not.toMatch(/\b20\d\d\b|github\.com/);
  });

  it("puts the fraud agent under Satella, and every agent's product exists", () => {
    const fraud = agentProjects.find((a) => a.slug === "fraud-detection-agent");
    expect([fraud?.product, fraud?.context]).toEqual(["satella", "Satella"]);
    const slugs = products.map((p) => p.slug);
    for (const agent of agentProjects) {
      if (agent.product) expect(slugs).toContain(agent.product);
    }
  });

  it("describes the fraud agent and its measured result with the approved copy", () => {
    const fraud = agentProjects.find((a) => a.slug === "fraud-detection-agent");
    expect(fraud?.description).toBe(
      'An AI agent with graded autonomy that reviews newly published events and organizers and leaves an "approve / reject / hold" recommendation, with its reasons, for a human admin. Designed the approval policy as code, not prompt, so the agent approves on its own only when deterministic checks have verified the evidence.',
    );
    expect(fraud?.result).toBe(
      "Offline evals, 92 cases (62 reference, 30 modelled on real events): on a local 9B model, approved fraud fell from 54% to 8% across iterations, and fraud approved without a human from 27% to 0%. Each failure becomes a new regression case.",
    );
    expect(fraud?.resultDetail).toBe(
      "Claude Haiku 5.5, the deployed model, on the reference set: 92% accuracy vs 68%, 0% of fraud approved vs 8%, fewer cases escalated to a human (60% vs 76%), about $0.002 per review. Haiku: mean of 3 runs; local model: 1 run.",
    );
  });

  it("links the portfolio agent to its chat, its source and its eval report", () => {
    const repo = "https://github.com/acarbonellb/acb-landing-public";
    const portfolio = agentProjects.find((a) => a.slug === "portfolio-agent");
    expect(portfolio?.href).toBe("#agent");
    expect(portfolio?.resultDetail).toBe("Real failures become new regression cases.");
    expect(portfolio?.links).toEqual([
      { label: "source", href: `${repo}/tree/main/agent` },
      { label: "eval report", href: `${repo}/blob/main/agent/evals/report.md` },
    ]);
  });

  it("claims no co-founding and no order blocking for the agents", () => {
    expect(JSON.stringify(agentProjects)).not.toMatch(/found(?:ed|er)|purchases|orders/i);
  });

  it("says how Alberto runs agents, each practice backed by this public repo or the page", () => {
    const repo = "https://github.com/acarbonellb/acb-landing-public";
    expect(practices).toEqual([
      {
        title: "Offline evals before shipping",
        text: "This site's agent records its eval cases against a real model and replays them in CI, with no model or network: a stale recording or an off-topic leak fails the build.",
        sources: [
          {
            label: "ADR 0001",
            href: `${repo}/blob/main/docs/adr/0001-agent-evals-record-replay.md`,
          },
        ],
      },
      {
        title: "Graded autonomy, a human in the loop",
        text: "The fraud detection agent recommends and a human admin decides; it approves on its own only on evidence verified in code.",
        sources: [{ label: "Fraud Detection Agent", href: "#agent-fraud-detection-agent" }],
      },
      {
        title: "Cost and limits tracked",
        text: "A token budget per request, per-IP rate limits and a monthly spend cap on this site's agent; every eval report shows mean tokens, latency and cost per case.",
        sources: [
          { label: "guardrails", href: `${repo}#guardrails` },
          { label: "eval report", href: `${repo}/blob/main/agent/evals/report.md` },
        ],
      },
      {
        title: "Changes measured run over run",
        text: "Every eval run appends its metrics to a history, so a prompt, tool or content change that moves the numbers shows up next to the run before it.",
        sources: [
          { label: "eval history", href: `${repo}/blob/main/agent/evals/history.jsonl` },
        ],
      },
    ]);
  });

  it("links only to this repo or to a card on the page, never to another repo", () => {
    for (const { href } of practices.flatMap((p) => p.sources)) {
      expect(href).toMatch(
        /^(?:https:\/\/github\.com\/acarbonellb\/acb-landing-public(?:[/#]|$)|#agent-)/,
      );
    }
  });

  it("lists the three roles, newest first", () => {
    expect(
      experience.map((job) => [job.company, job.role, job.period]),
    ).toEqual([
      ["CoverWallet, an Aon company", "Senior Software Engineer", { from: 2019, to: null }],
      ["M&GT Consulting", "Software Developer", { from: 2016, to: 2019 }],
      ["Indra", "Software Developer", { from: 2014, to: 2016 }],
    ]);
  });

  it("gives CoverWallet the CV's context line, five highlights and stack", () => {
    const [current] = experience;
    expect(current.description).toBe(
      "Joined before the Aon acquisition, when CoverWallet was a startup with about 30 engineers. Engineering is now around 200.",
    );
    expect(current.highlights).toHaveLength(5);
    expect(current.highlights.join(" ")).toMatch(/agent portal.*DDD \+ hexagonal.*CQRS.*20\+ insurance carriers/);
    expect(current.stack).toEqual([
      "TypeScript",
      "Node.js",
      "NestJS",
      "GraphQL",
      "PostgreSQL",
      "MongoDB",
      "Redis",
      "Temporal.io",
      "React",
    ]);
  });

  it("groups skills exactly as on the CV", () => {
    expect(skillGroups.map((g) => [g.key, g.items])).toEqual([
      ["languages", ["TypeScript", "JavaScript", "Python (working knowledge)"]],
      [
        "ai",
        [
          "Claude API",
          "tool use",
          "MCP",
          "evals",
          "LLM-as-judge",
          "HITL (human-in-the-loop)",
          "LangChain",
        ],
      ],
      [
        "backend",
        [
          "Node.js",
          "NestJS",
          "Express",
          "REST",
          "GraphQL",
          "PostgreSQL",
          "Redis",
          "MongoDB",
          "Temporal.io",
        ],
      ],
      [
        "other",
        [
          "React",
          "Next.js",
          "Vitest",
          "Playwright",
          "Docker",
          "GCP",
          "Vercel",
          "DDD",
          "hexagonal architecture",
          "CQRS",
        ],
      ],
    ]);
  });

  it("includes education and spoken languages", () => {
    expect(education).toHaveLength(1);
    expect(education[0].period).toEqual({ from: 2010, to: 2015 });
    expect(education[0].title).toBe(
      "3 Higher Technician diplomas (EQF level 5, HND equivalent): Network and Systems Administration, Cross-Platform Development, Web Development",
    );
    expect(languages).toEqual([
      { name: "Spanish", level: "native" },
      { name: "English", level: "C1" },
    ]);
  });
});
