import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// The detection hooks, run as Claude Code runs them: the hook input on stdin,
// JSON on stdout. Every git call goes to a throwaway clone whose origin is a
// bare repo in a temp folder, never to GitHub. The clone's commits carry a
// stub build.mjs, so the real sync command runs end to end in seconds.
const hook = resolve(__dirname, "scripts/detect.mjs");
const fixture = (name: string) => JSON.parse(readFileSync(resolve(__dirname, "scripts/fixtures", name), "utf8"));
const bash = fixture("bash-post-tool-use.json");
const sessionStart = fixture("session-start.json");
const artifact = "https://claude.ai/artifact/9dpLiwikKeXPNuD9Cj4uUz";
const slug = "45ed0f31-3d7e-4dd6-8fc0-3be894dbd09f";
const skillDir = ".claude/skills/design-system-sync";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function write(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

// A build.mjs that writes the index and a one-file project folder, as the real one writes many.
const stubBuild = `import { mkdirSync, writeFileSync } from "node:fs";
const [out, , index] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
writeFileSync(index, "{}\\n");
writeFileSync(out + "/README.md", "# Stub\\n");
`;
// The build.mjs from before the index was kept apart from the folder.
const oldBuild = `import { mkdirSync, writeFileSync } from "node:fs";
const out = process.argv[2];
mkdirSync(out, { recursive: true });
writeFileSync(out + "/design-system.json", "{}\\n");
`;

/** Writes the files of a commit with the sync pipeline (or without it). */
function populate(clone: string, { pipeline = true, slugged = true, build = stubBuild } = {}) {
  write(clone, "package.json", '{ "name": "stub", "private": true }\n');
  write(clone, "src/app/globals.css", "a {}\n");
  write(clone, "src/shared/profile.ts", "export {};\n");
  write(clone, "notes.txt", "unlisted\n");
  write(
    clone,
    `${skillDir}/sources.json`,
    JSON.stringify({
      artifact,
      ...(slugged && { slug }),
      tokens: ["src/app/globals.css"],
      content: ["src/shared/profile.ts"],
      skill: [`${skillDir}/scripts/build.mjs`],
    }),
  );
  write(clone, `${skillDir}/scripts/build.mjs`, build);
  write(clone, `${skillDir}/index.json`, JSON.stringify({ uploads: { "assets/Brand/icon.svg": "src/app/globals.css" } }));
  if (pipeline) {
    write(clone, `${skillDir}/scripts/sync.mjs`, "// the sync command\n");
    write(clone, `${skillDir}/scripts/manifest.mjs`, "// the manifest\n");
  }
}

/**
 * A clone whose origin is a bare repo. `ds-synced` is at the first commit on
 * both; origin/main is a second commit that changes `change` (a listed file
 * by default). The scratchpad is a folder of its own.
 */
function repo({ change = "src/app/globals.css", pipeline = true, slugged = true, build = stubBuild } = {}) {
  const base = mkdtempSync(join(tmpdir(), "ds-detect-"));
  dirs.push(base);
  const origin = join(base, "origin.git");
  const clone = join(base, "clone");
  const scratchpad = join(base, "scratchpad");
  mkdirSync(scratchpad);
  git(base, "init", "--quiet", "--bare", "-b", "main", origin);
  git(base, "init", "--quiet", "-b", "main", clone);
  git(clone, "remote", "add", "origin", origin);
  populate(clone, { pipeline, slugged, build });
  git(clone, "add", "-A");
  git(clone, "commit", "--quiet", "-m", "synced");
  const synced = git(clone, "rev-parse", "HEAD");
  git(clone, "tag", "ds-synced", synced);
  git(clone, "push", "--quiet", "origin", "main", "refs/tags/ds-synced");
  write(clone, change, "changed\n");
  git(clone, "commit", "--quiet", "-am", "change");
  const main = git(clone, "rev-parse", "HEAD");
  git(clone, "push", "--quiet", "origin", "main");
  return { base, origin, clone, scratchpad, synced, main };
}

type Out = { systemMessage?: string; hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };

function run(stdin: unknown, env: Record<string, string> = {}) {
  const r = spawnSync("node", [hook], {
    input: JSON.stringify(stdin),
    encoding: "utf8",
    timeout: 120_000,
    // Without the askpass program of the terminal that runs the tests.
    env: { ...process.env, GIT_ASKPASS: "", SSH_ASKPASS: "", ...env },
  });
  // A hook killed by the time limit printed nothing, which a test may expect.
  if (r.error) throw r.error;
  return { status: r.status, stderr: r.stderr, out: (r.stdout.trim() ? JSON.parse(r.stdout) : undefined) as Out | undefined };
}

const context = (out?: Out) => out?.hookSpecificOutput?.additionalContext ?? "";
const atStart = (clone: string, scratchpad: string) => ({ ...sessionStart, cwd: clone, scratchpad_dir: scratchpad });
const manifestIn = (text: string) => /sync manifest (\S+\.json)/.exec(text)?.[1] ?? "";

describe("the session-start hook", () => {
  it("syncs origin/main and instructs the agent when a listed file changed", () => {
    const { clone, scratchpad, main } = repo();
    const { status, out, stderr } = run(atStart(clone, scratchpad));
    expect(status, stderr).toBe(0);
    expect(out?.hookSpecificOutput?.hookEventName).toBe("SessionStart");
    const text = context(out);
    const path = manifestIn(text);
    // Its first sync, so no earlier one is unverified.
    expect(out?.systemMessage).not.toMatch(/did not run/);
    expect(text).not.toMatch(/did not run or did not pass/);
    expect(path).toContain(main);
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    expect(manifest.commit).toBe(main);
    expect(manifest.root.startsWith(scratchpad)).toBe(true);
    expect(existsSync(join(manifest.root, "project/README.md"))).toBe(true);
    expect(text).toMatch(new RegExp(`^1\\. .*list_files.*${slug}`, "m"));
    expect(text).toMatch(/^2\. .*publish_files/m);
    expect(text).toMatch(/^3\. .*list_files/m);
    expect(text).toMatch(new RegExp(`^4\\. .*git rev-parse .*ds-synced.*${main}`, "m"));
  });

  it("says that a sync already built for the same commit never moved ds-synced", () => {
    const { clone, scratchpad, main } = repo();
    // The manifest that an earlier sync left. A real one here would double the test's time.
    write(clone, `.git/design-system-sync/${main}.json`, "{}\n");
    const { out } = run(atStart(clone, scratchpad));
    for (const text of [out?.systemMessage ?? "", context(out)]) {
      expect(text).toMatch(/did not run or did not pass/);
      expect(text).toContain(main.slice(0, 7));
    }
    // It still syncs.
    expect(manifestIn(context(out))).toContain(main);
  });

  it("says nothing of an unverified sync once a later commit is the one to sync", () => {
    const { base, origin, clone, scratchpad } = repo();
    run(atStart(clone, scratchpad));
    mergeElsewhere(base, origin, "src/app/globals.css");
    const { out } = run(atStart(clone, scratchpad));
    expect(out?.systemMessage).not.toMatch(/did not run/);
  });

  it("tells the user why, and the agent nothing, when origin/main names no slug to publish to", () => {
    const { clone, scratchpad } = repo({ slugged: false });
    const { out } = run(atStart(clone, scratchpad));
    expect(context(out)).toBe("");
    expect(out?.systemMessage).toMatch(/no slug/);
  });

  it("tells the user why, and the agent nothing, when origin/main builds the index as a file to publish", () => {
    const { clone, scratchpad } = repo({ build: oldBuild });
    const { out } = run(atStart(clone, scratchpad));
    expect(context(out)).toBe("");
    expect(out?.systemMessage).toMatch(/overwrite the keys the artifact's page owns/);
  });

  it("drops what an earlier sync of the same commit saw of the live version", () => {
    const { clone, scratchpad, main } = repo();
    run(atStart(clone, scratchpad));
    const seen = join(scratchpad, "design-system-sync", main, "live/design-system.json");
    write(dirname(seen), "design-system.json", "{}");
    run(atStart(clone, scratchpad));
    expect(existsSync(seen)).toBe(false);
  });

  it("counts a content file", () => {
    const { clone, scratchpad, main } = repo({ change: "src/shared/profile.ts" });
    expect(manifestIn(context(run(atStart(clone, scratchpad)).out))).toContain(main);
  });

  it("stays silent when no listed file changed", () => {
    const { clone, scratchpad } = repo({ change: "notes.txt" });
    const { status, out } = run(atStart(clone, scratchpad));
    expect(status).toBe(0);
    expect(out).toBeUndefined();
  });

  it("picks up a merge it has not fetched yet", () => {
    const { base, origin, clone, scratchpad } = repo({ change: "notes.txt" });
    const other = join(base, "other");
    git(base, "clone", "--quiet", origin, other);
    write(other, "src/app/globals.css", "merged on the web\n");
    git(other, "commit", "--quiet", "-am", "web merge");
    git(other, "push", "--quiet", "origin", "main");
    const merged = git(other, "rev-parse", "HEAD");
    expect(manifestIn(context(run(atStart(clone, scratchpad)).out))).toContain(merged);
  });

  it("tells the user why, and the agent nothing, when origin/main has no sync pipeline", () => {
    const { clone, scratchpad, main } = repo({ pipeline: false });
    const { status, out } = run(atStart(clone, scratchpad));
    expect(status).toBe(0);
    expect(context(out)).toBe("");
    expect(out?.systemMessage).toContain(main.slice(0, 7));
    expect(out?.systemMessage).toMatch(/sync pipeline/);
    expect(existsSync(join(scratchpad, "design-system-sync"))).toBe(false);
  });

  it("reports a failed fetch and gives no instruction", () => {
    const { clone, scratchpad } = repo();
    git(clone, "remote", "set-url", "origin", join(clone, "missing.git"));
    const { status, out } = run(atStart(clone, scratchpad));
    expect(status).toBe(0);
    expect(context(out)).toBe("");
    expect(out?.systemMessage).toMatch(/fetching origin failed/);
  });

  it("reports a ds-synced tag missing on origin and gives no instruction", () => {
    const { origin, clone, scratchpad } = repo();
    git(origin, "tag", "-d", "ds-synced");
    const { status, out } = run(atStart(clone, scratchpad));
    expect(status).toBe(0);
    expect(context(out)).toBe("");
    expect(out?.systemMessage).toMatch(/ds-synced tag is not on origin/);
  });
});

/** A Bash PostToolUse input for `command`, run from `clone`. */
const afterBash = (clone: string, scratchpad: string, command: string) => ({
  ...bash,
  cwd: clone,
  scratchpad_dir: scratchpad,
  tool_input: { ...bash.tool_input, command },
});

/** Pushes a change to `path` from a second clone, as a merge on GitHub's web page does. */
function mergeElsewhere(base: string, origin: string, path: string) {
  const other = join(base, "other");
  git(base, "clone", "--quiet", origin, other);
  write(other, path, "merged elsewhere\n");
  git(other, "commit", "--quiet", "-am", "merge");
  git(other, "push", "--quiet", "origin", "main");
  return git(other, "rev-parse", "HEAD");
}

describe("the merge hook", () => {
  it("fetches and instructs the agent when the merge changed a listed file", () => {
    const { base, origin, clone, scratchpad } = repo({ change: "notes.txt" });
    const merged = mergeElsewhere(base, origin, "src/app/globals.css");
    const { status, out } = run(afterBash(clone, scratchpad, "gh pr merge 12 --squash --delete-branch"));
    expect(status).toBe(0);
    expect(out?.hookSpecificOutput?.hookEventName).toBe("PostToolUse");
    expect(manifestIn(context(out))).toContain(merged);
  });

  it("stays silent when the merge changed no listed file", () => {
    const { base, origin, clone, scratchpad } = repo({ change: "notes.txt" });
    mergeElsewhere(base, origin, "notes.txt");
    const { status, out } = run(afterBash(clone, scratchpad, "gh pr merge 12 --squash"));
    expect(status).toBe(0);
    expect(out).toBeUndefined();
  });

  it("does nothing after a failed merge, which Claude Code sends as PostToolUseFailure", () => {
    const { clone, scratchpad } = repo();
    const failed = {
      ...afterBash(clone, scratchpad, "gh pr merge 12 --squash"),
      hook_event_name: "PostToolUseFailure",
      tool_response: undefined,
      error: "Exit code 1\nX Pull request is not mergeable",
    };
    const { status, out } = run(failed);
    expect(status).toBe(0);
    expect(out).toBeUndefined();
  });

  it("does nothing after an unrelated Bash command, even with a sync pending", () => {
    const { clone, scratchpad } = repo();
    for (const command of ["git status", "gh pr view 12", "echo git fetch", "ls"]) {
      const { status, out } = run(afterBash(clone, scratchpad, command));
      expect(status).toBe(0);
      expect(out, command).toBeUndefined();
    }
    expect(existsSync(join(scratchpad, "design-system-sync"))).toBe(false);
  });
});

describe("the fetch and pull hook", () => {
  it("instructs the agent from the refs a fetch brought, with no fetch of its own", () => {
    const { base, origin, clone, scratchpad } = repo({ change: "notes.txt" });
    const merged = mergeElsewhere(base, origin, "src/app/globals.css");
    git(clone, "fetch", "--quiet", "origin");
    git(clone, "remote", "set-url", "origin", join(base, "unreachable.git"));
    git(clone, "remote", "set-url", "--push", "origin", origin);
    const { status, out } = run(afterBash(clone, scratchpad, "git fetch origin"));
    expect(status).toBe(0);
    expect(manifestIn(context(out))).toContain(merged);
  });

  it("acts on a pull and on git -C ... fetch inside a longer command", () => {
    const { clone, scratchpad, main } = repo();
    for (const command of ["git pull --ff-only", `cd x && git -C ${clone} fetch --prune`]) {
      expect(manifestIn(context(run(afterBash(clone, scratchpad, command)).out)), command).toContain(main);
    }
  });

  it("stays silent when the fetch brought no change to a listed file", () => {
    const { base, origin, clone, scratchpad } = repo({ change: "notes.txt" });
    mergeElsewhere(base, origin, "src/app/globals.css");
    // Not fetched: the hook sees only the refs the call brought, here none.
    const { status, out } = run(afterBash(clone, scratchpad, "git fetch origin"));
    expect(status).toBe(0);
    expect(out).toBeUndefined();
  });

  it("reports a ds-synced tag missing in the clone and gives no instruction", () => {
    const { clone, scratchpad } = repo();
    git(clone, "tag", "-d", "ds-synced");
    const { status, out } = run(afterBash(clone, scratchpad, "git pull"));
    expect(status).toBe(0);
    expect(context(out)).toBe("");
    expect(out?.systemMessage).toMatch(/ds-synced tag is not in this clone/);
  });
});

/**
 * Makes `clone` reach origin's receive-pack through a shell script, the way a
 * push runs the remote's side: `body` answers, and "$@" is the repo. Returns a
 * reader of how many pushes reached it.
 */
function remoteAnswers(base: string, clone: string, body: string) {
  const script = join(base, "receive-pack.sh");
  const log = join(base, "pushes.log");
  writeFileSync(script, `#!/bin/sh\necho push >> '${log}'\n${body}\n`, { mode: 0o755 });
  git(clone, "config", "remote.origin.receivepack", script);
  return () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0);
}
const refuses = (message: string) => `echo '${message}' >&2; exit 1`;
const accepts = 'exec git-receive-pack "$@"';

describe("the check that this clone can publish", () => {
  it.each([
    ["a GitHub user without write access", "ERROR: Permission to acarbonellb/acb-landing-public.git denied to someone."],
    ["a read-only deploy key", "ERROR: The key you are authenticating with has been marked as read only."],
    ["no SSH key", "git@example.invalid: Permission denied (publickey)."],
  ])("prints nothing and builds nothing when origin refuses the push: %s", (_, message) => {
    const { base, clone, scratchpad } = repo();
    const pushes = remoteAnswers(base, clone, refuses(message));
    for (const input of [atStart(clone, scratchpad), afterBash(clone, scratchpad, "git fetch")]) {
      const { status, out } = run(input);
      expect(status).toBe(0);
      expect(out).toBeUndefined();
    }
    expect(pushes()).toBe(2);
    expect(existsSync(join(scratchpad, "design-system-sync"))).toBe(false);
  });

  it("syncs when origin accepts the push, and moves no tag", () => {
    const { base, origin, clone, scratchpad, synced, main } = repo();
    const pushes = remoteAnswers(base, clone, accepts);
    expect(manifestIn(context(run(atStart(clone, scratchpad)).out))).toContain(main);
    expect(pushes()).toBe(1);
    expect(git(origin, "rev-parse", "ds-synced")).toBe(synced);
    expect(git(clone, "rev-parse", "ds-synced")).toBe(synced);
  });

  it("doesn't ask origin when no sync is pending", () => {
    const { base, clone, scratchpad } = repo({ change: "notes.txt" });
    const pushes = remoteAnswers(base, clone, accepts);
    expect(run(atStart(clone, scratchpad)).out).toBeUndefined();
    expect(run(afterBash(clone, scratchpad, "git fetch")).out).toBeUndefined();
    expect(pushes()).toBe(0);
  });

  it("runs no pre-push hook of the clone", () => {
    const { clone, scratchpad, main } = repo();
    write(clone, ".git/hooks/pre-push", "#!/bin/sh\nexit 1\n");
    chmodSync(join(clone, ".git/hooks/pre-push"), 0o755);
    expect(manifestIn(context(run(atStart(clone, scratchpad)).out))).toContain(main);
  });

  it("tells the user, and builds nothing, when origin can't be reached", () => {
    const { base, clone, scratchpad } = repo();
    remoteAnswers(base, clone, refuses("ssh: Could not resolve hostname github.com: Name or service not known"));
    const { status, out } = run(afterBash(clone, scratchpad, "git fetch"));
    expect(status).toBe(0);
    expect(context(out)).toBe("");
    expect(out?.systemMessage).toMatch(/check skipped: .*Could not resolve hostname/);
    expect(existsSync(join(scratchpad, "design-system-sync"))).toBe(false);
  });

  it("tells the user when origin doesn't answer in time", () => {
    const { base, clone, scratchpad } = repo();
    remoteAnswers(base, clone, "exec sleep 30");
    const { out } = run(afterBash(clone, scratchpad, "git fetch"), { DS_DETECT_PUSH_TIMEOUT_MS: "300" });
    expect(context(out)).toBe("");
    expect(out?.systemMessage).toMatch(/check skipped: .*timed out after 0\.3 s/);
  });

  describe("when the push would prompt for a login", () => {
    /** Runs the hook on a clone whose origin asks for a login over HTTP, with no credentials to offer. */
    async function runWithoutLogin(prepare: (clone: string, askpass: string) => Record<string, string>) {
      const { base, clone, scratchpad } = repo();
      // A server in a process of its own, because run() blocks this one.
      const server = spawn("node", [
        "-e",
        `require("node:http").createServer((q, r) => r.writeHead(401, { "WWW-Authenticate": 'Basic realm="x"' }).end())
          .listen(0, "127.0.0.1", function () { console.log(this.address().port); });`,
      ]);
      try {
        const port = String((await once(server.stdout, "data"))[0]).trim();
        git(clone, "remote", "set-url", "origin", `http://127.0.0.1:${port}/repo.git`);
        git(clone, "config", "credential.helper", "");
        const asked = join(base, "asked");
        const askpass = join(base, "askpass.sh");
        writeFileSync(askpass, `#!/bin/sh\ntouch '${asked}'\nexec sleep 30\n`, { mode: 0o755 });
        const { out } = run(afterBash(clone, scratchpad, "git fetch"), prepare(clone, askpass));
        expect(existsSync(asked)).toBe(false);
        expect(existsSync(join(scratchpad, "design-system-sync"))).toBe(false);
        return out;
      } finally {
        server.kill();
      }
    }

    it("prints nothing without an askpass program", async () => {
      expect(await runWithoutLogin(() => ({}))).toBeUndefined();
    });

    it.each<[string, (clone: string, askpass: string) => Record<string, string>]>([
      ["GIT_ASKPASS", (_, askpass) => ({ GIT_ASKPASS: askpass })],
      ["SSH_ASKPASS", (_, askpass) => ({ SSH_ASKPASS: askpass })],
      [
        "git's config",
        (clone, askpass) => {
          git(clone, "config", "core.askPass", askpass);
          return {};
        },
      ],
    ])("tells the user, and asks nobody, with an askpass program in %s", async (_, prepare) => {
      const out = await runWithoutLogin(prepare);
      expect(context(out)).toBe("");
      expect(out?.systemMessage).toMatch(/^Design System sync check skipped: .*askpass program.*\.$/);
    });
  });

  it("tells the user when ssh has no key and an askpass program could unlock one", () => {
    const { base, clone, scratchpad } = repo();
    remoteAnswers(base, clone, refuses("git@example.invalid: Permission denied (publickey)."));
    const { out } = run(afterBash(clone, scratchpad, "git fetch"), { SSH_ASKPASS: "/bin/false" });
    expect(context(out)).toBe("");
    expect(out?.systemMessage).toMatch(/check skipped: .*askpass program/);
  });
});

describe("where the sync writes", () => {
  it("writes into the session's scratchpad, one folder per commit", () => {
    const { clone, scratchpad, main } = repo();
    const manifest = JSON.parse(readFileSync(manifestIn(context(run(afterBash(clone, scratchpad, "git fetch")).out)), "utf8"));
    expect(manifest.root).toBe(join(scratchpad, "design-system-sync", main));
    expect(existsSync(join(scratchpad, "design-system-sync", main, "project/README.md"))).toBe(true);
  });

  it("falls back to an ignored folder inside the working directory without a scratchpad", () => {
    const { clone, main } = repo();
    git(clone, "worktree", "add", "--quiet", "--detach", join(clone, "../linked"), "HEAD");
    const linked = join(clone, "../linked");
    const input: Record<string, unknown> = afterBash(linked, "", "git fetch");
    delete input.scratchpad_dir;
    const manifest = JSON.parse(readFileSync(manifestIn(context(run(input).out)), "utf8"));
    expect(manifest.commit).toBe(main);
    expect(manifest.root).toBe(join(linked, "node_modules/.cache/design-system-sync", main));
  });
});

describe("the settings entries", () => {
  const settings = JSON.parse(readFileSync(resolve(__dirname, "../../settings.json"), "utf8"));
  type Hook = { command: string; timeout?: number };
  type Entry = { matcher?: string; hooks: Hook[] };
  const detecting = (event: string, matcher?: string): Hook[] =>
    ((settings.hooks[event] ?? []) as Entry[])
      .filter((e) => e.matcher === matcher)
      .flatMap((e) => e.hooks)
      .filter((h) => h.command.includes("scripts/detect.mjs"));

  it("run the hook after every Bash call and at every session start", () => {
    expect(detecting("PostToolUse", "Bash")).toHaveLength(1);
    expect(detecting("SessionStart")).toHaveLength(1);
  });

  it("give every hook a timeout, the detection hooks one a little longer than the fetch, the push check and the sync's 5 minutes", () => {
    for (const entries of Object.values(settings.hooks) as Entry[][])
      for (const h of entries.flatMap((e) => e.hooks)) expect(h.timeout, h.command).toBeGreaterThan(0);
    for (const h of [...detecting("PostToolUse", "Bash"), ...detecting("SessionStart")]) {
      expect(h.timeout).toBeGreaterThan(5 * 60 + 20 + 8);
      expect(h.timeout).toBeLessThanOrEqual(6 * 60);
    }
  });
});
