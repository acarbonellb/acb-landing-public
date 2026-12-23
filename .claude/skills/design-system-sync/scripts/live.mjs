// The index, `project/design-system.json`, is the one file a sync does not
// publish as it was built: the artifact's page keeps some of its keys, and it
// names each upload (the site icon) by the id the artifact's asset store gave
// it. The build gives the repo's index, the connector's `read_file` the live
// one and its `list_assets` the uploads; what is published is their merge.
//
// The hook (verify.mjs) keeps what it sees of the live version under the
// sync's `<root>/live/`, which every run of the sync command empties. A saved
// index counts only while its sha256 is the one listed, so an index the page
// changed since, or one read in part, is an unread one. An upload is found by
// the sha256 of the file it was uploaded from, so one that a stopped sync left
// in the store is used and not made again.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The index's path in the artifact. */
export const INDEX = "project/design-system.json";
/** The folder of a sync's root that holds what was seen of the live version. */
export const LIVE = "live";

// The keys the artifact type's instructions leave to the page.
const PAGE_KEYS = ["sections", "blobs", "docs"];

const seen = (root) => join(root, LIVE, "design-system.json");
const merged = (root) => join(root, INDEX);
const assetsFile = (root) => join(root, LIVE, "assets.json");

function write(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** Keeps the index's `text` as `read_file` answered it. */
export const saveIndex = (root, text) => write(seen(root), text);

/** The live index's text when it was read, or written by `writeIndex`, with this `sha256`; else undefined. */
export function knownIndex(root, sha256) {
  for (const file of [seen(root), merged(root)]) {
    try {
      const bytes = readFileSync(file);
      if (createHash("sha256").update(bytes).digest("hex") === sha256) return bytes.toString("utf8");
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  return undefined;
}

/** Keeps the asset store's listing, `[{ id, size, type, source }]`, `source` the sha256 of the uploaded file. */
export const saveAssets = (root, assets) => write(assetsFile(root), JSON.stringify(assets, null, 2) + "\n");

/** The asset store's listing as last kept; empty when there is none. */
export function knownAssets(root) {
  try {
    return JSON.parse(readFileSync(assetsFile(root), "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}

/** The manifest's `uploads` that no asset of `assets` was uploaded from. */
export const missingUploads = (uploads, assets) => uploads.filter((u) => !assets.some((a) => a.source === u.sha256));

/**
 * `index`, the repo's, with the page's keys as `live` has them and a record
 * for each of `uploads`, all of them in `assets`. A key `live` lacks stays as
 * the repo gives it. Of two assets from the same file, the one `live` names wins.
 */
export function mergeIndex(index, live, uploads, assets) {
  const kept = PAGE_KEYS.filter((key) => Object.hasOwn(live, key)).map((key) => [key, live[key]]);
  const out = structuredClone({ ...index, ...Object.fromEntries(kept) });
  for (const { path, sha256 } of uploads) {
    const [, group, name] = /^assets\/([^/]+)\/(.+)$/.exec(path);
    const named = live.assetGroups?.[group]?.files?.[name]?.blob;
    const same = assets.filter((a) => a.source === sha256);
    const { id, size, type } = same.find((a) => a.id === named) ?? same[0];
    out.assetGroups[group].files[name] = { name, blob: id, size, type };
  }
  return out;
}

/**
 * The files of the artifact that the page's keys in `index` name. Only `docs`
 * names any: the brand book and its further sections, which someone can add on
 * the page. `sections` holds titles, and `blobs` names uploads.
 */
export const pageFiles = (index) => [index.docs?.readme, index.docs?.sections].flat();

/** Writes the merged index where the publish call takes it from; returns that path. */
export function writeIndex(root, index) {
  write(merged(root), JSON.stringify(index, null, 2) + "\n");
  return merged(root);
}
