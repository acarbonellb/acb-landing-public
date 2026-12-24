// The files the repo checks read: every file git would publish, and a
// workflow without its comments. Test-only, shared by the checks.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The checkout's root directory. */
export const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();

/**
 * Every file git would publish, relative to `repoRoot`: tracked, plus
 * untracked files that aren't ignored. A tracked file deleted in the working
 * tree is left out, since there is nothing to read.
 */
export function repoFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((path) => path && existsSync(join(repoRoot, path)));
}

/** Where the GitHub Actions workflows are. */
export const workflowsDir = join(repoRoot, ".github/workflows");

/** A workflow's text without its comment lines, so a check never reads one as code. */
export function workflowCode(file: string): string {
  return readFileSync(join(workflowsDir, file), "utf8")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

/**
 * A one-job workflow cut at its last step, for the checks that only that step
 * has a secret: the step, everything before it, and every step on its own.
 */
export function workflowSteps(file: string): { beforeLastStep: string; lastStep: string; steps: string[] } {
  const [setup, ...steps] = workflowCode(file).split(/^(?= {6}- )/m);
  return { beforeLastStep: [setup, ...steps.slice(0, -1)].join(""), lastStep: steps.at(-1) ?? "", steps };
}

/** The lines of `text` that match `pattern`, trimmed. */
export const linesWith = (pattern: RegExp, text: string) =>
  text
    .split("\n")
    .filter((line) => pattern.test(line))
    .map((line) => line.trim());
