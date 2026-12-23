// PostToolUse hook on the artifact connector's `list_files`, `read_file` and
// `list_assets`: verifies a sync from the connector's real answers, so
// "synced" never rests on the agent's word. The client names the server, so
// neither the matcher in .claude/settings.json nor this script looks at that
// part of the tool name. It acts only on calls about the Design System
// (sources.json `slug`), and with one sync manifest only: the one for the
// commit the local `origin/main` ref points at (manifest.mjs). No network until
// the marker moves.
//
// After a `read_file` of the index it keeps the text (live.mjs) and says
// nothing. After a `list_assets` it keeps the uploads, and gives the
// `upload_asset` call for a repo asset that none of them was uploaded from.
// No other message asks for an upload, so a sync that stopped after one and
// starts again asks for no second. After a `list_files` it compares the listing
// with the manifest, and the index with the merge of the repo's and the live
// one:
//
// - every file listed as it should be, with no leftover under `project/` (a
//   file that neither the repo nor the page's own keys of the index name):
//   moves the synced marker (marker.mjs) to that commit and pushes it;
// - the listed index was not read, or an upload was not listed: asks for that
//   call and gives no publish call, since the merge needs both;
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
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MAIN, shortSha, SKILL, skillDir } from "./git.mjs";
import { INDEX, knownAssets, knownIndex, mergeIndex, missingUploads, pageFiles, saveAssets, saveIndex, writeIndex } from "./live.mjs";
import { FORMAT, readManifest } from "./manifest.mjs";
import { moveMarker, TAG } from "./marker.mjs";
import { say as write } from "./output.mjs";
import { mainCommit } from "./pending.mjs";

// The connector's tools, whatever name the client gives its server.
const TOOL = /^mcp__.+__(list_files|read_file|list_assets)$/;

// The most assets one listing gives, and an artifact holds.
const ALL_ASSETS = 5000;

const trimmed = (s) => String(s ?? "").replace(/\/+$/, "");
const say = (user, agent = user) => write("PostToolUse", { user, agent });

/**
 * How the listing differs from `manifest`, the index apart: entries not listed
 * with their sha256, and leftovers, which `onPage`, the page's own files, never are.
 */
function compare(manifest, listed, onPage) {
  const byPath = new Map(listed.map((f) => [f.path, f.sha256]));
  const wanted = new Set([INDEX, ...onPage, ...manifest.files.map((f) => f.path)]);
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
 * `{ unread, unlisted }` when its text is not known or an upload is not, so
 * there is nothing to compare yet, else `{ index, stale }`: the merge, and
 * whether the live one differs from it.
 */
function indexGap(manifest, sha256) {
  const { uploads, root } = manifest;
  const assets = knownAssets(root);
  const text = sha256 && knownIndex(root, sha256);
  const unread = Boolean(sha256) && text === undefined;
  const unlisted = missingUploads(uploads, assets).length > 0;
  if (unread || unlisted) return { unread, unlisted };
  if (!sha256) return { index: mergeIndex(manifest.index, {}, uploads, assets), stale: true };
  let live;
  try {
    live = JSON.parse(text);
  } catch {
    // Reported below, with every other text that isn't an index.
  }
  if (typeof live !== "object" || live === null || Array.isArray(live))
    throw new Error(`the live ${INDEX} is not a JSON object, so the keys its page owns can't be kept. Repair it in the artifact first`);
  const index = mergeIndex(manifest.index, live, uploads, assets);
  return { index, stale: !isDeepStrictEqual(index, live) };
}

/** The listing in the tool's answer: the one text that is JSON with `key`. Undefined when there is none. */
function parseAnswer(response, key) {
  // An answer of one text block can come as that text alone.
  const blocks = typeof response === "string" ? [{ text: response }] : response;
  if (!Array.isArray(blocks)) return undefined;
  for (const block of blocks) {
    try {
      const answer = JSON.parse(block.text);
      if (answer && typeof answer === "object" && key in answer) return answer;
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

/** The uploads in `list_assets`' answer, as live.mjs keeps them. Anything unexpected throws. */
function assetListing(answer) {
  if (!Array.isArray(answer?.assets)) throw new Error("no text holds a JSON object with a list of assets");
  if (answer.source_digests !== true) throw new Error("it gives no digest of the uploaded files");
  return answer.assets.map((a, i) => {
    if (typeof a?.opaque_id !== "string" || !a.opaque_id) throw new Error(`asset ${i + 1} has no id`);
    if (typeof a.size_bytes !== "number" || typeof a.content_type !== "string")
      throw new Error(`asset ${a.opaque_id} has no size or content type`);
    return { id: a.opaque_id, size: a.size_bytes, type: a.content_type, source: a.source_sha256 };
  });
}

/** Keeps the asset listing and says what is missing in it, if anything is. */
function afterAssets(manifest, answer, slug) {
  let assets;
  try {
    assets = assetListing(answer);
  } catch (e) {
    throw new Error(unknown(`the asset listing has an unknown shape: ${e.message}`));
  }
  saveAssets(manifest.root, assets);
  const missing = missingUploads(manifest.uploads, assets);
  if (!missing.length) return;
  const names = missing.map((u) => u.path).join(", ");
  if (answer.next) {
    say(
      `Design System not verified against ${manifest.ref}: the asset listing is not whole.`,
      `This asset listing has more pages and ${names} is not in this one. Call list_assets with slug ${slug} and limit ${ALL_ASSETS}.`,
    );
    return;
  }
  const call = { slug, files: missing.map((u) => ({ name: basename(u.path), path: u.file })) };
  say(
    `Design System not verified against ${manifest.ref}: ${names} has to be uploaded first.`,
    [
      `The Design System's asset store has no upload of ${names} as it is at ${manifest.ref}.`,
      "Read each file this upload_asset call sends, make the call unchanged, then call list_assets again and list the files after it. " +
        "If you already made this upload in this sync, don't make it again: tell the user that the asset listing doesn't show it.",
      JSON.stringify(call, null, 2),
    ].join("\n"),
  );
}

const unknown = (why) =>
  `${why}. Its format may have changed: update verify.mjs and its fixture, then make the same call again.`;

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const cwd = input.cwd ?? process.cwd();
  const { artifact, slug } = JSON.parse(readFileSync(join(skillDir, "sources.json"), "utf8"));
  const tool = TOOL.exec(input.tool_name)?.[1];
  if (!tool) process.exit(0);
  const answer = tool === "read_file" ? undefined : parseAnswer(input.tool_response, tool === "list_files" ? "files" : "assets");
  // The connector takes the slug, the link or the link's id; a listing answers with the slug.
  const names = [slug, artifact, artifact.split("/").pop()];
  if (answer?.slug !== slug && !names.includes(trimmed(input.tool_input?.slug))) process.exit(0);
  if (tool !== "list_files") {
    if (tool === "read_file" && input.tool_input.path !== INDEX) process.exit(0);
    const manifest = readManifest(mainCommit(cwd), cwd);
    if (manifest?.format !== FORMAT) process.exit(0);
    if (tool === "list_assets") {
      afterAssets(manifest, answer, slug);
      process.exit(0);
    }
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
  const { unread, unlisted, index, stale } = indexGap(manifest, listed.find((f) => f.path === INDEX)?.sha256);
  if (unread || unlisted) {
    const what = [unread && "the live index", unlisted && "the asset store"].filter(Boolean).join(" and ");
    say(
      `Design System not verified against ${manifest.ref}: ${what} has to be read first.`,
      [
        `The Design System can't be compared with ${manifest.ref} yet. ${TAG} was not moved.`,
        unread && `- Call read_file with slug ${slug} and path ${INDEX} (path, not paths): the hook has not seen the index as this listing gives it, and its page owns some of its keys.`,
        unlisted && `- Call list_assets with slug ${slug} and limit ${ALL_ASSETS}: the hook has not seen the upload of every asset the index names. If one has to be made, its message gives the call.`,
        "Then list the files again. Publish nothing before that.",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    process.exit(0);
  }
  const { changed, leftovers } = compare(manifest, listed, pageFiles(index));
  if (stale) changed.push(INDEX);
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
        ...(stale ? [{ as: INDEX, path: writeIndex(manifest.root, index) }] : []),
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
