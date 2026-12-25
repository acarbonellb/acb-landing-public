import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deployProblems, recordingVariables, type Repo } from "./deploy-variables";
import { repoFiles, repoRoot, workflowsDir } from "./repo-files";

// The eval recordings are made with the agent's default model, effort and
// chat limits. A deploy that set one of them would ship a configuration the
// replay never saw, and the replay would stay green.
const repo: Repo = { paths: repoFiles(), read: (path) => readFileSync(join(repoRoot, path), "utf8") };
const workflow = (file: string) => readFileSync(join(workflowsDir, file), "utf8");
const deploy = workflow("deploy.yml");

/** `text` with `from` replaced; throws if it isn't there, so no case passes on an unchanged copy. */
function edit(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`"${from}" isn't in the text`);
  return text.replace(from, () => to);
}

/** The repo with one file added or replaced. */
const withFile = (path: string, text: string): Repo => ({
  paths: [...repo.paths, path],
  read: (p) => (p === path ? text : repo.read(p)),
});

const capFlag = "MONTHLY_SPEND_CAP_USD=4";
const lastFlag = "--timeout 300 --concurrency 80";
const nextStep = "      - name: Find the candidate revision\n";
const step = (run: string) => edit(deploy, nextStep, `      - run: ${run}\n${nextStep}`);

type Way = (name: string) => { text: string; repo?: Repo };
const ways: Record<string, Way> = {
  "the deploy's --set-env-vars": (name) => ({ text: edit(deploy, capFlag, `${capFlag}@${name}=1`) }),
  "--update-env-vars": (name) => ({ text: edit(deploy, lastFlag, `${lastFlag} --update-env-vars=${name}=1`) }),
  "--set-secrets": (name) => ({ text: edit(deploy, "--set-secrets ", `--set-secrets ${name}=setting:latest,`) }),
  "--update-secrets": (name) => ({ text: edit(deploy, lastFlag, `${lastFlag} --update-secrets ${name}=setting:latest`) }),
  "a second command on the service": (name) => ({
    text: step(`gcloud run services update agent --update-env-vars ${name}=1`),
  }),
  "a shell variable that holds the pair": (name) => ({
    text: edit(
      edit(deploy, "  REGION: europe-southwest1", `  REGION: europe-southwest1\n  EXTRA: "@${name}=1"`),
      capFlag,
      `${capFlag}$EXTRA`,
    ),
  }),
  "the container's command": (name) => ({
    text: edit(deploy, lastFlag, `${lastFlag} --command env --args ${name}=1,node,main.js`),
  }),
  "the deploy-cloudrun action": (name) => ({
    text: edit(
      deploy,
      nextStep,
      `      - uses: google-github-actions/deploy-cloudrun@v3\n        with:\n          env_vars: |-\n            ${name}=1\n${nextStep}`,
    ),
  }),
  "an --env-vars-file in the repo": (name) => ({
    text: edit(deploy, lastFlag, `${lastFlag} --env-vars-file agent/env.yaml`),
    repo: withFile("agent/env.yaml", `${name}: "1"\n`),
  }),
  "a service file in the repo": (name) => ({
    text: step("gcloud run services replace deploy/agent.yaml"),
    repo: withFile("deploy/agent.yaml", `env:\n  - name: ${name}\n    value: "1"\n`),
  }),
  "a script the workflow runs": (name) => ({
    text: step("scripts/tune-agent.sh"),
    repo: withFile("scripts/tune-agent.sh", `gcloud run services update agent --update-env-vars ${name}=1\n`),
  }),
  "a package script": (name) => ({
    text: step("pnpm agent:tune"),
    repo: withFile("package.json", `{"scripts":{"agent:tune":"gcloud run services update agent --update-env-vars ${name}=1"}}`),
  }),
  "a local action": (name) => ({
    text: edit(deploy, nextStep, `      - uses: ./.github/actions/tune\n${nextStep}`),
    repo: withFile(".github/actions/tune/action.yml", `run: gcloud run services update agent --update-env-vars ${name}=1\n`),
  }),
  "the agent's image": (name) => ({
    text: deploy,
    repo: withFile("agent/Dockerfile", `${repo.read("agent/Dockerfile")}ENV ${name}=1\n`),
  }),
};

describe("the variables the eval recordings depend on", () => {
  const names = recordingVariables(repo);

  it("are the model, the effort, the token and model-call limits, and the model's server", () => {
    expect(names).toEqual(
      expect.arrayContaining([
        "AGENT_MODEL",
        "AGENT_EFFORT",
        "AGENT_MAX_TOKENS",
        "AGENT_MAX_REQUEST_TOKENS",
        "AGENT_MAX_ITERATIONS",
        "ANTHROPIC_BASE_URL",
      ]),
    );
  });

  it("leave out what the deploy may set", () => {
    const allowed = ["ANTHROPIC_API_KEY", "ALLOWED_ORIGINS", "AGENT_STORE", "FIRESTORE_PROJECT_ID", "MONTHLY_SPEND_CAP_USD"];
    expect(names.filter((name) => allowed.includes(name))).toEqual([]);
  });

  it("are set by no workflow that deploys or reconfigures the agent", () => {
    const problems = readdirSync(workflowsDir)
      .filter((file) => /\.ya?ml$/.test(file))
      .flatMap((file) => deployProblems(workflow(file), names, repo).map((problem) => `${file}: ${problem}`));
    expect(problems).toEqual([]);
  });

  describe.each(Object.entries(ways))("fail the check when set through %s", (_way, copy) => {
    it.each(names)("%s", (name) => {
      const { text, repo: files = repo } = copy(name);
      expect(deployProblems(text, names, files).join("\n")).toMatch(new RegExp(`sets ${name}\\b`));
    });
  });

  it("may be named in a comment", () => {
    expect(deployProblems(edit(deploy, nextStep, `      # AGENT_MODEL=x\n${nextStep}`), names, repo)).toEqual([]);
  });

  it.each([
    ["a repository variable", `${lastFlag} --update-env-vars "\${{ vars.EXTRA }}"`, "${{ vars.EXTRA }}"],
    ["a shell variable", `${lastFlag} --update-env-vars A=1,$EXTRA`, "$EXTRA"],
    ["a file that isn't in the repo", `${lastFlag} --env-vars-file "$RUNNER_TEMP/env.yaml"`, "$RUNNER_TEMP/env.yaml"],
    ["a flags file that isn't in the repo", `${lastFlag} --flags-file=/tmp/flags.yaml`, "/tmp/flags.yaml"],
  ])("fail the check when the deploy takes names it can't read from %s", (_from, flags, shown) => {
    const problems = deployProblems(edit(deploy, lastFlag, flags), names, repo);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(shown);
  });
});
