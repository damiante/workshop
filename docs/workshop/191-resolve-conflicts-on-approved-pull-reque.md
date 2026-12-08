# 191 — Resolve conflicts on approved pull requests from other people with the Merge agent

## Context

OPR-02 (#210) merges an approved outside pull request (`tickets.kind = 'pr'`) through the API. A conflict waits for ever behind the guard in `ticketCandidates` (`loop.ts`): "Workshop's Merge agent doesn't resolve conflicts on pull requests from other people yet". This ticket runs the Merge agent on those rows and pushes its merge commit to the pull request's own head branch wherever Workshop can. The pinning rule holds throughout: **only the approved commit, or Workshop's own merge commit on top of it, is pushed or merged.** Where Workshop can't push, it doesn't start an agent. It leaves the row in conflict, says why in the queue and raises one alert. OPR-05 covers those cases.

## Approach

### Who can push where (decided before any run)

| Head lives in | GitHub App | Personal access token |
|---|---|---|
| Same repository | Yes, installation token with `contents: write` (as today) | Yes |
| Fork, maintainer edits allowed | No. The installation token covers only the base repository, and a fork is almost never in the installation. | Yes, classic token: push to the fork's URL. **No** with a fine-grained token (`github_pat_…`), because GitHub doesn't let those write to repositories the owner doesn't own. |
| Fork, no maintainer edits | No | No |

The provider answers this synchronously from the row, so the queue can use it with no API call: `VcsHost.pullRequestPushBlock(pr): string | null` returns `null` or a readable reason. Workshop doesn't attempt the App-on-fork push. It can't be tested here, and it would fail only after spending a run. The docs and the pull request say so.

### Flow

1. `advanceOutside`, `case 'conflict'`: if `pullRequestPushBlock` gives a reason, raise a `merge-conflict-outside` warning alert (`ticket:<id>`, deduplicated by `raiseAlert`) and return `'waiting'`. `pr_status` is already `'conflict'`, so `mergeApproved` doesn't call it again. The row stays until a contributor push or a close drops it. Otherwise return `'agent'`, as today.
2. `ticketCandidates`: replace the OPR-04 guard with `reason = outsidePushBlock(t, repo)`. It is null for pushable rows, so those queue like any Merge agent run and take the lane normally. Rows that can't be pushed never run, so they never hold the lane.
3. **prepare** fetches `refs/pull/<n>/head` from the base repository with the read token. This works for forks under both auth paths. Prepare checks that the head equals `approved_sha`, and if it doesn't, it exits 4 ("not approved"). It then checks out `$BRANCH` (the head ref name) at that commit and merges the base in as today. A conflict is left for the agent.
4. **run**: the Merge agent gets the pull request's title and body as the ticket text (the row already stores them), plus a task line for outside pull requests (see Prompt below). The rescue and reconcile flow never applies: `rescue` stays unset for these rows.
5. **publish** in pull-request mode (set by `APPROVED_SHA`):
   - Uncommitted leftovers are folded into HEAD with `commit --amend`, not added as a new commit.
   - **Shape check:** HEAD must have exactly two parents. The first is `$APPROVED_SHA`, and the second is an ancestor of `origin/$BASE_BRANCH`. If not, it prints `{"refused":"shape"}` and exits 4 without pushing.
   - A single push with `--force-with-lease=refs/heads/$BRANCH:$APPROVED_SHA` to `PUSH_URL`. There's no retry loop, no merging of remote commits and no rescue branch.
   - If the push fails, it runs `ls-remote`. If the remote branch is no longer `$APPROVED_SHA`, it prints `{"refused":"moved"}` and exits 4. Otherwise it exits 1 (a generic failure).
   - On success it prints the usual `{"before":"$APPROVED_SHA","after":…,"ahead":…}`.
6. `publishRun` for `kind = 'pr'`:
   - `refused` → `throw` a readable error. The run fails. `moved`: "`<branch>` changed on GitHub while the Merge agent was working. Workshop didn't push, because the new commits aren't approved." `shape`: "The Merge agent's work isn't a single merge commit on the approved head, so Workshop didn't push it to someone else's pull request." The next sync drops a moved row, as today, because its head isn't trusted.
   - After a successful push, `UPDATE tickets SET approved_sha = ? WHERE id = ? AND approved_sha = ?` with `(pushed.after, t.id, pushed.before)`. It's idempotent on a publish retry. It runs before `plan.merge`'s `advanceMerge`, so `trustHead` accepts the new head. `reviewed_sha` doesn't move, so the owner's review still counts (`reviewedCommits`).
   - Everything else is unchanged: the merge plan is `{ publish, merge }`, `pr_status` is cleared, then `advanceMerge` → `advanceOutside` merges with `sha = approved_sha`.

Why the shape check sits in `publish`, not on the server: `publish` is Workshop's trusted container, and the check must run before anything reaches the contributor's branch. `isOwnUpdate` can't recognise this commit, because it isn't GitHub-signed. So the server takes `after` from `publish`'s report instead, which the ticket allows: "Workshop's own merge commit is trusted".

## Changes

- **`server/src/providers/types.ts`**: add `OutsidePull = { headRepo: string | null; maintainerCanModify: boolean }` and two `VcsHost` methods:
  - `pullRequestPushBlock(pr: OutsidePull): string | null`: why Workshop can't push to this pull request's head, or null.
  - `gitAccessForPullRequest(repo: RepoRef, pr: OutsidePull): Promise<GitAccess>`: write access whose `url` points at the head's repository. It throws when `pullRequestPushBlock` gives a reason.
- **`server/src/providers/github/index.ts`**:
  - `pullRequestPushBlock`:
    - `headRepo === null` → null.
    - `!maintainerCanModify` → "the fork doesn't allow edits from maintainers".
    - `!this.user` → "the Workshop GitHub App can't push to forks outside its installation".
    - `this.token?.startsWith('github_pat_')` → "fine-grained personal access tokens can't push to other people's forks; a classic token can".
    - Otherwise null.
  - `gitAccessForPullRequest`: for the same repository it returns `this.gitAccess(repo, true)`. For a fork (token only), it returns `url: https://x-access-token:${token}@github.com/${headRepo}.git` and `cleanUrl` set to the same URL without the token, with `commitIdentity`.
- **`server/src/scheduler/merge.ts`**:
  - Add `export function outsidePushBlock(t: TicketRow, repo: RepoRow): string | null`. It is null unless `t.kind === 'pr'`, and otherwise reads `vcsFor(repo).pullRequestPushBlock({ headRepo: t.head_repo, maintainerCanModify: t.maintainer_can_modify === 1 })`. A reason comes back as ``Workshop can't resolve this conflict: ${why}. Ask the contributor to merge `${repo.default_branch}` into their branch.``
  - `advanceOutside` `case 'conflict'`: raise the alert as in Flow step 1, with the message `` `${repo.full_name}#${number} conflicts with ${default}. ${reason}` ``. Update its doc comment.
- **`server/src/scheduler/loop.ts`**: replace the guard and its comment with `if (!reason) reason = outsidePushBlock(t, repo);`.
- **`server/src/scheduler/runner.ts`**:
  - `prepareSpec`: when `ctx.ticket?.kind === 'pr'`, add `HEAD_REF: refs/pull/${t.pr_number}/head` and `APPROVED_SHA: t.approved_sha`.
  - `publishSpec`: when `ctx.ticket?.kind === 'pr'`, use `gitAccessForPullRequest(repoRef(ctx.repo), …)` and add `APPROVED_SHA`. Read the ticket fresh with `getTicket`, because `approved_sha` may have moved since the run started. The entrypoint's checks then catch a mismatch.
  - `publishRun`: extend the `Pushed` type with `refused?: 'moved' | 'shape'`. Handle it before the generic `exitCode !== 0` error, and add the `approved_sha` update from Flow step 6.
  - `runSpec`: pass `outside: t.kind === 'pr'` to `taskPrompt`.
- **`server/src/workflow/prompts.ts`**:
  - `TaskContext.outside?: boolean`.
  - In the merge task line, when `outside` is set: "This is a pull request someone else opened, checked out at the commit the owner approved. Run `git merge origin/<base>`, resolve the conflicts and run the tests. Put every fix in the merge commit itself (amend it); make no other commits and don't rebase. Workshop pushes only a single merge commit on top of the approved commit."
- **`agent/entrypoint.sh`**:
  - `prepare`: before the existing `origin/$BRANCH` branch, add:
    ```sh
    if [ -n "${HEAD_REF:-}" ]; then
      git fetch -q "$REPO_URL" "+$HEAD_REF:refs/workshop/head"; rm -f .git/FETCH_HEAD
      head=$(git rev-parse refs/workshop/head)
      [ "$head" = "$APPROVED_SHA" ] || { echo "The pull request's head is $head, not the approved $APPROVED_SHA; refusing to work on it." >&2; exit 4; }
      git checkout -q -f -B "$BRANCH" "$APPROVED_SHA"
      # same MERGE_BASE merge-or-abort block as today
    elif …existing…
    ```
    Share the merge-base block (a small shell function) so it isn't duplicated. A local `$BRANCH` may share its name with the base branch (a fork's `main`). That's fine: the base is merged from `origin/$BASE_BRANCH`.
  - `publish`: after the leftover step (switched to `--amend --no-edit` when `APPROVED_SHA` is set), branch out before `SKIP_EMPTY`/the retry loop into the pull-request mode from Flow step 5. Get the parents with `g rev-list --parents -n1 HEAD`.
- **Docs**:
  - `docs/design/workflow.md`: replace the "Conflict" bullet under outside pull requests with the table above. Describe the prepare fetch, the single-merge-commit rule, the lease, and `approved_sha` moving to Workshop's pushed merge commit.
  - `README.md` line 35: "Conflicts wait for now" → the Merge agent resolves them when Workshop can push to the head (same repository; a maintainer-editable fork with a classic token), otherwise it alerts.

## Data and interfaces

- No schema change. It uses the existing `approved_sha`, `reviewed_sha`, `head_repo` and `maintainer_can_modify`.
- New `VcsHost` methods `pullRequestPushBlock` and `gitAccessForPullRequest`. Update the fake in `server/test/pipeline.test.ts` (and any other fake `VcsHost`).
- New entrypoint env: `HEAD_REF` (prepare) and `APPROVED_SHA` (prepare and publish). Exit code 4 means "refused for approval reasons". Publish prints a `{"refused": "moved"|"shape"}` line.
- No HTTP API, OpenAPI or client change.

## Tests

- **`server/test/pipeline.test.ts`** (`describe('outside pull requests')` → `merging outside pull requests`; drive runs with `FakeEnv` as in the rescue tests):
  - Same-repository conflict (`head_repo: null`, `mergeable: 'conflict'`): `advanceMerge` returns `'agent'`. The queue has no blocking reason. The run's prepare env has `HEAD_REF: 'refs/pull/40/head'` and `APPROVED_SHA: 'aaa'`. Publish env `PUSH_URL` is the base repository's write URL. Publish outputs `{before:'aaa', after:'mmm', ahead:1}`. Then `approved_sha === 'mmm'` and `reviewed_sha === 'aaa'`, and after `pullRequestState` returns `headSha: 'mmm', mergeable: 'clean'`, `merge` is called with `(…, 40, 'mmm')`. `deleteBranch` is never called.
  - Token-auth maintainer-editable fork: the fake's `gitAccessForPullRequest` returns a fork URL. The publish env `PUSH_URL` points at `friend/app`.
  - Fork without maintainer edits, or an App-style block (the fake `pullRequestPushBlock` returns a reason): `advanceMerge` returns `'waiting'`. One `merge-conflict-outside` alert. The queue item is blocked with the reason, and `launchNow`/a tick starts no run.
  - Contributor pushed during the run: publish exits 4 with `{refused:'moved'}`. The run fails with the readable message. `approved_sha` stays `'aaa'` and `merge` isn't called. A following sync with `headSha: 'xxx'` drops the row (existing behaviour; assert it once).
  - `approved_sha` follows Workshop's push only: a `shape` refusal leaves it unchanged. A publish retry, with `state.pushed` already stored, doesn't move it again.
- **`server/test/github.test.ts`**: `pullRequestPushBlock` for the four cases (same repository; fork without edits; App; token `github_pat_…` vs `ghp_…`). `gitAccessForPullRequest` returns the fork URL with the token, and the base-repository access for `headRepo: null`.
- **`server/test/publish.test.ts`** (real git entrypoint test; covers the acceptance criterion on `refs/pull/<n>/head`):
  - Create `refs/pull/5/head` in the bare remote with `git update-ref`, pointing at a contributor commit that isn't on any branch. Run `prepare` with `HEAD_REF`/`APPROVED_SHA` and assert that HEAD is that commit and the conflicting base is left unmerged.
  - Prepare with a different `APPROVED_SHA` exits 4.
  - Publish to a second bare repo standing in for the fork:
    - a merge commit (approved, base tip) is pushed to `refs/heads/<branch>` there;
    - an extra commit on top of the merge is refused with `shape`;
    - the fork branch moved by `other()` is refused with `moved`, and the fork tip is unchanged.
- Run `npm run typecheck` and `npm test`. The Docker integration test (`WORKSHOP_TEST_DOCKER_SOCKET=… npm test --workspace server`) is optional; `publish.test.ts` covers the entrypoint.

## Risks and open questions

- **Sync race:** between the push landing and `publishRun` storing the new `approved_sha` (well under a second), a sync could see an untrusted head and drop the row. The failure is safe: the owner approves again. Closing the window needs a change in `sync.ts`, which this ticket must leave alone. Note it in the pull request.
- **App pushing to a maintainer-editable fork** is reported as impossible without testing it against GitHub. If it turns out to work, `pullRequestPushBlock` is the single place to relax.
- **Fine-grained token detection** is by prefix. A token with an unknown prefix is assumed able to push. If the push is then refused, the run fails with the generic push error, and nothing unapproved is pushed.
- The `shape` rule is strict: an agent that adds a fix commit after the merge loses its run. The prompt tells it to amend, and publish amends leftovers, which keeps this rare.
- A row blocked from pushing stays in `stage:merge` with `pr_status = 'conflict'` until the contributor pushes (which drops it) or it's closed. That's the intended hand-off to OPR-05.
