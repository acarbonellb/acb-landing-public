// The detection hooks: run the Design System sync when a merge touched its
// sources, so no sync depends on the agent remembering it. One script, three
// triggers (see .claude/settings.json):
//
// - PostToolUse on a Bash `gh pr merge`: fetches origin/main and the synced
//   marker, then checks.
// - PostToolUse on a Bash `git fetch` or `git pull`: checks the refs that
//   call brought, with no fetch of its own.
// - SessionStart: one fetch, then checks.
//
// A failed Bash call fires PostToolUseFailure, not PostToolUse, so a failed
// merge never reaches this script. When a sync is pending (pending.mjs), it
// first checks that this clone can move the synced marker on origin. A clone
// that origin refuses can't publish, so the script ends there with no output.
// When the check gets no clear answer (no network, a timeout, a login that
// only an askpass program has), it builds
// nothing and tells the user, so the owner never misses a sync unknowingly.
// Otherwise it runs the sync command (sync.mjs) and gives the agent one
// instruction: publish the manifest. When anything fails, it tells the user
// why and gives the agent nothing. A sync already built for the same commit
// means the verification hook (verify.mjs) never moved the marker for it, so
// this script says so: that hook can't report that it didn't run. Output is
// Claude Code's hook JSON on stdout: `additionalContext` for the agent,
// `systemMessage` for the user. It exits 0 on every path, so no turn is
// blocked.
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { MAIN, shortSha, skillDir, timedOut } from "./git.mjs";
import { manifestPath, manifestStore } from "./manifest.mjs";
import { canMoveMarker, fetchMarker, TAG } from "./marker.mjs";
import { say as write } from "./output.mjs";
import { pendingSync } from "./pending.mjs";

// A cold sync (fresh worktree, install with an empty store, build) takes well
// under a minute; a warm one 2 to 3 s. This cap, the fetch's 20 s and the
// push check's 8 s stay under the hook's timeout in .claude/settings.json.
const SYNC_MS = Number(process.env.DS_DETECT_SYNC_TIMEOUT_MS) || 5 * 60_000;

let event = "PostToolUse";
const say = (parts) => write(event, parts);
const skipped = (error) => say({ user: `Design System sync check skipped: ${error}. The next trigger checks again.` });

/** Each simple command of a shell line, as words. Good enough for the commands it looks for. */
function commands(line) {
  return String(line ?? "")
    .split(/&&|\|\||[;|&\n()]/)
    .map((c) => c.trim().split(/\s+/).filter(Boolean))
    .map((words) => {
      while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
      return words;
    })
    .filter((w) => w.length);
}

// git options that take a separate value, skipped to find the subcommand.
const gitValueOptions = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
function gitSubcommand(words) {
  if (words[0] !== "git") return undefined;
  for (let i = 1; i < words.length; i++) {
    if (gitValueOptions.has(words[i])) i++;
    else if (!words[i].startsWith("-")) return words[i];
  }
  return undefined;
}

/** "merge", "fetch" or undefined for a Bash command line. */
function bashTrigger(line) {
  for (const words of commands(line)) {
    if (words[0] === "gh" && words[1] === "pr" && words[2] === "merge") return "merge";
    const sub = gitSubcommand(words);
    if (sub === "fetch" || sub === "pull") return "fetch";
  }
  return undefined;
}

/**
 * Where the sync writes the project folder: the session's scratchpad, which
 * the connector publishes from. Without one, the manifest store (the
 * sync's default) when it is inside the working directory, else an ignored
 * folder that is.
 */
function outDir(cwd, scratchpad, commit) {
  if (scratchpad) return join(scratchpad, "design-system-sync", commit);
  const inside = (dir) => {
    const r = relative(cwd, dir);
    return r === "" || (!r.startsWith("..") && !isAbsolute(r));
  };
  if (inside(manifestStore(cwd))) return undefined;
  return join(cwd, "node_modules/.cache/design-system-sync", commit);
}

/** Runs the sync command for origin/main. Returns `{ manifest }` or `{ error }`. */
function runSync(cwd, out) {
  const args = [join(skillDir, "scripts/sync.mjs"), "--ref", MAIN, ...(out ? ["--out", out] : [])];
  const r = spawnSync("node", args, { cwd, encoding: "utf8", timeout: SYNC_MS, killSignal: "SIGKILL" });
  if (timedOut(r.error) || r.signal === "SIGKILL") return { error: `it timed out after ${SYNC_MS / 1000} s` };
  if (r.status !== 0) {
    const why = String(r.stderr ?? "").trim() || r.error?.message || `exit ${r.status}`;
    return { error: why.replace(/^design-system sync failed: /, "") };
  }
  const manifest = /^manifest: (.+)$/m.exec(r.stdout)?.[1];
  if (!manifest) return { error: "it printed no manifest path" };
  return { manifest };
}

/** What to say when `commit` was already built for a sync and is still not verified, or "". */
function unverified(cwd, commit) {
  const built = statSync(manifestPath(commit, cwd), { throwIfNoEntry: false })?.mtime;
  if (!built) return "";
  const at = built.toISOString().slice(0, 16).replace("T", " ");
  return (
    `main@${shortSha(commit)} was already built for a sync on ${at} UTC and ${TAG} has not moved to it: ` +
    "the verification did not run or did not pass, unless another session is still publishing it."
  );
}

function instruction(manifest, check, warning) {
  const { slug } = manifest.publish;
  const listed = check.changed.length;
  return [
    ...(warning ? [`${warning} Tell the user.`] : []),
    `The Design System artifact is behind ${MAIN}: ${listed} listed source file(s) changed since ${TAG} (${shortSha(check.marker)}).`,
    `This hook already ran the sync command for ${manifest.ref}; the sync manifest ${manifest.path} lists what to publish.`,
    "Publish it now with the artifact connector's tools, in this order and nothing else:",
    `1. Call list_files with slug ${slug}. A hook compares the listing with the manifest and answers with a Design System message: the calls to make next or, when nothing differs, that ${TAG} moved (then go to 4). If no such message comes, the verification did not run: publish nothing and tell the user.`,
    "2. Make the calls it gives, unchanged: a read_file of the live index and a list_assets first, then a publish_files. When an asset changed, the message after list_assets gives an upload_asset to make once. Read each file a call sends before you make it.",
    `3. Call list_files with slug ${slug} again, and repeat 2 and 3 until the hook says that ${TAG} moved. If it asks again for a read or an upload you made, or for a publish for the third time, don't make that call: tell the user what it asked for, with the paths of a publish, and stop.`,
    `4. Run \`git rev-parse ${TAG}\`: it prints ${manifest.commit} when the sync is verified. On any other commit, tell the user that the sync is not verified, with the hook's reason if it gave one.`,
  ].join("\n");
}

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  event = input.hook_event_name ?? event;
  const cwd = input.cwd ?? process.cwd();
  let trigger;
  if (event === "SessionStart") trigger = "start";
  else if (event === "PostToolUse" && input.tool_name === "Bash" && !input.tool_response?.interrupted)
    trigger = bashTrigger(input.tool_input?.command);
  if (!trigger) process.exit(0);

  if (trigger !== "fetch") {
    const fetched = fetchMarker(cwd);
    if (!fetched.ok) {
      skipped(fetched.error);
      process.exit(0);
    }
  }
  const check = pendingSync(cwd);
  if (!check.pending) process.exit(0);
  const publisher = canMoveMarker(check.main, cwd);
  if (!publisher.ok) {
    if (!publisher.refused) skipped(publisher.error);
    process.exit(0);
  }
  const warning = unverified(cwd, check.main);
  const result = runSync(cwd, outDir(cwd, input.scratchpad_dir, check.main));
  if (result.error) {
    say({
      user:
        `Design System sync failed for ${MAIN} (${shortSha(check.main)}): ${result.error}\n` +
        `The artifact stays behind; ${TAG} is unchanged, so the next trigger tries again.${warning && `\n${warning}`}`,
    });
    process.exit(0);
  }
  const manifest = { ...JSON.parse(readFileSync(result.manifest, "utf8")), path: result.manifest };
  say({
    user: `Design System sync built ${manifest.ref}; the agent publishes it now.${warning && `\n${warning}`}`,
    agent: instruction(manifest, check, warning),
  });
} catch (e) {
  say({ user: `Design System sync check failed: ${e.message}. The next trigger checks again.` });
}
process.exit(0);
