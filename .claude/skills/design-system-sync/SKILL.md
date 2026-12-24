---
name: design-system-sync
description: Publish the Design System artifact on claude.ai. Use when a hook says the Design System is behind origin/main, or to run the same sync by hand after a failed one is fixed.
---

# Design System sync

The Design System artifact (`artifact` in [`sources.json`](sources.json)) is generated from `origin/main` by the sync command. Hooks in `.claude/settings.json` keep it current:

- `scripts/detect.mjs`, after a `gh pr merge`, a `git fetch` or `git pull`, and at session start. When a file of `sources.json` changed between the `ds-synced` tag and `origin/main`, it asks origin for write access with a dry-run push of `ds-synced`, then runs the sync command and gives you the instruction below. A clone that origin refuses gets no build and no output. When the check gets no clear answer, for example because the login comes from an askpass program, which it never runs, it builds nothing and tells the user in one line.
- `scripts/verify.mjs`, after the artifact connector's `list_files` and `list_assets` on the artifact, and its `read_file` of the index. It compares every sha256 with the sync manifest of the commit the local `origin/main` points at. On a full match it moves `ds-synced` to that commit and pushes it. Otherwise it gives you the next calls towards one. A manifest of any other commit never moves the tag.

The index, `project/design-system.json`, is a merge: the artifact's page owns its `sections`, `blobs` and `docs`, and the repo owns the rest. The site icon is an upload in the artifact's asset store, which the index names by its id. A file only the page's `docs` names, such as a section of the brand book added there, stays in the artifact. Only `verify.mjs` writes the index, from the live index and the asset listing you get for it.

The sync is done when `verify.mjs` reports `ds-synced moved to <commit> and pushed`. Only that hook moves the tag.

## When a hook gives the instruction

The instruction names the artifact's slug (`slug` in `sources.json`) and the sync manifest. The connector's tools end in the names used here, as in `__list_files`; the server part before that depends on the client. Follow these steps in order, with no other artifact call in between:

1. **List**: `list_files` with the slug. `verify.mjs` answers with the calls to make next. When nothing differs it moves the tag instead; go to step 4.
2. **Make those calls** unchanged. Read each file a call sends first; if you can't read one of them (the font), leave the sync there and tell the user which file.
   - `read_file` of the index, when the live one has not been read since it last changed. `verify.mjs` keeps the answer and says nothing.
   - `list_assets`, once per sync. When the repo's icon has no upload in it, `verify.mjs` answers with the `upload_asset` call. Make it once, then call `list_assets` again.
   - `publish_files`, with the files that differ, any `remove`, and the listed version as `base_version`.
3. **List again**, with the same slug, and repeat steps 2 and 3 until `verify.mjs` reports that the tag moved.
4. **Check the marker**: `git rev-parse ds-synced` prints the manifest's `commit`. On any other commit, tell the user that the sync is not verified, with the reason `verify.mjs` gave or that it gave none.

Every `list_files` brings a message from `verify.mjs`. When one brings none, the hook did not run: publish nothing more, and tell the user that the verification did not run. The first thing to check is whether the matcher in `.claude/settings.json` still fits the tool's name.

`verify.mjs` can also report:

- **Files that still differ after a publish**, also after a refused one: make the call it gives. When it asks for a publish for the third time, don't make that call: tell the user which paths differ, and stop.
- **The same read or upload asked for again** right after you made it: don't make that call. Tell the user that the hook does not see the call, or that the artifact lists something else than what you read or sent, and stop. The first thing to check is again the matcher.
- **A live index that is not a JSON object**: tell the user. The page's keys can't be kept, so the index has to be repaired in the artifact first.
- **Matched, but the tag push failed**: tell the user the reason it gives. The next trigger syncs again.
- **Unknown shape**: tell the user. The connector's answer changed, and `verify.mjs` and its fixture need an update in a pull request.

When the instruction says that the same commit **was already built for a sync** and `ds-synced` has not moved to it, tell the user, then follow the steps.

When `detect.mjs` reports a failed sync instead, it gives the user the reason and you nothing. Fix the cause in a pull request; once merged, the next trigger syncs. When it reports a **skipped check**, it got no clear answer from origin (no network, a timeout, a rejected login) and built nothing: the next trigger checks again.

## Manual sync

The same sync the hook runs, for after a fix or when the user asks. From any worktree of the clone:

1. Fetch what `detect.mjs` fetches:
   `git fetch --quiet --no-tags origin +refs/heads/main:refs/remotes/origin/main +refs/tags/ds-synced:refs/tags/ds-synced`
2. Run the sync command for `origin/main`, writing into your scratchpad:
   `node .claude/skills/design-system-sync/scripts/sync.mjs --ref origin/main --out <scratchpad>/design-system-sync/$(git rev-parse origin/main)`
   Done when it exits 0; its last line is `manifest: <path>`. On exit 1 it prints the reason: fix that in a pull request first.
3. Follow the steps and act on the reports exactly as in [When a hook gives the instruction](#when-a-hook-gives-the-instruction).

## Known limits

- **Write access to `origin` stands for the right to publish.** Someone whose `origin` is their own fork with the `ds-synced` tag passes the check, and still can't publish to the artifact.
- **The upload a changed icon replaces stays in the asset store**, named by nothing. The artifact type leaves deleting an upload to the user.
- **An edit made on the artifact's page to anything but the index's `sections`, `blobs` and `docs`, and the files only that `docs` names,** is overwritten by the next sync, an asset added to a group there included. Make those edits in the repo.
