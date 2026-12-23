// The sync manifest: where it lives and what it holds. The sync command
// (sync.mjs) writes it; the hooks read it.
//
// It is `<git common dir>/design-system-sync/<commit>.json`, for the commit's
// full sha, so every worktree of the clone finds the same file:
//
//   {
//     "format": 4,
//     "commit": "<full sha>",
//     "ref": "main@<short sha>",            // tokens.json meta.ref
//     "artifact": "https://claude.ai/artifact/<id>",
//     "root": "<dir holding project/>",
//     "index": { "v": 3 },                   // the repo's design-system.json, whole
//     "uploads": [                           // the assets the index names, as repo files
//       { "path": "assets/Brand/icon.svg", "file": "<absolute path>", "sha256": "<64 hex>" }
//     ],
//     "files": [                             // every other file of project/, sorted
//       { "path": "project/tokens.json", "file": "<absolute path>",
//         "contentType": "application/json", "sha256": "<64 hex>" }
//     ],
//     "publish": {                           // the connector's publish_files call
//       "slug": "<uuid>", "mode": "patch",
//       "files": [{ "as": "project/tokens.json", "path": "<absolute path>" }]
//     }
//   }
//
// `index` is not a file, so it can't be published as it is: verify.mjs merges
// it with the live one (live.mjs) and writes the merge into the folder. The
// index lacks the records of `uploads`, which the same merge adds.
// `publish` lists every other file and has no `base_version`: verify.mjs
// narrows it to the files that differ from a listing, adds the index when it
// differs too, and the version listed. The connector takes each content type
// from the extension.
//
// DS_SYNC_STORE names another folder for the store, so tests never write to
// the clone's real one.
import { readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { commonDir } from "./git.mjs";

/** The manifest's format. A reader refuses another one, which an older sync command wrote. */
export const FORMAT = 4;

/** The folder holding every sync manifest of the clone at `cwd`, from any of its worktrees. */
export function manifestStore(cwd = process.cwd()) {
  const store = process.env.DS_SYNC_STORE;
  return store ? resolve(store) : join(commonDir(cwd), "design-system-sync");
}

/** The manifest's path for `commit` (a full sha), from any worktree of the clone at `cwd`. */
export function manifestPath(commit, cwd = process.cwd()) {
  return join(manifestStore(cwd), `${commit}.json`);
}

/** The manifest for `commit`, or undefined when no sync wrote one. */
export function readManifest(commit, cwd = process.cwd()) {
  try {
    return JSON.parse(readFileSync(manifestPath(commit, cwd), "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return undefined;
    throw e;
  }
}

// The content type each file is published with. The types file goes as
// plain text, as the artifact serves it.
const types = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".md": "text/markdown",
  ".ttf": "font/ttf",
  ".txt": "text/plain",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

/** The content type for a path under project/; throws on one it doesn't know. */
export function contentType(path) {
  if (path.endsWith(".d.ts")) return "text/plain";
  const type = types[extname(path)];
  if (!type) throw new Error(`no content type for ${path}: add its extension to manifest.mjs`);
  return type;
}
