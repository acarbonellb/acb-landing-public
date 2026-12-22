// The CV as the portfolio agent serves it: its tools (agent/src/tools.ts) read
// these values and the landing sections render the same ones, so the page and
// the agent never disagree. Keep it plain data: no JSX, no formatting.
//
// Editing a value here changes what the tools return to the model, which makes
// every eval recording stale (ADR 0001): only a new live run fixes it. Copy the
// page shows but the model never reads goes in `site-copy.ts`; formatting
// helpers go in `format.ts`.

/** A year range; `to: null` means "present". */
export type Period = { from: number; to: number | null };

export type Profile = {
  name: string;
  handle: string;
  title: string;
  location: string;
  /** One-line pitch, shown in the hero terminal. */
  tagline: string;
  /** About paragraphs. */
  summary: string[];
  /** Short call to action above the contact link ("ask my agent", or LinkedIn). */
  contactNote: string;
  /** No email: the repo is public. The agent reads it from its environment. */
  links: { github: string; linkedin: string };
};

/**
 * One of Alberto's own products: a short presentation, not the CV's full list.
 * It links only to its public site: the repos are private and never linked.
 */
export type Product = {
  slug: string;
  name: string;
  /** One line: what it is. */
  kind: string;
  /** Where it stands: the card's badge, and served as written. */
  stage: string;
  description: string;
  /** Its strongest points. */
  highlights: string[];
  stack: string[];
  /** Its public site. */
  url: string;
};

/** Statuses the CV states; a project without one makes no status claim. */
export const agentStatuses = [
  "in-progress",
  "deployed",
  "coming-soon",
  "personal-project",
] as const;
export type AgentStatus = (typeof agentStatuses)[number];

export type AgentProject = {
  slug: string;
  name: string;
  status?: AgentStatus;
  /** Who it was built for. */
  context: string;
  /** The slug of the product it belongs to, if any. */
  product?: string;
  description: string;
  /** Measured result, one line: what the evals showed. */
  result?: string;
  /** Secondary line under the result: caveats, cost, run counts. */
  resultDetail?: string;
  stack: string[];
  /** Where the whole card points: e.g. the chat on this page. */
  href?: string;
  /** Extra links on the card, e.g. its source and eval report. */
  links?: PracticeSource[];
};

/** Where a practice can be checked: this public repo or a card on the page. */
export type PracticeSource = { label: string; href: string };

/**
 * One Practice, a bullet on the page. State only what a public source backs:
 * this repo, or approved copy already on the page. Never link a private repo.
 */
export type Practice = {
  title: string;
  text: string;
  sources: PracticeSource[];
};

export type Role = {
  slug: string;
  /** Short commit-style hash, decorative (git log styling). */
  hash: string;
  company: string;
  role: string;
  place: string;
  period: Period;
  /** What the company does; optional. */
  description?: string;
  highlights: string[];
  /** Technologies used in this role. */
  stack: string[];
};

export type SkillGroup = {
  /** Identifier-style key, rendered as an object key in stack.ts. */
  key: string;
  label: string;
  items: string[];
};

export type Education = {
  title: string;
  school: string;
  place: string;
  period: Period;
};

export type SpokenLanguage = { name: string; level: string };

export const profile: Profile = {
  name: "Alberto Carbonell",
  handle: "acarbonellb",
  title: "AI Product Engineer",
  location: "Spain · Remote",
  tagline:
    "Product Engineer with 10+ years shipping production software in Node.js and TypeScript.",
  summary: [
    "Full-stack engineer with 10+ years shipping production software in Node.js and TypeScript. At my current company I lead cross-team technical and architecture designs, set standards and AI-assisted workflows, shape the requirements with product managers and implement the features end to end. Outside work, I also run my own projects, including an event ticketing platform, a B2B ordering product for restaurants and an AI agent that reviews new events for fraud, with its approval policy in code and recorded evals.",
  ],
  contactNote: "Drop me a line:",
  links: {
    github: "https://github.com/acarbonellb",
    linkedin: "https://www.linkedin.com/in/albertocarbonell/",
  },
};

export const products: Product[] = [
  {
    slug: "satella",
    name: "Satella",
    kind: "Online event ticketing platform",
    stage: "Launch stage",
    description:
      "Organizers publish events and sell tickets, with an organizer panel, QR ticket scanning and admin review of new events and organizers, backed by its own fraud detection agent. In its launch stage.",
    highlights: [
      "Designed the product and architecture, including critical pieces such as atomic ticket holds in Redis, money paths and customer refunds.",
      "Designed the Stripe Connect integration to keep organizer onboarding short. The platform creates each organizer's connected account, they can publish events before finishing verification, and their only manual step is KYC.",
      "Built the platform full stack with coding agents. I set the repo up with skills and docs written for them, guard hooks that block risky git and Stripe commands, automated code review in CI and on-demand preview deployments.",
    ],
    stack: [
      "TypeScript",
      "Next.js",
      "React",
      "Tailwind CSS",
      "PostgreSQL",
      "Neon",
      "Vercel",
      "Railway",
    ],
    url: "https://satellatickets.com",
  },
  {
    slug: "mesero",
    name: "Mesero",
    kind: "Restaurant ordering SaaS",
    stage: "In production",
    description:
      "Multi-tenant SaaS for bars and restaurants, in production: table orders, kitchen and online orders. The product is complete and the user base is still small, with one restaurant so far. They use it every day and run all their sales through it, though.",
    highlights: [
      "Designed the architecture, including the multi-tenant model for businesses, the payment workflow and real-time communication to keep waiters and kitchen in sync.",
      "Shipped AI classification of staff questions with Jev (a classification model). Each question is prioritised and assigned to a support ticket on a Jira board with PII redacted.",
      'Built a native print app for Windows and macOS (Tauri and Rust) that splits each order by preparation area and prints the splits independently. My go-to example is "beers coming out at the bar and fries in the kitchen".',
    ],
    stack: [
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
    url: "https://meseroapp.com",
  },
];

const repo = "https://github.com/acarbonellb/acb-landing-public";

export const agentProjects: AgentProject[] = [
  {
    slug: "fraud-detection-agent",
    name: "Fraud Detection Agent",
    status: "deployed",
    context: "Satella",
    product: "satella",
    description:
      'An AI agent with graded autonomy that reviews newly published events and organizers and leaves an "approve / reject / hold" recommendation, with its reasons, for a human admin. Designed the approval policy as code, not prompt, so the agent approves on its own only when deterministic checks have verified the evidence.',
    result:
      "Offline evals, 92 cases (62 reference, 30 modelled on real events): on a local 9B model, approved fraud fell from 54% to 8% across iterations, and fraud approved without a human from 27% to 0%. Each failure becomes a new regression case.",
    resultDetail:
      "Claude Haiku 5.5, the deployed model, on the reference set: 92% accuracy vs 68%, 0% of fraud approved vs 8%, fewer cases escalated to a human (60% vs 76%), about $0.002 per review. Haiku: mean of 3 runs; local model: 1 run.",
    stack: ["Node.js", "TypeScript", "Claude API", "GCP"],
  },
  {
    slug: "portfolio-agent",
    name: "Portfolio Agent",
    status: "personal-project",
    context: "This portfolio site",
    description:
      "Agent on my portfolio site that answers visitors' questions about my experience and projects in natural language. Also exposed as an MCP server so external agents can query it.",
    stack: ["TypeScript", "Next.js", "Claude", "MCP"],
    href: "#agent",
    // No `result` here, on purpose: the page adds the eval results line at
    // build time (src/lib/eval-results.ts), from the eval history a live run
    // writes. Served through a tool, the line would be in the recordings, so
    // every live run would change the tool output and make its own recordings
    // stale: a re-record loop. It stays page-only. The detail line is fixed
    // copy, so serving it creates no such loop.
    resultDetail: "Real failures become new regression cases.",
    links: [
      { label: "source", href: `${repo}/tree/main/agent` },
      { label: "eval report", href: `${repo}/blob/main/agent/evals/report.md` },
    ],
  },
];

export const practices: Practice[] = [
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
    // Backed only by the fraud agent's card copy above, which the owner approved.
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
];

export const experience: Role[] = [
  {
    slug: "coverwallet",
    hash: "a1f3c9e",
    company: "CoverWallet, an Aon company",
    role: "Senior Software Engineer",
    place: "Madrid / Remote",
    period: { from: 2019, to: null },
    description:
      "Joined before the Aon acquisition, when CoverWallet was a startup with about 30 engineers. Engineering is now around 200.",
    highlights: [
      "Led the technical design of cross-team projects across the company's domains, writing the ADRs and working in the code of every team involved. Worked with the product team, proposing, shaping and prioritising new features.",
      "Owned the agent portal, the single entry point where the company's insurance agents do all their work. It aggregates every domain (policies, quotes, accounts and more) behind one GraphQL API.",
      "Proposed two architecture refactors in the core platform's backend services. The first was DDD + hexagonal architecture and the second CQRS. They enabled other teams to work on the codebase with the same patterns.",
      "Improved the AI-assisted development workflow, built on skills I wrote myself and on well-known community patterns such as Matt Pocock's, standardising the same process across different teams.",
      "Built the backend services and APIs behind the integrations with 20+ insurance carriers, with NestJS, GraphQL, PostgreSQL, MongoDB and Redis, including long-running workflows on Temporal.io with pauses, resumes and retries, and monitored them in production with Datadog and Sentry.",
    ],
    stack: [
      "TypeScript",
      "Node.js",
      "NestJS",
      "GraphQL",
      "PostgreSQL",
      "MongoDB",
      "Redis",
      "Temporal.io",
      "React",
    ],
  },
  {
    slug: "mgt-consulting",
    hash: "7b2d01f",
    company: "M&GT Consulting",
    role: "Software Developer",
    place: "Madrid",
    period: { from: 2016, to: 2019 },
    highlights: [
      "Built Node.js REST APIs, web and iOS/Android apps and blockchain solutions for enterprise clients.",
    ],
    stack: ["Node.js", "REST", "iOS", "Android", "Blockchain"],
  },
  {
    slug: "indra",
    hash: "c40e8aa",
    company: "Indra",
    role: "Software Developer",
    place: "A Coruña",
    period: { from: 2014, to: 2016 },
    highlights: [
      "Developed Java/Spring and Oracle PL/SQL systems for telecom clients, including QA automation.",
    ],
    stack: ["Java", "Spring", "Oracle PL/SQL"],
  },
];

export const skillGroups: SkillGroup[] = [
  {
    key: "languages",
    label: "Languages",
    items: ["TypeScript", "JavaScript", "Python (working knowledge)"],
  },
  {
    key: "ai",
    label: "AI",
    items: [
      "Claude API",
      "tool use",
      "MCP",
      "evals",
      "LLM-as-judge",
      "HITL (human-in-the-loop)",
      "LangChain",
    ],
  },
  {
    key: "backend",
    label: "Backend",
    items: [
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
  },
  {
    key: "other",
    label: "Other",
    items: [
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
  },
];

export const education: Education[] = [
  {
    title:
      "3 Higher Technician diplomas (EQF level 5, HND equivalent): Network and Systems Administration, Cross-Platform Development, Web Development",
    school: "CIFP Rodolfo Ucha Piñeiro",
    place: "A Coruña (Spain)",
    period: { from: 2010, to: 2015 },
  },
];

export const languages: SpokenLanguage[] = [
  { name: "Spanish", level: "native" },
  { name: "English", level: "C1" },
];
