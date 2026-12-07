# 189 — Merge approved pull requests from other people through the API

## Context

#188 imports a pull request someone else opened as a `kind = 'pr'` row once you approve its head commit. It puts `workshop/stage:merge` on it and keeps a guard in `loop.ts` that stops anything from merging it. This ticket lifts the merge half of that guard. `advanceMerge` drives these rows the way it drives Workshop's own tickets, through the API, and stays within the pinning rule: **only the commit you approved, or a commit Workshop itself made on top of it, is ever merged.** Conflicts still wait, because the Merge agent can't take these rows until OPR-04. They take part in the merge step and the repository's merge lane unchanged, under both GitHub App and token sign-in.

## Approach

### Pinning

- **Merge:** GitHub's merge endpoint takes `sha`, and refuses with 409 when the head differs. For `kind = 'pr'`, Workshop passes `approved_sha`, so a push between the check and the merge can't be merged.
- **Update:** the update-branch endpoint takes `expected_head_sha` (422 on mismatch). Workshop passes `approved_sha`.
- **After an update, trust the new head only if Workshop made it.** Update-branch is asynchronous and returns no SHA. A check like "the first parent is `approved_sha`" isn't enough: a contributor can push a merge commit of their own. The new provider method `isOwnUpdate(repo, sha, from)` reads the commit and accepts it only when all of these hold:
  - it has exactly two parents, and `parents[0] === from`;
  - its committer is `web-flow` and `verification.verified` is true, so GitHub made and signed it;
  - its author is `selfLogin()`: `slug[bot]` for an App, your login with a token.

  A contributor can't produce a GitHub-signed commit authored by Workshop's account. Under a token that account is you, so a conflict you resolve in GitHub's web editor is also trusted, which is correct.
- **Approval after an update.** Your review is of the original commit, and the head has since moved to Workshop's merge commit. If `approvedBy` only read reviews of the head, the next sync would drop the row. So a new column, `reviewed_sha`, keeps the commit you reviewed and never moves. `approved_sha` is "the head Workshop may merge" and moves after a trusted update, as the ticket says. `approvedBy` takes a list of commits, and for a row it checks `[reviewed_sha, approved_sha]`. A request for changes on either commit still drops the row.

### One helper for "is this head still approved?"

Add `trustHead(t, headSha): Promise<boolean>` to `merge.ts`. It is used by `advanceMerge` and by `syncOutsidePulls`:

- If `headSha === t.approved_sha`, return true.
- Otherwise, if `await vcs.isOwnUpdate(ref, headSha, t.approved_sha!)`, run `UPDATE tickets SET approved_sha = ? WHERE id = ?`, set `t.approved_sha`, and return true.
- Otherwise, return false.

Add `dropOutsidePull(t)` to `merge.ts`:

- `editLabels(t, [], labelsOf(t).filter(l => l.startsWith('workshop/')))`, wrapped in a catch that logs (best effort, like sync's closed loop);
- `DELETE FROM tickets WHERE id = ?`;
- `publish('tickets')`;
- `deleteMedia(t.id)`.

### `advanceMerge` for `kind = 'pr'`

`number = t.pr_number`, which is always set, so `pushToDefault` is never reached. After `pullRequestState`:

1. `merged` → `finishMerged`. `closed` → `stopAfterClosedPr`. Both unchanged in order.
2. `if (!(await trustHead(t, pr.headSha)))` → `dropOutsidePull(t)`, return `'waiting'`. A head you didn't approve is never merged.
3. Re-check the approval: `vcs.approvedBy(ref, number, reviewedCommits(t), authors)`. If it returns null, `dropOutsidePull`. This covers "changes requested" for every repository, not only those with merge without review. `pr.decision` isn't used for these rows: it counts a comment review from you as changes under token auth, which #188 deliberately doesn't do here.
4. `setPrStatus(t, pr.mergeable)`, then switch:
   - **clean:** `vcs.merge(ref, number, t.approved_sha)`. On success, `finishMerged`. On failure, raise the same alert as today.
   - **behind:**
     - If `canUpdate(t)` (`head_repo === null || maintainer_can_modify === 1`): `vcs.updateBranch(ref, number, t.approved_sha)`. If it throws (an App can't always push to a fork, or the head moved), log it and fall through to asking.
     - Asking: if `t.update_requested_sha !== t.approved_sha`, comment once with `commentOnPullRequest` ("This pull request is behind `main` and Workshop can't update it. Please merge `main` into your branch; you'll need a fresh approval afterwards.") and set `update_requested_sha = approved_sha`.
     - Return `'waiting'`. `approved_sha` moves later, when `trustHead` sees the new head.
   - **conflict:** return `'agent'`, with the status already recorded as `'conflict'`. The queue guard (below) keeps any agent off it. `mergeApproved` already skips `pr_status = 'conflict'` rows.
   - **blocked:** return `'waiting'`. No `pr-review` move and no `requestReview`.
   - **default:** `'waiting'`.

Put the `kind = 'pr'` path in its own function, `advanceOutside(t, number, pr)`, called from `advanceMerge` after the merged/closed checks. That keeps the issue path untouched and readable.

### `finishMerged` / `stopAfterClosedPr` / `cleanUpClosedIssue`

- `finishMerged`, for `kind = 'pr'`:
  - no `close`, no `deleteBranch`, no rescue handling;
  - `editLabels(t, [], [...moveTo(labelsOf(t), null).remove, label.running])`;
  - `UPDATE … state = 'closed', pr_status = 'merged'`;
  - `publish`, `deleteMedia`.

  The row is kept as a record.
- `stopAfterClosedPr` and `cleanUpClosedIssue`, for `kind = 'pr'`: `await dropOutsidePull(t); return;` at the top. No issue is closed and nothing is commented.
- `syncOutsidePulls`' loop over rows that aren't open anymore must not drop merged rows. Change its query to `… AND kind = 'pr' AND state = 'open'`.

### `syncOutsidePulls` (sync.ts)

Two changes:

- **Head-moved branch:** `if (row && pull.headSha !== row.approved_sha && !(await trustHead(row, pull.headSha)))` → lose (as today). A trusted update then falls through to the normal path, and `updatedAt` changed, so the reviews are read.
- **Reading reviews:** `approvedBy(ref, number, row ? reviewedCommits(row) : [pull.headSha], authors)`.
- **The upsert:**
  - The insert sets `reviewed_sha = headSha`.
  - `ON CONFLICT` doesn't touch `reviewed_sha`.
  - `approved_sha = excluded.approved_sha` stays: by then `pull.headSha` is the trusted head.

`reviewedCommits(t) = [...new Set([t.reviewed_sha ?? t.approved_sha!, t.approved_sha!])]`. Export it from `merge.ts`. The `??` covers rows imported before the migration.

### Loop guard and queue (loop.ts)

- `mergeApproved`: remove the `kind === 'pr'` guard (both lines).
- `ticketCandidates`:
  - drop `&& !outside` from the merge skip, so a non-conflicting `pr` row is skipped like any ticket that merges through the API;
  - remove the `outside ? … :` term from the reason chain;
  - after the lane line, add `if (!reason && t.kind === 'pr') reason = "Workshop's Merge agent doesn't resolve conflicts on pull requests from other people yet";` with the comment `// Guard until OPR-04: …`.

  Ordering it after the lane means a conflicting outside pull request shows "Waits for #n to merge first" exactly like one of Workshop's tickets, so it takes part in the lane unchanged. `allocate` and `launchNow` start nothing that has a `blockedBy`.
- `mergeLanes` is unchanged: it only counts tickets with Merge runs.

The queue item's `ticket` is `${full_name}#${t.number}`, and for these rows that is the pull request number already.

## Changes

- `server/src/db.ts`: append the migration (see below).
- `server/src/tickets.ts`: add `reviewed_sha: string | null` and `update_requested_sha: string | null` to `TicketRow`, each with a doc comment.
- `server/src/providers/types.ts`:
  - `approvedBy(repo, number, commits: string[], reviewers)`, doc updated;
  - `updateBranch(repo, number, expectedHeadSha?: string)`;
  - `merge(repo, number, sha?: string)`;
  - new `isOwnUpdate(repo, sha, from): Promise<boolean>`.
- `server/src/providers/github/index.ts`:
  - `approvedBy`: filter on `commits.includes(r.commit_id)`.
  - `updateBranch`: pass `expected_head_sha` when given.
  - `merge`: pass `sha` when given.
  - `isOwnUpdate`: `GET /repos/{owner}/{repo}/commits/{ref}` with `ref: sha`. This works for a fork's pull request commits too, through the base repository. Return false on 404/422.
- `server/src/scheduler/merge.ts`: `trustHead`, `dropOutsidePull`, `reviewedCommits`, `advanceOutside`, and the `kind = 'pr'` branches above.
  - Call `merge` and `updateBranch` with the extra argument only for `pr` rows, e.g. `vcs.merge(ref, number)` for issues. The existing tests assert `toHaveBeenCalledWith(expect.anything(), 7)`.
- `server/src/scheduler/sync.ts`: the `syncOutsidePulls` changes above. Import `trustHead`/`reviewedCommits` from `merge.ts` (it already imports from there).
- `server/src/scheduler/loop.ts`: the guard changes above.
- `server/test/pipeline.test.ts`: add `isOwnUpdate: vi.fn(async () => false)` to the fake vcs. The tests are listed below.
- `server/test/github.test.ts`:
  - change the `approvedBy` calls to `['aaa']`, and add one case where the approval is of `reviewed` with a list of two commits;
  - add `isOwnUpdate` cases: accepted; wrong first parent; one parent; committer not `web-flow`; unverified; another author; token sign-in uses the slug without `[bot]`.
  - `merge`/`updateBranch` send `sha`/`expected_head_sha` only when given.
- Docs:
  - `docs/design/workflow.md`: replace the "Not merged yet" bullet under "Pull requests from other people" with how these are merged. Add a short paragraph after the Merging table covering:
    - the pinned SHA, and Workshop's own update being trusted;
    - a fork without "Allow edits by maintainers" gets one comment and waits;
    - a blocked one just waits, with no review request;
    - a conflict waits ("Merge agent doesn't resolve conflicts … yet");
    - when merged, the contributor's branch is left alone and no issue is closed;
    - when closed, the row is dropped;
    - the same merge lane.
  - `README.md:35`: "…and Workshop merges it through the API like its own pull requests. Conflicts wait for now. A new push, requested changes or closing drops the approval."
- No API, OpenAPI or client change: `TicketView` is unchanged.

## Data and interfaces

Append to `MIGRATIONS` (additive):

```sql
-- Merging pull requests from other people (#189).
ALTER TABLE tickets ADD COLUMN reviewed_sha TEXT;          -- the commit your approval was for; approved_sha moves past it only by Workshop's own update
ALTER TABLE tickets ADD COLUMN update_requested_sha TEXT;  -- approved_sha when Workshop asked the contributor to update their branch
```

Provider interface:

```ts
/** Who approved: the latest approving or changes-requested review of any of `commits` by one of `reviewers`, when that's an approval. */
approvedBy(repo: RepoRef, number: number, commits: string[], reviewers: string[]): Promise<string | null>;
/** Merge the base branch into the PR branch server-side. With `expectedHeadSha`, refused when the head has moved. */
updateBranch(repo: RepoRef, number: number, expectedHeadSha?: string): Promise<void>;
/** Squash-merge. With `sha`, refused (merged: false) when the head isn't that commit. */
merge(repo: RepoRef, number: number, sha?: string): Promise<{ merged: boolean; message?: string }>;
/** Whether `sha` is GitHub's update of a pull request from `from`, made by Workshop: a merge with `from` as first parent, signed by GitHub, authored by Workshop's account. */
isOwnUpdate(repo: RepoRef, sha: string, from: string): Promise<boolean>;
```

## Tests

`server/test/pipeline.test.ts`:

- Replace `describe('guard until outside pull requests are merged through the API')` with `describe('merging outside pull requests')`.
- Reuse its `insert(prStatus)` helper (row 40, `approved_sha 'aaa'`, `head_repo 'friend/app'`, `maintainer_can_modify` as a parameter) and set `reviewed_sha 'aaa'` in it.
- Stub `fake.vcs.pullRequestState` (headSha `'aaa'`), `approvedBy` → `'me'`, `merge`, `updateBranch`, `deleteBranch`, `commentOnPullRequest`, and `fake.tickets.close`/`comment`.

Cases, each driven through `mergeApproved(false)`:

1. **clean:**
   - `merge` is called with `(…, 40, 'aaa')`;
   - the row is `state 'closed', pr_status 'merged'`;
   - the labels are cleared;
   - `deleteBranch`, `tickets.close` and `tickets.comment` are not called (the contributor's branch is left alone).
2. **Head moved since approval:**
   - head `'bbb'` with `isOwnUpdate` → false: `merge` isn't called, the row is gone and the labels are removed;
   - head `'bbb'` with `isOwnUpdate` → true: `approved_sha` becomes `'bbb'`, `merge` is called with `'bbb'`, and `approvedBy` received `['aaa', 'bbb']`.
3. **behind:**
   - same-repo (`head_repo` null) and fork with `maintainer_can_modify = 1`: `updateBranch(…, 40, 'aaa')` is called, with no comment;
   - fork without it: no `updateBranch`, one `commentOnPullRequest`, and a second pass makes no second comment;
   - `updateBranch` rejecting on a fork with `maintainer_can_modify`: the fallback comment.
4. **blocked without approval:** no `requestReview`, the label stays `stage:merge`, and nothing is merged.
5. **Changes requested:** `approvedBy` → null. The row is gone, the labels are removed and nothing is merged. Run this with `merge_without_review` both on and off.
6. **conflict:**
   - `pr_status` becomes `'conflict'`;
   - `buildQueue()` has it with `blockedBy` "Workshop's Merge agent doesn't resolve conflicts on pull requests from other people yet";
   - `launchNow` throws 409;
   - `allocate` starts no run (`runs` empty for that ticket).
7. **Closed:** `pr.state 'closed'`. The row is gone, the labels are removed, and `tickets.close`/`tickets.comment` aren't called. Also call `cleanUpClosedIssue(row)` directly: same result, no `closePullRequest`, no `deleteBranch`.
8. **Merged elsewhere:** `pr.state 'merged'`. Same as case 1, with no branch deletion.
9. **Sync after a Workshop update:**
   - import, then list with `headSha 'bbb'` and `isOwnUpdate` → true: the row is kept, `approved_sha 'bbb'`, `reviewed_sha 'aaa'`, and `approvedBy` was called with `['aaa', 'bbb']`;
   - with `isOwnUpdate` → false: the row is lost, as before.
10. **Merged rows survive sync:** after case 1, `syncRepo` with an empty listing keeps the row (`pr_status 'merged'`).
11. **Merge lane:**
    - a Workshop ticket (#41) with a running Merge run holds the lane, as in the `implicit priority` lane test;
    - an outside row at `pr_status 'conflict'` is queued with `blockedBy` "Waits for #41 to merge first…";
    - once the run ended long ago, it shows the OPR-04 reason instead;
    - in both cases nothing starts.
12. **Nominated-only repository:** the row in case 1 still merges.

`server/test/github.test.ts`: the cases listed under Changes.

Run `npm run typecheck` and `npm test` once each when done.

## Risks and open questions

- **The author of an update-branch commit.** This design assumes GitHub authors it as the authenticated actor (`slug[bot]` for an App, you with a token), with committer `web-flow`, signed. If GitHub authors it differently for Apps, `isOwnUpdate` returns false and the row is dropped, so you'd have to approve again. That fails safe: nothing unapproved merges. The Implementation agent should confirm against GitHub's docs and say in the pull request if it couldn't.
- **An App updating a fork.** Even with "Allow edits by maintainers", GitHub may refuse an App's update-branch on a fork. That's handled by falling back to the one-time comment. A token from a maintainer works.
- **Conflicting rows wait until the contributor pushes.** That push drops the approval, so you approve again. You can also resolve the conflict yourself on GitHub, which under a token is trusted as your own update. Under an App it is not, and you'd approve again. OPR-04 replaces this.
- Merged rows are kept (`state 'closed'`), while closed ones are dropped, as the ticket asks. A pull request someone else merges on GitHub is still dropped by sync's closed loop (#188's behaviour), because the `merged` state isn't known from the open listing.
- The squash commit keeps the pull request's author, which is GitHub's default for squash merges. Workshop doesn't change it.
