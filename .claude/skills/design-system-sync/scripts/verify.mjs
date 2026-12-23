// PostToolUse hook on the artifact connector's `list_files` and `read_file`:
// verifies a sync from the connector's real answers, so "synced" never rests
// on the agent's word. The client names the server, so neither the matcher in
// .claude/settings.json nor this script looks at that part of the tool name.
// It acts only on calls about the Design System (sources.json `slug`), and
// with one sync manifest only: the one for the commit the local `origin/main`
// ref points at (manifest.mjs). No network until the marker moves.
//
// After a `read_file` of the index it keeps the text (live.mjs) and says
// nothing. After a `list_files` it compares the listing with the manifest,
// and the index with the merge of the repo's and the live one:
//
// - every file listed as it should be, with no leftover under `project/`:
//   moves the synced marker (marker.mjs) to that commit and pushes it;
// - the listed index was not read: asks for that read and gives no publish
//   call, since the merge needs it;
// - otherwise it leaves the marker and gives the exact `publish_files` call
//   that closes the gap: the files that differ, the leftovers to remove and
//   the listed version as `base_version`. So the listing before a publish says
//   what to send, and the one after it verifies.
//
// A skipped step therefore ends in the same request at the next listing, and
// a page edit made after the listing in a refused publish: `base_version` is
// no longer the live one.
//
// A listing that matches a manifest of another commit (a branch's HEAD, an
// older main) is a mismatch: only origin/main's sync can move the marker.
// An answer it can't parse is a failure, never a pass. It can't report that it
// never ran: detect.mjs and the instruction's last step do. Output is Claude
// Code's hook JSON on stdout (output.mjs). It exits 0 on every path, so no
// turn is blocked.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MAIN, shortSha, SKILL, skillDir } from "./git.mjs";
import { INDEX, knownIndex, mergeIndex, saveIndex, writeIndex } from "./live.mjs";
import { FORMAT, readManifest } from "./manifest.mjs";
import { moveMarker, TAG } from "./marker.mjs";
import { say as write } from "./output.mjs";
import { mainCommit } from "./pending.mjs";

// The connector's tools, whatever name the client gives its server.
const TOOL = /^mcp__.+__(list_files|read_file)$/;

const trimmed = (s) => String(s ?? "").replace(/\/+$/, "");
const say = (user, agent = user) => write("PostToolUse", { user, agent });

/** How the listing differs from `manifest`, the index apart: entries not listed with their sha256, and leftovers. */
function compare(manifest, listed) {
  const byPath = new Map(listed.map((f) => [f.path, f.sha256]));
  const wanted = new Set([INDEX, ...manifest.files.map((f) => f.path)]);
  return {
    changed: manifest.files.filter((f) => byPath.get(f.path) !== f.sha256).map((f) => f.path),
    leftovers: listed.map((f) => f.path).filter((p) => p.startsWith("project/") && !wanted.has(p)),
  };
}

/** The live index's text in `read_file`'s answer: the one block wrapped in the connector's tag. Undefined when there is none. */
function indexText(response) {
  if (!Array.isArray(response)) return undefined;
  for (const block of response) {
    const text = /^<(untrusted-document-\w+)>([^]*)<\/\1>$/.exec(block?.text ?? "")?.[2];
    if (text !== undefined) return text;
  }
  return undefined;
}

/**
 * What the index must be, given the live one listed with `sha256`:
 * `{ unread: true }` when its text is not known, `{ index }` to publish when
 * it differs from the merge, and `{}` when it doesn't.
 */
function indexGap(manifest, sha256) {
  if (!sha256) return { index: mergeIndex(manifest.index, {}) };
  const text = knownIndex(manifest.root, sha256);
  if (text === undefined) return { unread: true };
  let live;
  try {
    live = JSON.parse(text);
  } catch {
    // Reported below, with every other text that isn't an index.
  }
  if (typeof live !== "object" || live === null || Array.isArray(live))
    throw new Error(`the live ${INDEX} is not a JSON object, so the keys its page owns can't be kept. Repair it in the artifact first`);
  const index = mergeIndex(manifest.index, live);
  return isDeepStrictEqual(index, live) ? {} : { index };
}

/** The listing in the tool's answer: the one text block that is JSON with `files`. Undefined when there is none. */
function parseAnswer(response) {
  if (!Array.isArray(response)) return undefined;
  for (const block of response) {
    try {
      const answer = JSON.parse(block.text);
      if (answer && typeof answer === "object" && "files" in answer) return answer;
    } catch {
      // The notice the connector puts before the listing.
    }
  }
  return undefined;
}

/**
 * The artifact's own files in `answer`, `[{ path, sha256 }]`, without the ones
 * marked `of_type`, which belong to the artifact type. The shape is the
 * connector's own, so anything unexpected throws.
 */
function listing(answer, slug) {
  if (!answer) throw new Error("no text block holds a JSON object with files");
  if (answer.slug !== slug) throw new Error(`the listing is for ${JSON.stringify(answer.slug)}, not ${slug}`);
  if (typeof answer.version !== "string" || !answer.version) throw new Error("the listing has no version");
  if (!Array.isArray(answer.files)) throw new Error("files is not a list");
  return answer.files
    .filter((f) => f?.of_type !== true)
    .map((f, i) => {
      if (typeof f?.path !== "string" || !f.path) throw new Error(`the artifact's file ${i + 1} has no path`);
      if (typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256))
        throw new Error(`${f.path} has no full sha256 in the listing`);
      return { path: f.path, sha256: f.sha256 };
    });
}

const unknown = (why) =>
  `${why}. Its format may have changed: update verify.mjs and its fixture, then list the files again.`;

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const cwd = input.cwd ?? process.cwd();
  const { artifact, slug } = JSON.parse(readFileSync(join(skillDir, "sources.json"), "utf8"));
  const tool = TOOL.exec(input.tool_name)?.[1];
  if (!tool) process.exit(0);
  const answer = tool === "list_files" ? parseAnswer(input.tool_response) : undefined;
  // The connector takes the slug, the link or the link's id; a listing answers with the slug.
  const names = [slug, artifact, artifact.split("/").pop()];
  if (answer?.slug !== slug && !names.includes(trimmed(input.tool_input?.slug))) process.exit(0);
  if (tool === "read_file") {
    if (input.tool_input.path !== INDEX) process.exit(0);
    const manifest = readManifest(mainCommit(cwd), cwd);
    if (manifest?.format !== FORMAT) process.exit(0);
    const text = indexText(input.tool_response);
    if (text === undefined) throw new Error(unknown(`the read of ${INDEX} has an unknown shape: no text block is wrapped in the connector's tag`));
    saveIndex(manifest.root, text);
    process.exit(0);
  }
  let listed;
  try {
    listed = listing(answer, slug);
  } catch (e) {
    throw new Error(unknown(`the file listing has an unknown shape: ${e.message}`));
  }
  const main = mainCommit(cwd);
  const manifest = readManifest(main, cwd);
  if (manifest?.format !== FORMAT)
    throw new Error(
      `no usable sync manifest for ${MAIN} (${shortSha(main)}) in this clone. Run \`node ${SKILL}/scripts/sync.mjs\`, then list the files again`,
    );
  const { changed, leftovers } = compare(manifest, listed);
  const { unread, index } = indexGap(manifest, listed.find((f) => f.path === INDEX)?.sha256);
  if (unread) {
    say(
      `Design System not verified against ${manifest.ref}: the live index has to be read first.`,
      [
        `The Design System can't be compared with ${manifest.ref} yet: the hook has not seen the index as this listing gives it, and its page owns some of its keys. ${TAG} was not moved.`,
        `Call read_file with slug ${slug} and path ${INDEX} (path, not paths), then list the files again. Publish nothing before that.`,
      ].join("\n"),
    );
    process.exit(0);
  }
  if (index) changed.push(INDEX);
  if (!changed.length && !leftovers.length) {
    const short = shortSha(main);
    const moved = moveMarker(main, cwd);
    if (moved.ok) say(`Design System verified at ${manifest.ref}: ${TAG} moved to ${short} and pushed.`);
    else
      say(
        `Design System matches ${manifest.ref}, but ${moved.error}. The next trigger syncs it again.`,
        `Every file matches the sync manifest for ${manifest.ref}, but ${moved.error}. ` +
          `${TAG} was not moved. Tell the user; a later sync will verify and push it.`,
      );
  } else {
    const differs = new Set(changed);
    const { mode, files } = manifest.publish;
    const call = {
      slug,
      base_version: answer.version,
      mode,
      files: [
        ...files.filter((f) => differs.has(f.as)),
        ...(index ? [{ as: INDEX, path: writeIndex(manifest.root, index) }] : []),
      ],
      ...(leftovers.length && { remove: leftovers }),
    };
    const parts = [
      changed.length && `${changed.length} file(s) to publish`,
      leftovers.length && `${leftovers.length} to remove`,
    ].filter(Boolean);
    say(
      `Design System not verified against ${manifest.ref}: ${parts.join(", ")}.`,
      [
        `The Design System listing does not match the sync manifest for ${manifest.ref}; ${TAG} was not moved.`,
        `To sync it, read each file this publish_files call sends, make the call unchanged, then list the files again (${parts.join(", ")}):`,
        JSON.stringify(call, null, 2),
      ].join("\n"),
    );
  }
} catch (e) {
  say(`Design System verification failed: ${e.message}`);
}
process.exit(0);
