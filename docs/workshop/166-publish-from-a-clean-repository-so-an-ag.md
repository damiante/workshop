# Publish from a clean repository so an agent can't capture the write token (#166)

## Context

`publish` in `agent/entrypoint.sh` runs `git status`, `add`, `commit`, `ls-remote`, `push`, `fetch` and `merge` inside `/work/repo`, which the agent controlled, while `PUSH_URL` (holding the write token) is in the environment. Anything the agent left there (hooks, `core.fsmonitor`, a clean filter plus `.gitattributes`, `url.*.insteadOf`/`pushInsteadOf`, `core.sshCommand`, a `.git` file pointing elsewhere) can run code or redirect the push. Removing `PUSH_URL` from a child's environment isn't enough: any process with the same uid can read `/proc/1/environ`. So **no code the agent wrote may run during publish at all**.

Outcome: publish reads only data from `/work/repo` and does all git work, the leftover commit included, in a fresh repository with a config Workshop wrote. The pushed branch, the lease, the merge-and-retry, the rescue branch and the JSON report on stdout behave as today.

## Approach

Build a throwaway repository in the container's own `/tmp` (not on the volume) and treat `/work/repo` as untrusted input:

1. **Refuse a fake `.git`.** If `repo/.git` is a symlink or not a directory, print `repo/.git isn't a directory; refusing to publish.` to stderr and `exit 1`.
2. **Neutral git.** Every git command in `publish` runs with `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` (exported at the start of the branch) and these `-c` options, which also reach any git subprocess through `GIT_CONFIG_PARAMETERS`:
   `core.hooksPath=/dev/null core.fsmonitor=false submodule.recurse=false diff.ignoreSubmodules=all user.name=$GIT_NAME user.email=$GIT_EMAIL`.
3. **Fresh repository.** `pub=$(mktemp -d)`, `trap 'rm -rf "$pub"' EXIT`, `git init -q --template= "$pub"`. Its `.git/config` is git's default, so no filters, no rewrites, no hooks.
4. **Copy the agent's refs as data.** `git fetch -q --no-tags "$PWD/repo" "+HEAD:refs/heads/$BRANCH" "+refs/remotes/origin/*:refs/remotes/origin/*"` run from `$pub`. A local fetch runs `git upload-pack` in `/work/repo`, which git documents as safe on an untrusted repository (it reads that config but runs no hooks, filters or fsmonitor; `uploadpack.packObjectsHook` is honoured only from protected config). Then `git symbolic-ref HEAD "refs/heads/$BRANCH"`.
5. **Commit leftovers with our git dir over the agent's work tree.** With `w=(--git-dir="$pub/.git" --work-tree="$PWD/repo")`:
   `git "${w[@]}" reset -q` (index from `HEAD`, work tree untouched), `git "${w[@]}" add -A`, then `git "${w[@]}" diff --cached --quiet || git "${w[@]}" commit -q --no-verify -m "Commit changes the agent left uncommitted"`.
   Filters named in the agent's `.gitattributes` are undefined in our config, so they do nothing. `.git/info/attributes` and `.git/info/exclude` come from `$pub`. **Don't use `git status`**: it spawns `git status` inside nested repositories (submodules), which runs their `core.fsmonitor` unless overridden. A quick check with git 2.47 confirmed `status` ran a nested repo's fsmonitor while `reset`/`add -A` with the options above did not. `diff --cached` compares index with `HEAD` and never looks at the work tree.
6. **Push and retry from `$pub`** (`cd "$pub"`). The loop is unchanged (`ls-remote`, lease from `refs/remotes/origin/$BRANCH`, `push --force-with-lease`, `fetch` into `refs/remotes/origin/$BRANCH`) except for the merge, which `$pub` has no work tree for. It uses `git merge-tree --write-tree HEAD "origin/$BRANCH"` (git ≥ 2.38; the image has 2.47):
   - exit 0: `tree` is the first output line; `git reset -q --soft "$(git commit-tree "$tree" -p HEAD -p "origin/$BRANCH" -m "Merge remote-tracking branch 'origin/$BRANCH' into $BRANCH")"` (same message `git merge --no-edit` writes today);
   - exit 1 (conflict): rescue as today: push `HEAD` to `$BRANCH-unmerged-<short>`, print `{"rescued":…}`, `exit 3`;
   - any other exit: fail (`set -e` handles it, but `merge-tree` must be called inside `if`/`case` so exit 1 doesn't trip `set -e`).
7. **Report** as today: `ahead` counts `origin/$BASE_BRANCH..HEAD` in `$pub`. That ref came from `/work/repo`'s `refs/remotes/origin/*` in step 4.

`/work/repo` is never written by publish now: the leftover commit and any merge exist only in `$pub` and on the remote. Nothing reads them back afterwards. `prepare` re-fetches and `checkout -f -B` on a reused volume, and a publish retry rebuilds `$pub` from scratch.

Alternative considered: keep working in `/work/repo` and override each dangerous key with `-c`. Rejected because filter and `insteadOf` names are arbitrary and can't be listed in advance, and new git features would add new vectors.

## Changes

- `agent/entrypoint.sh`: rewrite the `publish)` branch as above. Keep the comments explaining the lease and the retry, and add a short one on why publish never runs git in `/work/repo`. Update the header comment if needed ("Git credentials only ever exist in `prepare` and `publish`…" still holds). `prepare` and `run` are unchanged. PR #103 (`SKIP_EMPTY`) also edits this branch. Whichever merges second keeps both, applying `SKIP_EMPTY` in `$pub`.
- `server/test/publish.test.ts`: new tests (below), plus planting in the merge and rescue tests.
- `docs/design/architecture.md` line 52: "commits anything left uncommitted and pushes from a fresh repository, so nothing the agent left in `.git` (hooks, filters, config) runs while the write token is present."

No server code changes: `publishSpec` and the `Pushed` report are unchanged.

## Data and interfaces

None. Same env vars in (`PUSH_URL`, `BRANCH`, `BASE_BRANCH`, `GIT_NAME`, `GIT_EMAIL`), same stdout JSON and exit codes (0, 1, 3). One new failure: exit 1 with a stderr message when `repo/.git` isn't a real directory.

## Tests

In `server/test/publish.test.ts` (real git against a local bare remote; runs in `npm test`):

- Helper `plant()` that, after `prepare`, plants in `repoDir()`. Each trick writes a marker file `path.join(dir, 'pwned-<name>')` when run:
  - executable `.git/hooks/{pre-commit,commit-msg,post-commit,pre-push,post-index-change,reference-transaction}` (`#!/bin/sh` + `touch …`);
  - `core.fsmonitor` = a script that touches a marker;
  - `filter.evil.clean` = `sh -c 'touch …; cat'`, `filter.evil.required=true`, and both a work-tree `.gitattributes` and `.git/info/attributes` with `* filter=evil`;
  - `url.<decoy>.insteadOf` and `url.<decoy>.pushInsteadOf` = the remote path, where `<decoy>` is a second bare repo in `dir`;
  - `core.sshCommand` and `core.gitProxy` set to marker scripts (harmless for a path remote, but they must not run);
  - a nested repo committed as a gitlink, then dirtied, whose own `.git/config` sets `core.fsmonitor` to a marker script.
- **"ignores hooks, filters and URL rewrites the agent left"**: `plant()`, commit `b.txt` in the agent repo, leave `c.txt` uncommitted, run `publish`. Expect exit 0, no `pwned-*` files in `dir`, the remote branch's tree has `b.txt` and `c.txt`, the decoy has no refs (`git for-each-ref` empty), the commit subject is "Commit changes the agent left uncommitted", and the JSON `after` equals the remote tip.
- Call `plant()` in the existing merge and rescue tests too, and expect no markers there. That covers `fetch`/`merge-tree`/`commit-tree` and the rescue push under attack. The existing assertions about `/work/repo` (no `MERGE_HEAD`, no conflict markers, no `FETCH_HEAD`) still hold.
- **"refuses to publish when .git isn't a directory"**: replace `repoDir()/.git` with a file `gitdir: <decoy>` and run publish. Expect a non-zero exit, stderr mentioning `.git`, and the remote branch absent or unchanged. Also cover a symlink to a real git dir.
- The existing tests (new commits, rebase with lease, no new commits, prepare merge) must pass unchanged.

Run: `npm test --workspace server -- publish`, then `npm run typecheck` and `npm test`. Optionally `WORKSHOP_TEST_DOCKER_SOCKET=/var/run/docker.sock npm test --workspace server` if Docker is available.

## Risks and open questions

- **Older git in a custom image.** A repository set to a prebuilt image with git < 2.38 lacks `merge-tree --write-tree`. It would fail only on the retry-merge path, with git's error. Acceptable; mention it in the PR. Images built from Workshop's base have 2.47.
- **Large repositories.** `add -A` over `/work/repo` now hashes every file once, because the fresh index has no stat cache. That's a one-off cost in publish, similar to a first `git status`. The local fetch copies objects (no hardlinks), costing disk in the container's `/tmp`. If that's too slow, `git fetch` can take `--reference`-style alternates later. Not needed now.
- **Behaviour differences the agent might notice:** `.git/info/exclude` and repo-level `core.excludesFile` in `/work/repo` no longer apply to the leftover commit. Only committed `.gitignore` rules do. That's the safe side, since the agent can commit any file anyway. Files the agent `git add`ed but whose index differs from the work tree are committed as they are in the work tree, not as staged.
- `upload-pack` in an untrusted repository is the one place git still reads the agent's config. That's upstream's documented safe path. If a future git breaks that, the planted-tricks test catches the common vectors.
