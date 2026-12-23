import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Only the last step of the weekly live check, the one that runs the evals,
// has the Anthropic key in its environment. At job or workflow level the key
// would also reach the dependency install and the third-party actions.
const root = resolve(__dirname, "..");
const workflow = readFileSync(join(root, ".github/workflows/live-eval.yml"), "utf8")
  .split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .join("\n");
const lastStepStart = workflow.lastIndexOf("\n      - ");
const beforeLastStep = workflow.slice(0, lastStepStart);
const lastStep = workflow.slice(lastStepStart);

/** Lines that name the key or read any secret, `toJSON(secrets)` included. */
const secretLines = (text: string) =>
  text
    .split("\n")
    .filter((line) => /anthropic_api_key|\bsecrets\b/i.test(line))
    .map((line) => line.trim());

describe("the weekly live check's Anthropic key", () => {
  it("is in the environment of the last step, which runs the evals and no action", () => {
    expect(lastStep).toMatch(/^ {8}run: pnpm agent:eval:check /m);
    expect(lastStep).not.toMatch(/\buses:/);
    expect(lastStep).toMatch(/^ {8}env:\n(?: {10}.*\n)*? {10}ANTHROPIC_API_KEY: \$\{\{ secrets\.ANTHROPIC_API_KEY \}\}$/m);
  });

  it("appears nowhere else in the workflow", () => {
    expect(secretLines(beforeLastStep)).toEqual([]);
    expect(secretLines(lastStep)).toEqual(["ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}"]);
  });
});
