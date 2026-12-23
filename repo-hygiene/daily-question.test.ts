import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The daily question asks the live agent what the deploy asks the candidate:
// the same script, so the two can't disagree on what an answer is. It needs
// no secret and can only read the repo. The script has a test of its own
// (scripts/agent-question-check.test.ts).
const root = resolve(__dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const workflowPath = ".github/workflows/daily-question.yml";
const workflow = (existsSync(join(root, workflowPath)) ? read(workflowPath) : "")
  .split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .join("\n");

describe("the daily question to the live agent", () => {
  it("runs once a day, and by hand", () => {
    const crons = [...workflow.matchAll(/^ {4}- cron: "([^"]*)"/gm)].map((m) => m[1]);
    expect(crons).toHaveLength(1);
    expect(crons[0]).toMatch(/^\d+ \d+ \* \* \*$/);
    expect(workflow).toMatch(/^ {2}workflow_dispatch:$/m);
  });

  it("has read permission only", () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n(?! )/m);
    expect(workflow.match(/permissions:/g)).toHaveLength(1);
  });

  it("reads no secret and no token", () => {
    expect(workflow).toMatch(/^jobs:$/m);
    expect(workflow).not.toMatch(/\bsecrets\b|github\.token|\benvironment:/i);
    expect(workflow).toMatch(/^ {10}persist-credentials: false$/m);
  });

  it("runs the deploy's own check on the live agent, and nothing else", () => {
    const commands = [...workflow.matchAll(/^ {6}(?:- | {2})run: (.+)$/gm)].map((m) => m[1]);
    expect(commands).toEqual(['scripts/agent-question-check.sh "$AGENT_URL"']);
    expect(workflow).toMatch(/^ {10}AGENT_URL: \$\{\{ vars\.AGENT_URL \}\}$/m);
    expect(read("scripts/agent-smoke-check.sh")).toMatch(/^\$candidate && .*\/agent-question-check\.sh" "\$agent"$/m);
  });

  it("is skipped where there is no agent to ask, like the deploy jobs", () => {
    expect(workflow).toMatch(/^ {4}if: vars\.AGENT_URL != ''$/m);
  });
});
