import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// The verification hook, run as Claude Code runs it: the PostToolUse input on
// stdin, JSON on stdout. Every git call goes to a throwaway clone whose origin
// is a bare repo in a temp folder, never to GitHub.
const hook = resolve(__dirname, "scripts/verify.mjs");
const recorded = JSON.parse(readFileSync(resolve(__dirname, "scripts/fixtures/artifact-list-files.json"), "utf8"));
// The answer as Claude Code hands it over: a notice, then the listing as text.
const [notice, body] = recorded.tool_response as { type: string; text: string }[];
const answer = JSON.parse(body.text);
const listed: { path: string; sha256: string; of_type?: boolean }[] = answer.files;
const slug: string = recorded.tool_input.slug;
const artifact = "https://claude.ai/artifact/9dpLiwikKeXPNuD9Cj4uUz";
const index = "project/design-system.json";
// What the sync publishes as it was built: every file but the index.
const projectFiles = listed.filter((f) => f.path.startsWith("project/") && f.path !== index);
// The index as read_file answered it on the same version: the notice, a
// summary, the text in a tag the connector names, and a closing warning.
const recordedRead = JSON.parse(readFileSync(resolve(__dirname, "scripts/fixtures/artifact-read-index.json"), "utf8"));
const [, summary, wrapped, warning] = recordedRead.tool_response as { type: string; text: string }[];
const [, tag, liveIndex] = /^<([\w-]+)>([^]*)<\/\1>$/.exec(wrapped.text)!;
// The asset store as list_assets answered it: the site icon, whose
// `source_sha256` is src/app/icon.svg's. The connector rewrites an SVG it
// stores, so `sha256` and the size are of another text.
const recordedAssets = JSON.parse(readFileSync(resolve(__dirname, "scripts/fixtures/artifact-list-assets.json"), "utf8"));
const store = JSON.parse(recordedAssets.tool_response[0].text);
const icon = "assets/Brand/icon.svg";
const iconSha = "e458147db3a033f1c54188b73491e2054b87989fac6a87b1aa6b40c9d8ebd7fe";
const iconRecord = { name: "icon.svg", blob: "3883de9f48fc5c495a7c1677d39ccd75", size: 407, type: "image/svg+xml" };
/** The repo's index: the live one without the icon's record, which only the asset store gives. */
const repoIndex = JSON.parse(liveIndex);
repoIndex.assetGroups.Brand.files = {};

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** A clone with two commits whose origin is a bare repo; ds-synced is at the first on both. */
function repo() {
  const base = mkdtempSync(join(tmpdir(), "ds-verify-"));
  dirs.push(base);
  const origin = join(base, "origin.git");
  const clone = join(base, "clone");
  git(base, "init", "--quiet", "--bare", origin);
  git(base, "init", "--quiet", "-b", "main", clone);
  git(clone, "remote", "add", "origin", origin);
  git(clone, "commit", "--quiet", "--allow-empty", "-m", "old");
  const old = git(clone, "rev-parse", "HEAD");
  git(clone, "commit", "--quiet", "--allow-empty", "-m", "new");
  const commit = git(clone, "rev-parse", "HEAD");
  git(clone, "push", "--quiet", "origin", "main");
  git(clone, "tag", "ds-synced", old);
  git(clone, "push", "--quiet", "origin", "refs/tags/ds-synced");
  return { origin, clone, old, commit };
}

/** The folder a clone's sync wrote, beside the clone. */
const rootOf = (clone: string) => join(clone, "../out");

/** Writes the sync manifest for `commit` listing `files`, where sync.mjs puts it. */
function manifest(clone: string, commit: string, files = projectFiles, format = 4, iconSource = iconSha) {
  const root = rootOf(clone);
  const common = git(clone, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const entries = files.map((f) => ({ path: f.path, file: join(root, f.path), contentType: "text/plain", sha256: f.sha256 }));
  const path = join(common, "design-system-sync", `${commit}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      format,
      commit,
      ref: `main@${commit.slice(0, 7)}`,
      artifact,
      root,
      files: entries,
      index: repoIndex,
      uploads: [{ path: icon, file: join(root, "uploads", icon), sha256: iconSource }],
      publish: { slug, mode: "patch", files: entries.map((e) => ({ as: e.path, path: e.file })) },
    }),
  );
}

/** The recorded answer with `changes` made to its listing. */
const answering = (changes: Record<string, unknown>) => [
  notice,
  { type: "text", text: JSON.stringify({ ...answer, ...changes }) },
];

/** The recorded input with its listing's files replaced by `files`, run from `cwd`. */
function input(cwd: string, files: unknown = listed, overrides: Record<string, unknown> = {}) {
  return { ...recorded, cwd, tool_response: answering({ files }), ...overrides };
}

/** The hook's input after read_file answered `text` for the index, called with `args`. */
const reading = (cwd: string, text = liveIndex, args: Record<string, unknown> = {}) => ({
  ...recordedRead,
  cwd,
  tool_input: { ...recordedRead.tool_input, ...args },
  tool_response: [notice, summary, { type: "text", text: `<${tag}>${text}</${tag}>` }, warning],
});

/** The hook's input after list_assets answered `changes` over the recorded store. */
const listingAssets = (cwd: string, changes: Record<string, unknown> = {}) => ({
  ...recordedAssets,
  cwd,
  tool_response: [{ type: "text", text: JSON.stringify({ ...store, ...changes }) }],
});

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** The recorded listing with an index holding `text`. */
const withIndex = (text: string) => listed.map((f) => (f.path === index ? { ...f, sha256: sha256(text) } : f));

function run(stdin: unknown) {
  const r = spawnSync("node", [hook], { input: JSON.stringify(stdin), encoding: "utf8", timeout: 30_000 });
  // A hook killed by the time limit printed nothing, which a test may expect.
  if (r.error) throw r.error;
  return { status: r.status, stdout: r.stdout, out: r.stdout.trim() ? JSON.parse(r.stdout) : undefined };
}

const remoteTag = (origin: string) => git(origin, "rev-parse", "refs/tags/ds-synced");
const context = (out: { hookSpecificOutput?: { additionalContext?: string } }) => out.hookSpecificOutput?.additionalContext ?? "";

describe("the verification hook", () => {
  /** Writes the manifest and has the hook see the live index, as listed, and the asset store. */
  const readied = (clone: string, commit: string, files = projectFiles) => {
    manifest(clone, commit, files);
    run(reading(clone));
    run(listingAssets(clone));
  };

  it("moves ds-synced to the manifest's commit and pushes it when the listing matches", () => {
    const { origin, clone, commit } = repo();
    readied(clone, commit);
    const { status, out } = run(input(clone));
    expect(status).toBe(0);
    expect(remoteTag(origin)).toBe(commit);
    expect(git(clone, "rev-parse", "refs/tags/ds-synced")).toBe(commit);
    expect(out.systemMessage).toContain(commit.slice(0, 7));
    expect(out.hookSpecificOutput.hookEventName).toBe("PostToolUse");
  });

  /** A commit on the clone's branch that origin/main doesn't have, as a session's own HEAD. */
  const branchCommit = (clone: string) => {
    git(clone, "commit", "--quiet", "--allow-empty", "-m", "branch work");
    return git(clone, "rev-parse", "HEAD");
  };

  it("leaves ds-synced when the listing matches the manifest of a commit that isn't origin/main", () => {
    const { origin, clone, old, commit } = repo();
    manifest(clone, branchCommit(clone));
    manifest(clone, commit, projectFiles.map((f) => ({ ...f, sha256: "1".repeat(64) })));
    const { status, out } = run(input(clone));
    expect(status).toBe(0);
    expect(remoteTag(origin)).toBe(old);
    expect(git(clone, "rev-parse", "refs/tags/ds-synced")).toBe(old);
    expect(out.systemMessage).toMatch(/not verified/i);
    expect(out.systemMessage).toContain(commit.slice(0, 7));
  });

  it("leaves ds-synced when the only manifest is for a commit that isn't origin/main", () => {
    const { origin, clone, old, commit } = repo();
    manifest(clone, branchCommit(clone));
    const { status, out } = run(input(clone));
    expect(status).toBe(0);
    expect(remoteTag(origin)).toBe(old);
    expect(out.systemMessage).toMatch(/verification failed/i);
    expect(context(out)).toContain(commit.slice(0, 7));
  });

  /** The publish_files arguments in the hook's message. */
  const publishCall = (text: string) => JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));

  it("leaves ds-synced and gives the publish call for the files that differ, over the version listed", () => {
    const { origin, clone, old, commit } = repo();
    readied(clone, commit);
    const stale = listed
      .filter((f) => f.path !== "project/tokens.json")
      .map((f) => (f.path === "project/components/bundle.js" ? { ...f, sha256: "0".repeat(64) } : f));
    const { status, out } = run(input(clone, stale));
    expect(status).toBe(0);
    expect(remoteTag(origin)).toBe(old);
    expect(git(clone, "rev-parse", "refs/tags/ds-synced")).toBe(old);
    expect(publishCall(context(out))).toEqual({
      slug: "45ed0f31-3d7e-4dd6-8fc0-3be894dbd09f",
      base_version: "1797956032-ce3f",
      mode: "patch",
      files: [
        { as: "project/components/bundle.js", path: join(rootOf(clone), "project/components/bundle.js") },
        { as: "project/tokens.json", path: join(rootOf(clone), "project/tokens.json") },
      ],
    });
    expect(out.systemMessage).toMatch(/not verified/i);
  });

  it("leaves ds-synced and removes a file the manifest doesn't list in the publish call", () => {
    const { origin, clone, old, commit } = repo();
    const gone = "project/components/Tag/preview.html";
    readied(clone, commit, projectFiles.filter((f) => f.path !== gone));
    const { status, out } = run(input(clone));
    expect(status).toBe(0);
    expect(remoteTag(origin)).toBe(old);
    // The artifact type's own files are never leftovers.
    expect(publishCall(context(out))).toEqual({
      slug: "45ed0f31-3d7e-4dd6-8fc0-3be894dbd09f",
      base_version: "1797956032-ce3f",
      mode: "patch",
      files: [],
      remove: [gone],
    });
  });

  it("asks for a new sync when an older sync command wrote the manifest", () => {
    const { origin, clone, old, commit } = repo();
    manifest(clone, commit, projectFiles, 3);
    const { status, out } = run(input(clone));
    expect(status).toBe(0);
    expect(remoteTag(origin)).toBe(old);
    expect(out.systemMessage).toMatch(/verification failed/i);
    expect(context(out)).toMatch(/sync\.mjs/);
  });

  it("reports a failed push without blocking and leaves the local tag", () => {
    const { clone, old, commit } = repo();
    readied(clone, commit);
    git(clone, "remote", "set-url", "origin", join(clone, "no-such-origin.git"));
    const { status, out } = run(input(clone));
    expect(status).toBe(0);
    expect(git(clone, "rev-parse", "refs/tags/ds-synced")).toBe(old);
    expect(out.systemMessage).toMatch(/pushing ds-synced failed/);
    expect(out).not.toHaveProperty("decision");
  });

  it("runs after a file listing, a file read and an asset listing from any server name, with a timeout, from the project settings", () => {
    const settings = JSON.parse(readFileSync(resolve(__dirname, "../../settings.json"), "utf8"));
    type Entry = { matcher: string; hooks: { command: string; timeout: number }[] };
    const ours = (settings.hooks.PostToolUse as Entry[]).filter((e) =>
      e.hooks.some((h) => h.command.includes("scripts/verify.mjs")),
    );
    expect(ours).toHaveLength(1);
    // A matcher with a character outside letters, digits, _ - , | and spaces is
    // a regular expression to Claude Code; any other is compared as a whole name.
    expect(ours[0].matcher).toMatch(/[^\w\-,| ]/);
    const matcher = new RegExp(ours[0].matcher);
    for (const name of [
      recorded.tool_name,
      recordedRead.tool_name,
      recordedAssets.tool_name,
      "mcp__artifacts__list_files",
      "mcp__plugin_some-plugin_artifacts__list_files",
    ])
      expect(matcher.test(name), name).toBe(true);
    for (const name of ["mcp__claude-artifacts__publish_files", "mcp__claude-artifacts__upload_asset", "mcp__drive__read_file_content", "Read", "Bash"])
      expect(matcher.test(name), name).toBe(false);
    expect(ours[0].hooks[0].timeout).toBeGreaterThan(0);
    expect(ours[0].hooks[0].timeout).toBeLessThanOrEqual(60);
  });

  it.each([
    ["another server name", { tool_name: "mcp__artifacts__list_files" }],
    ["the artifact's link as the slug", { tool_input: { slug: artifact } }],
    ["the link's id as the slug", { tool_input: { slug: "9dpLiwikKeXPNuD9Cj4uUz" } }],
  ])("moves ds-synced after a listing called with %s", (_, overrides) => {
    const { origin, clone, commit } = repo();
    readied(clone, commit);
    expect(run(input(clone, listed, overrides)).status).toBe(0);
    expect(remoteTag(origin)).toBe(commit);
  });

  const shortHashes = listed.map((f) => ({ ...f, sha256: f.sha256.slice(0, 32) }));
  it.each([
    ["a text answer", "82 files"],
    ["the listing as an object", answer],
    ["no JSON in the answer", [notice]],
    ["no files", answering({ files: undefined })],
    ["files that aren't a list", answering({ files: {} })],
    ["no version", answering({ version: undefined })],
    ["another artifact's slug", answering({ slug: "00000000-0000-0000-0000-000000000000" })],
    ["an entry with a short hash", answering({ files: shortHashes })],
    ["an entry with no path", answering({ files: [...listed, { sha256: "a".repeat(64) }] })],
  ])("leaves ds-synced and reports a failure for %s", (_, tool_response) => {
    const { origin, clone, old, commit } = repo();
    manifest(clone, commit);
    const { status, out } = run(input(clone, listed, { tool_response }));
    expect(status).toBe(0);
    expect(remoteTag(origin)).toBe(old);
    expect(out.systemMessage).toMatch(/verification failed.*unknown shape/i);
  });

  const other = "00000000-0000-0000-0000-000000000000";
  it.each([
    ["a publish", { tool_name: "mcp__claude-artifacts__publish_files", tool_input: { slug, files: [] } }],
    ["a listing of another artifact", { tool_input: { slug: other }, tool_response: answering({ slug: other }) }],
    ["another server's list_files", { tool_name: "mcp__drive__list_files", tool_input: {}, tool_response: [{ type: "text", text: "a.txt" }] }],
  ])("does nothing on %s", (_, overrides) => {
    const { origin, clone, old, commit } = repo();
    manifest(clone, commit);
    const { status, stdout } = run(input(clone, listed, overrides));
    expect(status).toBe(0);
    expect(stdout).toBe("");
    expect(remoteTag(origin)).toBe(old);
  });

  it("reports a failure when no sync wrote a manifest", () => {
    const { origin, clone, old } = repo();
    const { status, out } = run(input(clone));
    expect(status).toBe(0);
    expect(remoteTag(origin)).toBe(old);
    expect(out.systemMessage).toMatch(/verification failed/i);
    expect(context(out)).toMatch(/sync\.mjs/);
  });
});

// The index, project/design-system.json, holds keys that belong to the
// artifact's page (`sections`, `blobs`, `docs`). The hook publishes it only
// merged with the live one, which it knows by the sha256 listed.
describe("the index's page-owned keys", () => {
  const owned = {
    sections: { "brand-cover": "Marks" },
    blobs: { "drop.png": { name: "drop.png", blob: "0f0f0f0f0f0f0f0f", size: 9, type: "image/png" } },
    docs: { readme: "project/README.md", sections: ["project/voice.md"] },
  };
  /** The live index after someone worked on the page, two repo-owned keys changed there too. */
  const edited = JSON.stringify({
    ...JSON.parse(liveIndex),
    ...owned,
    title: "Renamed on the page",
    lastChange: { by: "Someone", at: "2026-12-23T00:00:00Z", via: "page" },
  });
  const publishCall = (text: string) => JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  const published = (clone: string) => readFileSync(join(rootOf(clone), index), "utf8");

  it("are published as the live version has them, with the rest from the repo, and then verified", () => {
    const { origin, clone, old, commit } = repo();
    manifest(clone, commit);
    run(listingAssets(clone));
    run(reading(clone, edited));
    const { out } = run(input(clone, withIndex(edited)));
    expect(remoteTag(origin)).toBe(old);
    expect(publishCall(context(out)).files).toEqual([{ as: index, path: join(rootOf(clone), index) }]);
    expect(JSON.parse(published(clone))).toEqual({ ...JSON.parse(liveIndex), ...owned });
    // After the publish the hook knows the index it wrote: no second read.
    run(input(clone, withIndex(published(clone))));
    expect(remoteTag(origin)).toBe(commit);
  });

  it("keep the files they name: the sync removes none of them, only a file nothing names", () => {
    const { origin, clone, commit } = repo();
    manifest(clone, commit);
    run(listingAssets(clone));
    run(reading(clone, edited));
    const added = (path: string) => ({ path, sha256: sha256(path) });
    const onPage = [...withIndex(edited), added("project/voice.md")];
    const { out } = run(input(clone, [...onPage, added("project/old.md")]));
    expect(publishCall(context(out)).remove).toEqual(["project/old.md"]);
    const { files, remove } = publishCall(context(run(input(clone, onPage)).out));
    expect(files).toEqual([{ as: index, path: join(rootOf(clone), index) }]);
    expect(remove).toBeUndefined();
    run(input(clone, [...withIndex(published(clone)), added("project/voice.md")]));
    expect(remoteTag(origin)).toBe(commit);
  });

  it("stop the publish until the live index is read", () => {
    const { origin, clone, old, commit } = repo();
    manifest(clone, commit);
    run(listingAssets(clone));
    const { status, out } = run(input(clone, withIndex(edited).filter((f) => f.path !== "project/tokens.json")));
    expect(status).toBe(0);
    expect(remoteTag(origin)).toBe(old);
    expect(out.systemMessage).toMatch(/not verified/i);
    expect(context(out)).toContain(`read_file with slug ${slug} and path ${index}`);
    expect(context(out)).not.toContain("base_version");
    expect(existsSync(join(rootOf(clone), index))).toBe(false);
  });

  it("stop the publish again when the page changed them after the read or after the publish", () => {
    const { origin, clone, old, commit } = repo();
    manifest(clone, commit);
    run(listingAssets(clone));
    run(reading(clone));
    const afterRead = run(input(clone, withIndex(edited))).out;
    expect(context(afterRead)).toContain("read_file");
    expect(context(afterRead)).not.toContain("base_version");
    run(reading(clone, edited));
    run(input(clone, withIndex(edited)));
    const later = JSON.stringify({ ...JSON.parse(published(clone)), sections: { "brand-cover": "Logos" } });
    const afterPublish = run(input(clone, withIndex(later))).out;
    expect(context(afterPublish)).toContain("read_file");
    expect(remoteTag(origin)).toBe(old);
    // Only the page's own keys differ from the repo: nothing to publish.
    run(reading(clone, later));
    run(input(clone, withIndex(later)));
    expect(remoteTag(origin)).toBe(commit);
  });

  it.each([
    ["only a part of the index", (clone: string) => reading(clone, liveIndex.slice(0, 200), { limit: 10 })],
    ["another file", (clone: string) => reading(clone, liveIndex, { path: "project/tokens.json" })],
    ["the index saved to disk with paths", (clone: string) => reading(clone, liveIndex, { path: undefined, paths: [index] })],
    ["another artifact's index", (clone: string) => reading(clone, liveIndex, { slug: "00000000-0000-0000-0000-000000000000" })],
  ])("stay unread after a read of %s", (_, read) => {
    const { origin, clone, old, commit } = repo();
    manifest(clone, commit);
    run(listingAssets(clone));
    expect(run(read(clone)).stdout).toBe("");
    expect(context(run(input(clone)).out)).toContain("read_file");
    expect(remoteTag(origin)).toBe(old);
  });

  it("report a read whose answer has an unknown shape", () => {
    const { clone, commit } = repo();
    manifest(clone, commit);
    run(listingAssets(clone));
    const { status, out } = run({ ...reading(clone), tool_response: [notice, summary] });
    expect(status).toBe(0);
    expect(out.systemMessage).toMatch(/verification failed.*unknown shape/i);
  });

  it("report nothing after a read outside a sync", () => {
    const { clone } = repo();
    expect(run(reading(clone))).toMatchObject({ status: 0, stdout: "" });
  });

  it.each([["text that isn't JSON", "{"], ["a list", "[]"]])("stop the publish when the live index is %s", (_, text) => {
    const { origin, clone, old, commit } = repo();
    manifest(clone, commit);
    run(listingAssets(clone));
    run(reading(clone, text));
    const { out } = run(input(clone, withIndex(text)));
    expect(remoteTag(origin)).toBe(old);
    expect(out.systemMessage).toMatch(/verification failed.*not a JSON object/i);
    expect(context(out)).not.toContain("base_version");
  });

  it("are the repo's empty ones when the artifact has no index", () => {
    const { clone, commit } = repo();
    manifest(clone, commit);
    run(listingAssets(clone));
    const { out } = run(input(clone, listed.filter((f) => f.path !== index)));
    expect(publishCall(context(out)).files).toEqual([{ as: index, path: join(rootOf(clone), index) }]);
    expect(JSON.parse(published(clone))).toMatchObject({ sections: {}, blobs: {}, docs: { sections: [] } });
  });
});

// The site icon is an asset the index names by its id in the artifact's asset
// store. A changed one is uploaded by the agent, and the hook takes its record
// from the store's own listing.
describe("an upload the index names", () => {
  const newSource = "a".repeat(64);
  const uploaded = {
    ...store.assets[0],
    opaque_id: "11111111111111111111111111111111",
    size_bytes: 512,
    source_sha256: newSource,
  };
  const call = (text: string) => JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  const published = (clone: string) => readFileSync(join(rootOf(clone), index), "utf8");
  const publishedIcon = (clone: string) => JSON.parse(published(clone)).assetGroups.Brand.files["icon.svg"];
  /** A sync whose icon changed, with the live index read. */
  const changedIcon = () => {
    const r = repo();
    manifest(r.clone, r.commit, projectFiles, 4, newSource);
    run(reading(r.clone));
    return r;
  };

  it("is uploaded, recorded from the asset listing, published in the index and verified", () => {
    const { origin, clone, old, commit } = changedIcon();
    const asked = context(run(input(clone)).out);
    expect(asked).toContain(`list_assets with slug ${slug}`);
    expect(asked).not.toContain("base_version");

    const upload = context(run(listingAssets(clone)).out);
    expect(upload).toContain("upload_asset");
    expect(call(upload)).toEqual({ slug, files: [{ name: "icon.svg", path: join(rootOf(clone), "uploads", icon) }] });

    expect(run(listingAssets(clone, { assets: [...store.assets, uploaded] })).stdout).toBe("");
    expect(call(context(run(input(clone)).out)).files).toEqual([{ as: index, path: join(rootOf(clone), index) }]);
    expect(publishedIcon(clone)).toEqual({ name: "icon.svg", blob: uploaded.opaque_id, size: 512, type: "image/svg+xml" });
    expect(remoteTag(origin)).toBe(old);

    run(input(clone, withIndex(published(clone))));
    expect(remoteTag(origin)).toBe(commit);
  });

  it("stops the sync at every listing while it is skipped", () => {
    const { origin, clone, old } = changedIcon();
    run(listingAssets(clone));
    for (let i = 0; i < 2; i++) {
      const { out } = run(input(clone));
      expect(out.systemMessage).toMatch(/not verified/i);
      expect(context(out)).toContain("list_assets");
      expect(context(out)).not.toContain("base_version");
    }
    expect(remoteTag(origin)).toBe(old);
  });

  it("is not asked for again when an earlier sync uploaded it and stopped there", () => {
    const { clone } = changedIcon();
    expect(run(listingAssets(clone, { assets: [uploaded, ...store.assets] })).stdout).toBe("");
    run(input(clone));
    expect(publishedIcon(clone).blob).toBe(uploaded.opaque_id);
  });

  it("keeps the asset the live index names when it was uploaded twice", () => {
    const { origin, clone, commit } = repo();
    manifest(clone, commit);
    run(reading(clone));
    run(listingAssets(clone, { assets: [{ ...uploaded, source_sha256: iconSha }, ...store.assets] }));
    run(input(clone));
    expect(remoteTag(origin)).toBe(commit);
  });

  it("is recorded again when the live index names another asset", () => {
    const { origin, clone, old, commit } = repo();
    const wrong = liveIndex.replace(iconRecord.blob, "22222222222222222222222222222222");
    manifest(clone, commit);
    run(reading(clone, wrong));
    run(listingAssets(clone));
    run(input(clone, withIndex(wrong)));
    expect(remoteTag(origin)).toBe(old);
    expect(publishedIcon(clone)).toEqual(iconRecord);
  });

  it("is not asked for from a listing that has more pages", () => {
    const { clone } = changedIcon();
    const text = context(run(listingAssets(clone, { next: "cursor" })).out);
    expect(text).toContain("limit 5000");
    expect(text).not.toContain("upload_asset");
  });

  it("asks for the live index and the asset listing together at the first listing", () => {
    const { clone, commit } = repo();
    manifest(clone, commit);
    const text = context(run(input(clone)).out);
    expect(text).toContain("read_file");
    expect(text).toContain("list_assets");
  });

  it("reads the asset listing given as one text", () => {
    const { origin, clone, commit } = repo();
    manifest(clone, commit);
    run(reading(clone));
    run({ ...listingAssets(clone), tool_response: JSON.stringify(store) });
    run(input(clone));
    expect(remoteTag(origin)).toBe(commit);
  });

  it.each([
    ["no list of assets", { assets: undefined }],
    ["no source digests", { source_digests: false }],
    ["an asset with no id", { assets: [{ ...store.assets[0], opaque_id: undefined }] }],
    ["an asset with no size", { assets: [{ ...store.assets[0], size_bytes: undefined }] }],
  ])("is not asked for, and a failure is reported, after an asset listing with %s", (_, changes) => {
    const { clone } = changedIcon();
    const { status, out } = run(listingAssets(clone, changes));
    expect(status).toBe(0);
    expect(out.systemMessage).toMatch(/verification failed.*unknown shape/i);
    expect(context(out)).not.toContain("upload_asset");
  });

  it("does nothing after another artifact's asset listing or outside a sync", () => {
    const { clone } = changedIcon();
    const other = { slug: "00000000-0000-0000-0000-000000000000" };
    expect(run({ ...listingAssets(clone), tool_input: other }).stdout).toBe("");
    expect(run(listingAssets(repo().clone)).stdout).toBe("");
  });
});
