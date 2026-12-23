// PostToolUse hook on the artifact connector's `list_files`: verifies a sync
// from the connector's real answer, so "synced" never rests on the agent's
// word. The client names the server, so neither the matcher in
// .claude/settings.json nor this script looks at that part of the tool name.
// It acts only on a listing of the Design System (sources.json `slug`), and
// compares it with one sync manifest only: the one for the commit the local
// `origin/main` ref points at (manifest.mjs). No network until the marker
// moves.
//
// - every manifest entry listed with the same sha256, with no leftover under
//   `project/`: moves the synced marker (marker.mjs) to that commit and
//   pushes it;
// - otherwise it leaves the marker and gives the exact `publish_files` call
//   that closes the gap: the files that differ, the leftovers to remove and
//   the listed version as `base_version`. So the listing before a publish says
//   what to send, and the one after it verifies.
//
// A listing that matches a manifest of another commit (a branch's HEAD, an
// older main) is a mismatch: only origin/main's sync can move the marker.
// An answer it can't parse is a failure, never a pass. It can't report that it
// never ran: detect.mjs and the instruction's last step do. Output is Claude
// Code's hook JSON on stdout (output.mjs). It exits 0 on every path, so no
// turn is blocked.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAIN, shortSha, SKILL, skillDir } from "./git.mjs";
import { FORMAT, readManifest } from "./manifest.mjs";
import { moveMarker, TAG } from "./marker.mjs";
import { say as write } from "./output.mjs";
import { mainCommit } from "./pending.mjs";

// The connector's file listing, whatever name the client gives its server.
const LIST_FILES = /^mcp__.+__list_files$/;

const trimmed = (s) => String(s ?? "").replace(/\/+$/, "");
const say = (user, agent = user) => write("PostToolUse", { user, agent });

/** How the listing differs from `manifest`: entries not listed with their sha256, and leftovers. */
function compare(manifest, listed) {
  const byPath = new Map(listed.map((f) => [f.path, f.sha256]));
  const wanted = new Set(manifest.files.map((f) => f.path));
  return {
    changed: manifest.files.filter((f) => byPath.get(f.path) !== f.sha256).map((f) => f.path),
    leftovers: listed.map((f) => f.path).filter((p) => p.startsWith("project/") && !wanted.has(p)),
  };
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
  if (!LIST_FILES.test(input.tool_name)) process.exit(0);
  const answer = parseAnswer(input.tool_response);
  // The connector takes the slug, the link or the link's id, and answers with the slug.
  const names = [slug, artifact, artifact.split("/").pop()];
  if (answer?.slug !== slug && !names.includes(trimmed(input.tool_input?.slug))) process.exit(0);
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
    const { slug, mode, files } = manifest.publish;
    const call = {
      slug,
      base_version: answer.version,
      mode,
      files: files.filter((f) => differs.has(f.as)),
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
