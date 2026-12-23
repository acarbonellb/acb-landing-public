// The index, `project/design-system.json`, is the one file a sync does not
// publish as it was built: the artifact's page keeps some of its keys. The
// build gives the repo's index, the connector's `read_file` the live one, and
// what is published is the merge of the two.
//
// The hook (verify.mjs) keeps what it sees of the live version under the
// sync's `<root>/live/`, which every run of the sync command empties. A saved
// index counts only while its sha256 is the one listed, so an index the page
// changed since, or one read in part, is an unread one.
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

/** `index`, the repo's, with the page's keys as `live` has them. A key `live` lacks stays as the repo gives it. */
export function mergeIndex(index, live) {
  const kept = PAGE_KEYS.filter((key) => Object.hasOwn(live, key)).map((key) => [key, live[key]]);
  return { ...index, ...Object.fromEntries(kept) };
}

/** Writes the merged index where the publish call takes it from; returns that path. */
export function writeIndex(root, index) {
  write(merged(root), JSON.stringify(index, null, 2) + "\n");
  return merged(root);
}
