import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { job, unexplainedIgnores } from "./advisory-check";
import { repoRoot as root } from "./repo-files";

// A high or critical advisory in a production dependency stops every deploy,
// and a lower one stops none, so a minor one can't hold back an urgent fix.
const read = (path: string) => readFileSync(join(root, path), "utf8");
const workflow = read(".github/workflows/deploy.yml");

describe("the advisory check", () => {
  it("runs in the job every deploy waits for, at level high", () => {
    // The whole step: no `if`, `continue-on-error`, `|| true` or ignore flag.
    expect(job(workflow, "test")).toMatch(/^ {6}- run: pnpm audit --prod --audit-level high\n(?! {8}\S)/m);
    expect(job(workflow, "test")).not.toMatch(/^ {4}(if|continue-on-error):/m);
    for (const deploy of ["deploy-agent", "deploy-site"]) {
      expect(job(workflow, deploy)).toMatch(/^ {4}needs: (test|\[test, .+\])$/m);
    }
  });

  it("ignores no advisory without a reason", () => {
    expect(unexplainedIgnores(read("pnpm-workspace.yaml"))).toEqual([]);
  });
});

describe("unexplainedIgnores", () => {
  const ignoring = (...lines: string[]) => ["audit:", "  ignore:", ...lines.map((line) => `    ${line}`)].join("\n");

  it("accepts an id with its reason on the line above or after it", () => {
    expect(unexplainedIgnores(ignoring("# Windows only, no fix yet.", "- GHSA-aaaa-bbbb-cccc"))).toEqual([]);
    expect(unexplainedIgnores(ignoring("- GHSA-aaaa-bbbb-cccc # Windows only, no fix yet."))).toEqual([]);
  });

  it("finds an id without a reason of its own", () => {
    const list = ignoring("# Windows only, no fix yet.", "- GHSA-aaaa-bbbb-cccc", "- GHSA-dddd-eeee-ffff", "#", '- "GHSA-gggg-hhhh-jjjj"');
    expect(unexplainedIgnores(list)).toEqual(["GHSA-dddd-eeee-ffff", "GHSA-gggg-hhhh-jjjj"]);
  });

  it("finds an id in the section `pnpm audit --ignore` writes, and in an inline list", () => {
    expect(unexplainedIgnores("auditConfig:\n  ignoreGhsas:\n    - GHSA-aaaa-bbbb-cccc")).toEqual(["GHSA-aaaa-bbbb-cccc"]);
    expect(unexplainedIgnores("audit:\n  ignore: [GHSA-aaaa-bbbb-cccc]")).toEqual(["GHSA-aaaa-bbbb-cccc"]);
  });
});
