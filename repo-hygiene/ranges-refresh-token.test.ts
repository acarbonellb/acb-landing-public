import { describe, expect, it } from "vitest";
import { workflowCode } from "./repo-files";

// Only the last step of the ranges refresh, the one that pushes the branch and
// opens the PR, has the workflow's write token in its environment. At job or
// workflow level, or in the checkout's git config, the token would also reach
// the dependency install and the refresh script.
const workflow = workflowCode("ranges-refresh.yml");
const lastStepStart = workflow.lastIndexOf("\n      - ");
const beforeLastStep = workflow.slice(0, lastStepStart);
const lastStep = workflow.slice(lastStepStart);

/**
 * Lines that read the token as `github.token` or `secrets.GITHUB_TOKEN`, any
 * other secret, or a whole context that holds it (`toJSON(github)`).
 */
const tokenLines = (text: string) =>
  text
    .split("\n")
    .filter((line) => /\bgithub\s*(\.\s*(token\b|\*)|\[|\))|\bsecrets\b|\bGH_TOKEN\b/i.test(line))
    .map((line) => line.trim());

describe("the ranges refresh's token", () => {
  it("is in the environment of the last step, which opens the PR and runs no action", () => {
    expect(lastStep).toMatch(/^ {10}.*\bgh pr create /m);
    expect(lastStep).not.toMatch(/\buses:/);
    expect(lastStep).toMatch(/^ {8}env:\n(?: {10}.*\n)*? {10}GH_TOKEN: \$\{\{ github\.token \}\}$/m);
  });

  it("appears nowhere else in the workflow", () => {
    expect(tokenLines(beforeLastStep)).toEqual([]);
    expect(tokenLines(lastStep)).toEqual(["GH_TOKEN: ${{ github.token }}"]);
  });

  it("isn't left in the git config by the checkout", () => {
    const checkouts = workflow.split("\n      - ").filter((step) => step.includes("uses: actions/checkout@"));
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]).toMatch(/^ {8}with:\n(?: {10}.*\n)*? {10}persist-credentials: false$/m);
  });
});
