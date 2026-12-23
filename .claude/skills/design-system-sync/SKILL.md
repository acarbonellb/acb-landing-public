---
name: design-system-sync
description: Publish the Design System artifact on claude.ai. Use when a hook says the Design System is behind origin/main, or to run the same sync by hand after a failed one is fixed.
---

# Design System sync

The Design System artifact (`artifact` in [`sources.json`](sources.json)) is generated from `origin/main` by the sync command. Hooks in `.claude/settings.json` keep it current:

- `scripts/detect.mjs`, after a `gh pr merge`, a `git fetch` or `git pull`, and at session start. When a file of `sources.json` changed between the `ds-synced` tag and `origin/main`, it runs the sync command and gives you the instruction below.
- `scripts/verify.mjs`, after the artifact connector's `list_files` on the artifact. It compares every sha256 with the sync manifest of the commit the local `origin/main` points at. On a full match it moves `ds-synced` to that commit and pushes it. Otherwise it gives you the `publish_files` call that closes the gap. A manifest of any other commit never moves the tag.

The sync is done when `verify.mjs` reports `ds-synced moved to <commit> and pushed`. Only that hook moves the tag.

## When a hook gives the instruction

The instruction names the artifact's slug (`slug` in `sources.json`) and the sync manifest. The connector's tools end in `__list_files` and `__publish_files`; the server part of their names depends on the client. Follow these steps in order, with no other artifact call in between:

1. **List**: `list_files` with the slug. `verify.mjs` answers with the `publish_files` call to make: the files that differ, any `remove`, and the listed version as `base_version`. When nothing differs it moves the tag; go to step 4.
2. **Publish**: read each file the call sends, then make the call unchanged. If you can't read one of them (the font), leave the sync there and tell the user which file.
3. **List again**, with the same slug. `verify.mjs` moves the tag when every file matches.
4. **Check the marker**: `git rev-parse ds-synced` prints the manifest's `commit`. On any other commit, tell the user that the sync is not verified, with the reason `verify.mjs` gave or that it gave none.

Every `list_files` brings a message from `verify.mjs`. When one brings none, the hook did not run: publish nothing more, and tell the user that the verification did not run. The first thing to check is whether the matcher in `.claude/settings.json` still fits the tool's name.

`verify.mjs` can also report:

- **Files that still differ after the publish**, or a refused publish: list again and make the call it gives, once. If that fails too, run the manual sync below once, then tell the user which paths differ.
- **Matched, but the tag push failed**: tell the user the reason it gives. The next trigger syncs again.
- **Unknown shape**: tell the user. The connector's answer changed, and `verify.mjs` and its fixture need an update in a pull request.

When the instruction says that the same commit **was already built for a sync** and `ds-synced` has not moved to it, tell the user, then follow the steps.

When `detect.mjs` reports a failed sync instead, it gives the user the reason and you nothing. Fix the cause in a pull request; once merged, the next trigger syncs.

## Manual sync

The same sync the hook runs, for after a fix or when the user asks. From any worktree of the clone:

1. Fetch what `detect.mjs` fetches:
   `git fetch --quiet --no-tags origin +refs/heads/main:refs/remotes/origin/main +refs/tags/ds-synced:refs/tags/ds-synced`
2. Run the sync command for `origin/main`, writing into your scratchpad:
   `node .claude/skills/design-system-sync/scripts/sync.mjs --ref origin/main --out <scratchpad>/design-system-sync/$(git rev-parse origin/main)`
   Done when it exits 0; its last line is `manifest: <path>`. On exit 1 it prints the reason: fix that in a pull request first.
3. Follow the steps and act on the reports exactly as in [When a hook gives the instruction](#when-a-hook-gives-the-instruction).

## Known limits

- **A changed site icon fails the sync** until the icon is uploaded to the artifact as an asset and its new blob, size and sha256 are recorded in `index.json`, in a pull request. The artifact type keeps images as uploads, not files (#156).
- **The sync writes `project/design-system.json` whole** from `index.json`, so an edit made on the artifact's page is overwritten by the next sync. Make edits in the repo (#157).
