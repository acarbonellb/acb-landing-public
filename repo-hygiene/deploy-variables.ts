// Which environment variables the eval recordings depend on, and whether a
// workflow that deploys the agent sets one of them on the service. Test-only
// (deploy-variables.test.ts).
//
// The check looks for the names anywhere in the workflow's code, not only in
// the flag used today, and in every file of the repo the deploy reads. What it
// can't see: the value of a repository variable or secret, and a setting made
// by hand in the Cloud Run console.
import { loadConfig } from "../agent/src/config";

/** The repo as the check sees it: every published path, and a file's text. */
export type Repo = { paths: string[]; read: (path: string) => string };

/** Read by the Anthropic SDK, not by the config: which server answers as the model. */
const sdkVariables = ["ANTHROPIC_BASE_URL"];

/** The parts of the config that don't shape a chat answer, or that production sets on purpose. */
const otherSettings = new Set([
  "anthropicApiKey",
  "answerSigningKey",
  "contactEmail",
  "allowedOrigins",
  "guardrails",
  "alerts",
  "store",
]);

/** The model, the effort, the chat limits, and any setting added to the config later. */
function recordedSettings(env: Record<string, string>): string {
  // Prices, so a model without a list price is accepted.
  const config = loadConfig({ AGENT_PRICE_INPUT_USD_PER_MTOK: "1", AGENT_PRICE_OUTPUT_USD_PER_MTOK: "1", ...env });
  return JSON.stringify(Object.entries(config).filter(([setting]) => !otherSettings.has(setting)));
}

/** Between them, a value every variable of the config accepts. */
const probes = ["1", "2", "high", "max", "true", "memory", "probe@example.com", "x".repeat(32)];

/**
 * The variables the recordings depend on: each one named in the agent's config
 * that changes a recorded setting when it is set. Throws on a variable that
 * accepts no probe, so a new one is never left out in silence.
 */
export function recordingVariables(repo: Repo): string[] {
  const named = new Set(withoutComments(repo.read("agent/src/config.ts")).match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g));
  const defaults = recordedSettings({});
  const dependent = [...named].filter((name) => {
    const accepted = probes.flatMap((value) => {
      try {
        return [recordedSettings({ [name]: value })];
      } catch {
        return [];
      }
    });
    if (!accepted.length) throw new Error(`No probe is a valid ${name}: add one to ${import.meta.filename}`);
    return accepted.some((settings) => settings !== defaults);
  });
  return [...dependent, ...sdkVariables];
}

/** `text` without its `#` and `//` comment lines. */
const withoutComments = (text: string) => text.replace(/^\s*(?:#|\/\/).*$/gm, "");

/** Files a deploy reads without naming their path: the image's and the package scripts'. */
const impliedFiles = ["agent/Dockerfile", "package.json", "agent/package.json"];

/** The repo's files a workflow names, a local action by its directory. */
const namedFiles = (code: string, { paths }: Repo) =>
  paths.filter((path) => code.includes(path.replace(/\/action\.ya?ml$/, "")));

const deploysToCloudRun = /\bgcloud\b|\bdeploy-cloudrun\b|\brun\.googleapis\.com\b/;

/** Names a deploy takes from where this check can't read them. */
function unreadableNames(code: string, { paths }: Repo): string[] {
  const unquoted = (value: string) => value.replace(/^(["'])([^]*)\1$/, "$2");
  const argument = String.raw`("[^"]*"|'[^']*'|\$\{\{.*?\}\}|\S+)`;
  const values = (before: string) =>
    [...code.matchAll(new RegExp(`${before}${argument}`, "gm"))].map((match) => unquoted(match[1]));

  const lists = [
    ...values(String.raw`--(?:set|update)-(?:env-vars|secrets)[\s\\=]+`).flatMap((list) => {
      // gcloud's own escape: `^@^A=1@B=2` is separated by `@`.
      const [, separator = ",", pairs = list] = list.match(/^\^([^^]+)\^([^]*)$/) ?? [];
      return pairs.split(separator);
    }),
    // The inputs of the deploy-cloudrun action, when one is a single expression.
    ...values(String.raw`^\s+(?:env_vars|secrets|flags):[ \t]+(?=["']?\$)`),
  ];
  const files = values(
    String.raw`(?:--(?:env-vars-file|flags-file)[\s\\=]+|\brun services replace[\s\\]+|^\s+(?:env_vars_file|metadata):[ \t]+)`,
  );
  return [
    ...lists.filter((pair) => !/^[\w./-]+=/.test(pair)),
    ...files.filter((file) => !paths.includes(file.replace(/^\.\//, ""))),
  ];
}

/**
 * Why `workflow` could deploy the agent with another configuration than the
 * recordings': each variable of `names` it sets, and each place it takes
 * variables from that the check can't read. Empty for a workflow that doesn't
 * touch Cloud Run.
 */
export function deployProblems(workflow: string, names: string[], repo: Repo): string[] {
  const code = withoutComments(workflow);
  const files = new Set([...impliedFiles, ...namedFiles(code, repo)]);
  const sources = [
    { where: "the workflow", code },
    ...[...files].map((path) => ({ where: path, code: withoutComments(repo.read(path)) })),
  ];
  if (!sources.some((source) => deploysToCloudRun.test(source.code))) return [];
  return sources.flatMap(({ where, code: text }) => [
    ...names
      .filter((name) => new RegExp(`\\b${name}\\b`).test(text))
      .map((name) => `${where} sets ${name}, which the eval recordings leave at its default (docs/evals.md)`),
    ...unreadableNames(text, repo).map(
      (value) => `${where} takes variables from ${value}: write their names in the workflow, so this check can read them`,
    ),
  ]);
}
