import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Nothing reaches Firestore through its client API: the agent uses a service
// account, which the rules don't apply to. So the rules deny every read and
// write. The owner publishes them by hand (docs/deploy.md); a workflow that
// did would need a permission the deploy account doesn't have.
const root = resolve(__dirname, "..");
const configDir = join(root, "deploy/firestore");
const workflowsDir = join(root, ".github/workflows");

/** The `allow` statements in `rules`, comments aside, other than those with the condition `if false`. */
function openStatements(rules: string): string[] {
  const code = rules.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, " ").replace(/\s+/g, " ");
  return (code.match(/\ballow\b[^;}]*[;}]?/g) ?? []).filter((s) => !/^allow [a-z, ]+: if false ?;$/.test(s));
}

/** The rules file the publish command's config names. */
function rules(): string {
  const config = JSON.parse(readFileSync(join(configDir, "firebase.json"), "utf8"));
  return readFileSync(join(configDir, config.firestore.rules), "utf8");
}

describe("the Firestore client rules", () => {
  it("allow nothing", () => {
    expect(openStatements(rules())).toEqual([]);
  });

  it("deny reads and writes of every document in every database", () => {
    expect(rules().replace(/\s+/g, " ")).toContain(
      "match /databases/{database}/documents { match /{document=**} { allow read, write: if false; } }",
    );
  });

  it.each([
    "allow read;",
    "allow read: if true;",
    "allow get, list: if request.auth != null;",
    "allow write: if false || true;",
    "allow\n  read\n  : if request.time < timestamp.date(2027, 1, 1);",
    "// /*\nallow read; // */",
    "allow read }",
  ])("would fail on %j", (statement) => {
    expect(openStatements(`allow read, write: if false; ${statement}`)).toHaveLength(1);
  });

  it("don't count an allow in a comment", () => {
    expect(openStatements("// allow read;\n/* allow write; */ allow read, write: if false;")).toEqual([]);
  });

  it("aren't published by a workflow: every firebase deploy ships Hosting only", () => {
    const deploys = readdirSync(workflowsDir).flatMap(
      (file) => readFileSync(join(workflowsDir, file), "utf8").match(/^(?!\s*#).*\bfirebase deploy\b.*$/gm) ?? [],
    );
    expect(deploys).not.toEqual([]);
    expect(deploys.filter((command) => !/ --only hosting /.test(command))).toEqual([]);
  });
});
