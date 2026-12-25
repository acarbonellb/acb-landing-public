import { describe, expect, it } from "vitest";
import { linesWith, workflowSteps } from "./repo-files";

// Only the last step of the ranges refresh, the one that pushes the branch and
// opens the PR, has the workflow's write token in its environment. At job or
// workflow level, or in the checkout's git config, the dependency install and
// the refresh script could read it too. The steps share one workspace, so this
// keeps the token out of their environment and no more: a git hook an earlier
// step left would run in the last one.
const { beforeLastStep, lastStep, steps } = workflowSteps("ranges-refresh.yml");

/**
 * Lines that read the token as `github.token` or `secrets.GITHUB_TOKEN`, any
 * other secret, or a whole context that holds it (`toJSON(github)`).
 */
const tokenLines = (text: string) =>
  linesWith(/\bgithub\s*(\.\s*(token\b|\*)|\[|\))|\bsecrets\b|\bGH_TOKEN\b/i, text);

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
    const checkouts = steps.filter((step) => step.includes("uses: actions/checkout@"));
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]).toMatch(/^ {8}with:\n(?: {10}.*\n)*? {10}persist-credentials: false$/m);
  });
});
