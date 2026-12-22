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
    expect(profile.summary).toEqual([
      "Full-stack engineer with 10+ years shipping production software in Node.js and TypeScript. At my current company I lead cross-team technical and architecture designs, set standards and AI-assisted workflows, shape the requirements with product managers and implement the features end to end. Outside work, I also run my own projects, including an event ticketing platform, a B2B ordering product for restaurants and an AI agent that reviews new events for fraud, with its approval policy in code and recorded evals.",
    ]);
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
    expect(products.map((p) => p.highlights)).toEqual([
      [
        "Designed the product and architecture, including critical pieces such as atomic ticket holds in Redis, money paths and customer refunds.",
        "Designed the Stripe Connect integration to keep organizer onboarding short. The platform creates each organizer's connected account, they can publish events before finishing verification, and their only manual step is KYC.",
        "Built the platform full stack with coding agents. I set the repo up with skills and docs written for them, guard hooks that block risky git and Stripe commands, automated code review in CI and on-demand preview deployments.",
      ],
      [
        "Designed the architecture, including the multi-tenant model for businesses, the payment workflow and real-time communication to keep waiters and kitchen in sync.",
        "Shipped AI classification of staff questions with Jev (a classification model). Each question is prioritised and assigned to a support ticket on a Jira board with PII redacted.",
        'Built a native print app for Windows and macOS (Tauri and Rust) that splits each order by preparation area and prints the splits independently. My go-to example is "beers coming out at the bar and fries in the kitchen".',
      ],
    ]);
    expect(products.map((p) => p.stack)).toEqual([
      ["TypeScript", "Next.js", "React", "Tailwind CSS", "PostgreSQL", "Neon", "Vercel", "Railway"],
      [
        "TypeScript",
        "Next.js",
        "tRPC",
        "Prisma",
        "PostgreSQL",
        "Stripe Connect",
        "Vercel",
        "Tauri",
        "Rust",
      ],
    ]);
    // No launch date, no repository.
    expect(JSON.stringify(products)).not.toMatch(/\b20\d\d\b|github\.com/);
  });

  it("puts the fraud agent under Satella, and every agent's product exists", () => {
    const fraud = agentProjects.find((a) => a.slug === "fraud-detection-agent");
    expect([fraud?.product, fraud?.context]).toEqual(["satella", "Satella"]);
    expect(fraud?.stack).toEqual(["Node.js", "TypeScript", "Claude API", "GCP"]);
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
        text: "This site's agent records its eval cases against a real model and replays them in CI, with no model or network: a stale recording or a new off-topic leak fails the build. Known leaks stay listed as failing cases until they are fixed.",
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
          { label: "guardrails", href: `${repo}/blob/main/docs/guardrails.md` },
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
    expect(current.highlights).toEqual([
      "Led the technical design of cross-team projects across the company's domains, writing the ADRs and working in the code of every team involved. Worked with the product team, proposing, shaping and prioritising new features.",
      "Owned the agent portal, the single entry point where the company's insurance agents do all their work. It aggregates every domain (policies, quotes, accounts and more) behind one GraphQL API.",
      "Proposed two architecture refactors in the core platform's backend services. The first was DDD + hexagonal architecture and the second CQRS. They enabled other teams to work on the codebase with the same patterns.",
      "Improved the AI-assisted development workflow, built on skills I wrote myself and on well-known community patterns such as Matt Pocock's, standardising the same process across different teams.",
      "Built the backend services and APIs behind the integrations with 20+ insurance carriers, with NestJS, GraphQL, PostgreSQL, MongoDB and Redis, including long-running workflows on Temporal.io with pauses, resumes and retries, and monitored them in production with Datadog and Sentry.",
    ]);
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

  it("gives the two older roles the CV's sentence and a stack drawn from it", () => {
    expect(experience.slice(1).map((r) => [r.highlights, r.stack])).toEqual([
      [
        [
          "Built Node.js REST APIs, web and iOS/Android apps and blockchain solutions for enterprise clients.",
        ],
        ["Node.js", "REST", "iOS", "Android", "Blockchain"],
      ],
      [
        [
          "Developed Java/Spring and Oracle PL/SQL systems for telecom clients, including QA automation.",
        ],
        ["Java", "Spring", "Oracle PL/SQL"],
      ],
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
