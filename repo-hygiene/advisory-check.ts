/** The text of one job of a workflow, from its name to the next job. */
export function job(workflow: string, name: string): string {
  const jobs = workflow.slice(workflow.indexOf("\njobs:\n") + 1);
  return jobs.split(/^(?= {2}[a-z][a-z0-9-]*:\s*$)/m).find((text) => text.startsWith(`  ${name}:`)) ?? "";
}

/**
 * The advisory ids in `pnpm-workspace.yaml` with no reason next to them: a
 * comment after the id or alone on the line above.
 */
export function unexplainedIgnores(workspace: string): string[] {
  const lines = workspace.split("\n");
  return lines.flatMap((line, i) => {
    const [value, ...comment] = line.split("#");
    const ids = value.match(/GHSA(-\w{4}){3}/gi) ?? [];
    const above = lines[i - 1]?.match(/^\s*#(.*)$/)?.[1] ?? "";
    return /\w/.test(comment.join("#") + above) ? [] : ids;
  });
}
