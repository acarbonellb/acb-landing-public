// The synced marker: the git tag `ds-synced` on origin, at the last commit
// whose sync verified. It is force-moved and adds no commit. The
// verification hook (verify.mjs) moves it; the detection hooks read it to
// work out whether a sync is pending, and check that this clone could move it.
import { git, MAIN, NETWORK_MS, PUSH_CHECK_MS, reason, run, timedOut } from "./git.mjs";

export const TAG = "ds-synced";
const REF = `refs/tags/${TAG}`;

/** The commit the local `ds-synced` tag points at, or undefined when the clone has none. No network. */
export function readMarker(cwd = process.cwd()) {
  try {
    return git(cwd, ["rev-parse", "--verify", "--quiet", `${REF}^{commit}`]);
  } catch {
    return undefined;
  }
}

/**
 * One fetch of origin's main and the synced marker, into `origin/main` and
 * the local `ds-synced` tag, even when the tag moved on origin (a plain fetch
 * keeps a tag it already has). Returns `{ ok }`, or `{ ok: false, error }`
 * with the reason in a sentence.
 */
export function fetchMarker(cwd = process.cwd()) {
  try {
    git(cwd, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/main:refs/remotes/${MAIN}`, `+${REF}:${REF}`], NETWORK_MS);
    return { ok: true };
  } catch (e) {
    if (timedOut(e)) return { ok: false, error: `fetching origin timed out after ${NETWORK_MS / 1000} s` };
    if (/couldn't find remote ref refs\/tags\//.test(String(e.stderr ?? "")))
      return { ok: false, error: `the ${TAG} tag is not on origin` };
    return { ok: false, error: `fetching origin failed: ${reason(e)}` };
  }
}

// The push that moves the marker. Forced, because the tag is already on
// origin at an older commit; without the clone's own pre-push hooks, which
// check code and not a tag.
const pushArgs = (commit) => ["push", "--quiet", "--force", "--no-verify", "origin", `${commit}:${REF}`];

// Makes git and ssh fail where they would ask for a login. The askpass
// programs go too, since an editor's terminal sets one that opens a window.
const NO_PROMPT = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  GCM_INTERACTIVE: "never",
  SSH_ASKPASS: "false",
  SSH_ASKPASS_REQUIRE: "force",
  LC_ALL: "C", // refusals are told apart by git's English messages
};

// What a push prints when the clone has no credentials to offer, over ssh and https.
const NO_SSH_KEY = /Permission denied \([a-z,-]+\)/; // with the methods it tried
const NO_LOGIN = /could not read (Username|Password) for/;

// Those, and what it prints when origin answered that this user can't write. A
// rejected credential ("Authentication failed") is not one of them: an expired
// token of the owner looks like that.
const REFUSED = [
  /^ERROR: (Permission to .+ denied|Write access to repository not granted|Repository not found|The key you are authenticating with has been marked as read only|This repository was archived)/im,
  NO_SSH_KEY,
  /The requested URL returned error: 403/,
  NO_LOGIN,
];

/**
 * Whether the check ended for lack of credentials that an askpass program
 * could have given: VS Code's terminal sets one that logs in to GitHub. The
 * check never runs it, as it may open a window, so it can't tell.
 */
function askpassUntried(stderr, cwd) {
  const { GIT_ASKPASS, SSH_ASKPASS } = process.env;
  if (NO_SSH_KEY.test(stderr)) return Boolean(SSH_ASKPASS);
  if (!NO_LOGIN.test(stderr)) return false;
  if (GIT_ASKPASS || SSH_ASKPASS) return true;
  try {
    return git(cwd, ["config", "core.askPass"]) !== "";
  } catch {
    return false; // not set
  }
}

/**
 * Whether this clone can move `ds-synced` on origin to `commit`, asked with a
 * dry run of that push, which changes nothing. Returns `{ ok: true }`,
 * `{ ok: false, refused: true }` when origin refuses the write, or
 * `{ ok: false, error }` with the reason when there was no clear answer, such
 * as with no network, or with a login that only an askpass program has.
 */
export function canMoveMarker(commit, cwd = process.cwd()) {
  const [push, ...rest] = pushArgs(commit);
  try {
    run("git", [push, "--dry-run", ...rest], { cwd, timeout: PUSH_CHECK_MS, env: NO_PROMPT });
    return { ok: true };
  } catch (e) {
    if (timedOut(e)) return { ok: false, error: `asking origin for write access timed out after ${PUSH_CHECK_MS / 1000} s` };
    const stderr = String(e.stderr ?? "").trim();
    if (askpassUntried(stderr, cwd))
      return { ok: false, error: "asking origin for write access needs a login from the askpass program, which the check never runs" };
    if (REFUSED.some((r) => r.test(stderr))) return { ok: false, refused: true };
    // The first line has the cause: ssh failures end in git's general advice.
    return { ok: false, error: `asking origin for write access failed: ${stderr.split("\n")[0] || e.message}` };
  }
}

/**
 * Force-moves `ds-synced` on origin to `commit` (a full sha), then the local
 * tag. The local tag moves only once the push succeeded, so it never claims a
 * sync origin doesn't record. Returns `{ ok, error }`.
 */
export function moveMarker(commit, cwd = process.cwd()) {
  try {
    git(cwd, pushArgs(commit), NETWORK_MS);
  } catch (e) {
    return { ok: false, error: `pushing ${TAG} failed: ${reason(e)}` };
  }
  try {
    git(cwd, ["tag", "--force", TAG, commit]);
  } catch (e) {
    return { ok: false, error: `${TAG} was pushed but the local tag did not move: ${reason(e)}` };
  }
  return { ok: true };
}
