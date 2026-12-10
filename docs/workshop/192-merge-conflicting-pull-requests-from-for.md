# 192: Merge conflicting pull requests from forks Workshop can't push to

## Context

OPR-04 (#191, #215) has the Merge agent resolve conflicts on approved outside pull requests (`tickets.kind = 'pr'`) by pushing one merge commit to the pull request's own head. Where `VcsHost.pullRequestPushBlock` gives a reason, nothing runs: the row waits in conflict, the queue says why, and a `merge-conflict-outside` alert is raised. That covers forks under an App connection, forks without "allow edits by maintainers" (organisation-owned forks included), and fine-grained tokens.

This ticket handles those cases. The Merge agent runs as usual, but `publish` pushes its merge commit to a **carry branch** `workshop/pr-<n>` in the base repository. Workshop opens a pull request from that branch, merges it with the **merge-commit** method so the approved head becomes reachable from the default branch, and then finishes the original row. The approval stays pinned: the carry branch holds only the approved commit plus Workshop's own single merge commit, and nothing starts or merges once the original head has moved.

## Approach

**Target decision.** It is the same synchronous one as OPR-04. `pullRequestPushBlock(...) === null` means pushing to the head, as today. Any reason means carry. Every outside conflict can now run the agent, so the queue block and the `merge-conflict-outside` alert are removed. `prepare` already works for every fork, because it fetches `refs/pull/<n>/head` from the base repository.

**State.** An additive column `tickets.carry` holds JSON `Carry = { branch, sha, pr, url, merged?: { sha?, url } }`, read with `carryOf(t)` in the same way as `rescueOf`. `sha` is the carry head Workshop pushed. Only that commit, or GitHub's own update of it (`isOwnUpdate`), is ever merged.

**Flow.**

1. `advanceOutside`, `case 'conflict'` (no carry yet): return `'agent'`.
2. **prepare**: unchanged. It refuses (exit 4) unless `refs/pull/<n>/head` is `approved_sha`, so a head that moved since approval starts nothing. Before that, `advanceOutside` → `trustHead` drops the row.
3. **publish**, carry mode (env `CARRY_BRANCH` set):
   - The same leftover amend and the same **shape check** as OPR-04.
   - Then `ls-remote "$PUSH_URL" "$HEAD_REF"`. If it isn't `$APPROVED_SHA`, print `{"refused":"moved"}` and exit 4.
   - Then `push --force "$PUSH_URL" "HEAD:refs/heads/$CARRY_BRANCH"`. Force is fine because the branch is Workshop's own and every run rebuilds it from the approved commit.
   - Print `{"before":"$APPROVED_SHA","after":<HEAD>,"ahead":N,"carried":"$CARRY_BRANCH"}`.
4. **publishRun**: when `pushed.carried` is set:
   - Skip the `approved_sha` update. The original head didn't move.
   - In `step('carry', …)`, call `vcs.openPullRequest(repo, { branch: carried, title, body })`. Its existing 422 path takes over an open carry pull request on a rerun. Then store `carry = { branch, sha: pushed.after, pr, url }`, which drops any earlier `merged`.
   - `plan.merge` then clears `pr_status` and calls `advanceMerge` as today.
5. `advanceMerge` → `advanceOutside`: the original's `trustHead` and approval checks still run first. Then, when `carryOf(t)` is set, `advanceCarry` runs:
   - It reads `pullRequestState(carry.pr)`.
     - **merged** (for example by hand): record `merged = { url: cpr.url }`, then go to finish.
     - **closed**: you closed the carry pull request. Call `dropOutsidePull(t)`; you approve again to retry.
   - **Head check:**
     - If `cpr.headSha !== carry.sha` and `isOwnUpdate(ref, cpr.headSha, carry.sha)` holds, store the new `sha`.
     - Otherwise set `pr_status = 'conflict'` and return `'agent'`. The next run rebuilds the branch from the approved commit with a force push, so a foreign push to the carry branch is never merged.
   - It sets `pr_status` from the carry pull request's mergeability:
     - **clean**: `vcs.merge(ref, carry.pr, carry.sha, 'merge')`.
       - If merged, store `carry.merged = { sha, url }` first. Then read the original's state: if it's `merged`, call `finishMerged` and return `'merged'`; otherwise return `'waiting'`. GitHub may mark the original merged a moment later, so the next pass decides.
       - If not merged, raise a `merge-failed` alert: "Couldn't merge the carry pull request #<c> for <repo>#<n>: <message>. It needs the merge-commit method, so allow merge commits in the repository's settings." Then return `'waiting'`.
     - **conflict**: return `'agent'`. The default branch moved again, and the next run rebuilds the carry branch.
     - **behind**: `updateBranch(ref, carry.pr, carry.sha)`, then return `'waiting'`.
     - **otherwise**: return `'waiting'` (checks pending, or a required review of the carry pull request).
6. **Finish** (`finishCarried`): `advanceMerge` checks this first, before its merged/closed handling, when `t.kind === 'pr' && carryOf(t)?.merged`.
   - If the original is still `open`, comment on it: "Workshop merged this through #<c>, which carries your commits with the conflicts with `<default>` resolved ([merge](<merged.url>))." Then close it.
   - Then `finishMerged(t)`. That also covers an original that is already `merged` or `closed`.
7. **`finishMerged`** for `kind = 'pr'` additionally deletes `carry.branch` when set (best effort, logged). The contributor's branch is never deleted.
8. **Drops** (head moved, changes requested, original closed, approval withdrawn): `tickets.ts` `dropOutsidePull` also closes an open carry pull request and deletes the carry branch (best effort). `sync.ts` calls it, so the sync cleans up without being edited. `merge.ts`'s own `dropOutsidePull(t)` calls the same helper.

Merge-commit rather than squash: squash would leave the original's head unreachable. GitHub then couldn't mark the original merged, and the contributor's commits and authorship would be lost. Workshop's own tickets keep squash, through the parameter's default.

## Changes

- **`server/src/db.ts`**: append a migration: `ALTER TABLE tickets ADD COLUMN carry TEXT; -- JSON Carry: Workshop's carry branch and pull request for an outside pull request it can't push to (#192)`.
- **`server/src/tickets.ts`**:
  - Add `carry: string | null` to `TicketRow`.
  - Add `export interface Carry { branch: string; sha: string; pr: number; url: string; merged?: { sha?: string; url: string } }` and `carryOf`.
  - Add `export async function dropCarry(repo: RepoRow, t: TicketRow)`:
    - If the carry pull request is open, comment "The pull request it carries is no longer approved, so Workshop closed this." and close it. Read its state first, and skip that when it's merged or closed.
    - `deleteBranch(carry.branch)`.
    - Errors are only `console.warn`ed.
  - Call `dropCarry` from `dropOutsidePull` when `row?.carry`, before the delete.
- **`server/src/providers/types.ts`**:
  - `merge(repo, number, sha?, method?: 'squash' | 'merge'): Promise<{ merged: boolean; message?: string; sha?: string; url?: string }>`. Doc comment: "Squash-merge by default; `'merge'` makes a merge commit."
  - Update `pullRequestPushBlock`'s doc: a reason now means "carry", not "can't".
- **`server/src/providers/github/index.ts`** `merge`:
  - Add `method: 'squash' | 'merge' = 'squash'` and send `merge_method: method`.
  - Return `sha: data.sha` and `url: https://github.com/${repo.fullName}/commit/${data.sha}` when merged.
- **`server/src/scheduler/merge.ts`**:
  - Replace `outsidePushBlock` with `export function carryBranch(t: TicketRow, repo: RepoRow): string | null`. It returns `workshop/pr-${t.pr_number}` when `t.kind === 'pr'` and `pullRequestPushBlock` gives a reason; otherwise null.
  - `advanceOutside`:
    - `case 'conflict'` → `return 'agent'`. Remove the alert.
    - After the approval check, `if (carry) return advanceCarry(t, number, carry)`, ahead of `setPrStatus`/the switch on the original.
    - Update the doc comment.
  - Add `advanceCarry` and `finishCarried` as in Flow 5–6. In `advanceMerge`, after resolving `number`, add `if (t.kind === 'pr' && carryOf(t)?.merged) return finishCarried(t, number)`. `finishCarried` reads the original's state itself.
  - `finishMerged` (`kind === 'pr'` branch): delete `carryOf(t)?.branch`. Fix the comment: "their branch (or fork) stays; only Workshop's carry branch goes".
  - `dropOutsidePull(t)`: call `dropCarry(getRepo(t.repo_id)!, t)` first.
- **`server/src/scheduler/loop.ts`**: remove the `outsidePushBlock` guard line, its comment and its import. Outside conflicts queue like any Merge agent run and take the merge lane.
- **`server/src/scheduler/runner.ts`**:
  - `publishSpec`: when `outside` and `carryBranch(outside, ctx.repo)` is set, use `vcs.gitAccess(repoRef(ctx.repo), true)` and add `CARRY_BRANCH` and `HEAD_REF: refs/pull/<n>/head` (next to `APPROVED_SHA`). Otherwise keep the OPR-04 code.
  - `Pushed`: add `carried?: string`.
  - `publishRun`:
    - Guard the `approved_sha` update with `!pushed.carried`.
    - After it, `if (pushed.carried) await step('carry', …)`.
    - Carry pull request title: `` `${t.title} (carries #${t.number})` ``.
    - Body: `` `Carries #${t.number} by @${t.author}, with its conflicts with \`${default}\` resolved by Workshop's Merge agent.\n\nWorkshop merges this with a merge commit, so #${t.number}'s commits land as they are and GitHub can mark it merged. Don't push to this branch: Workshop rebuilds it from the approved commit.` ``
- **`agent/entrypoint.sh`** `publish`: in the `APPROVED_SHA` block, after the shape check, add a `CARRY_BRANCH` branch as in Flow 3. Then `exit 0`.
- **Docs**:
  - `docs/design/workflow.md`:
    - In the "Conflict" bullet, replace "Can't push" in the table, and the paragraph about `merge-conflict-outside`, with the carry flow: branch name, pin checks, merge-commit method, finishing the original (marked merged, or a comment and close), deleting only the carry branch, and what happens on a re-conflict, a foreign push or a closed carry pull request.
    - In the stage table, note that outside pull requests carried this way use a merge commit.
  - `README.md` line 35: conflicts Workshop can't push to are resolved on `workshop/pr-<n>` in your repository and merged from there with a merge commit, crediting the original. Add the secrets note: "This puts the contributor's code on a branch in your repository, where `push` workflows run with the repository's secrets. Review a fork's changes to `.github/workflows` and build scripts before you approve."

## Data and interfaces

- Migration: `tickets.carry TEXT` (additive).
- `VcsHost.merge` gains an optional `method` (default `'squash'`) and an optional `sha`/`url` in its result. Update the fakes (`server/test/pipeline.test.ts` and any other test that implements `VcsHost`).
- Entrypoint: new env `CARRY_BRANCH` (publish), plus `HEAD_REF` on publish in carry mode. The report line gains `carried`.
- The `merge-conflict-outside` alert kind is no longer raised.
- No HTTP API, OpenAPI, `api-types.ts` or client change.

## Tests

- **`server/test/pipeline.test.ts`**, `describe('merging outside pull requests')`:
  - Replace the "waits on a conflict and starts no agent" `it.each` with **carry** cases, parameterised by:
    - an App-auth fork: `pullRequestPushBlock` returns the App reason, `maintainer_can_modify: 1`;
    - a token fork without maintainer edits: the reason is "doesn't allow edits", `maintainer_can_modify: 0`.

    Each case:
    - `advanceMerge` returns `'agent'`, and the queue item's `blockedBy` doesn't mention the conflict.
    - The publish env has the base-repository `PUSH_URL` (`me/app`), `CARRY_BRANCH: 'workshop/pr-40'`, `HEAD_REF`, `APPROVED_SHA: 'aaa'`.
    - Publish prints `{before:'aaa', after:'mmm', ahead:1, carried:'workshop/pr-40'}`. `openPullRequest` is called with `branch: 'workshop/pr-40'` and a body containing `Carries #40 by @friend`.
    - `pullRequestState` is answered per number: the carry pull request (say 7) is `headSha: 'mmm', mergeable: 'clean'`, and the original (40) is `headSha: 'aaa', mergeable: 'conflict'`.
    - `merge` is called with `(…, 7, 'mmm', 'merge')` and never with 40.
    - `approved_sha` stays `'aaa'`.
    - Then make the original report `merged`, and the row is closed with `pr_status: 'merged'`. `deleteBranch` is called exactly once, with `'workshop/pr-40'`. No other branch is deleted.
  - Original not marked merged: after the carry merge it stays `open`. The next `advanceMerge` comments on 40 with the merge commit link, calls `closePullRequest(…, 40)`, finishes the row and deletes only the carry branch.
  - Head moved since approval (App fork, `headSha: 'xxx'`, conflict): `advanceMerge` drops the row, no run starts (`allocate` → no runs), and neither `openPullRequest` nor `merge` is called.
  - Carry publish refused `moved`: the run fails, no carry is stored, and nothing is merged.
  - Carry pull request conflicts again: `advanceMerge` returns `'agent'`, and a second run's publish updates `carry.sha`.
  - Foreign push on the carry branch (`headSha` not `carry.sha`, `isOwnUpdate` false): returns `'agent'` and doesn't merge.
  - Sync drop with a carry (`listing` with a moved head): the carry pull request is closed and the carry branch deleted.
  - Existing tests: the same-repository and pushable-fork cases still push to the head. `merge` there is called with `(…, 40, 'mmm')`; with the new optional parameter, the existing `toHaveBeenCalledWith` assertions stay as they are.
- **`server/test/github.test.ts`**: extend "sends sha and expected_head_sha only when given": `merge(repo, 7)` sends `merge_method: 'squash'`, and `merge(repo, 7, 'aaa', 'merge')` sends `merge_method: 'merge'`. A merged reply returns `sha` and the commit URL.
- **`server/test/publish.test.ts`** (real git): carry mode against a bare remote with `refs/pull/5/head` at the approved commit:
  - a valid merge commit is pushed to `refs/heads/workshop/pr-5`, the contributor ref is untouched, and the report has `carried`;
  - with `refs/pull/5/head` moved, it prints `{"refused":"moved"}`, exits 4 and pushes nothing;
  - an existing `workshop/pr-5` is overwritten (force).
- Run `npm run typecheck` and `npm test`.

## Risks and open questions

- **GitHub marking the original merged** couldn't be checked on a test repository here (no GitHub access). GitHub normally marks a pull request merged when its head commit reaches the base branch. Flow 6 falls back to a comment and close on the next pass either way. Say so in the pull request.
- **Merge commits disallowed** in the repository: the carry merge fails with a readable alert, and the row waits. Squash isn't used as a fallback, because it wouldn't credit the original.
- **Workflow files:** if the contributor changed `.github/workflows`, an App installation without `workflows: write` can't push the carry branch (`gitAccess` already falls back to `contents: write`). The run then fails with the generic push error. That's acceptable and documented.
- **Required reviews:** the carry pull request is authored by Workshop's identity. Under a token, that's you, and you can't approve your own pull request, so a required review blocks it, as it does Workshop's own pull requests. It waits as `blocked`.
- **Secrets:** carry branches run `push` workflows with the repository's secrets. This is covered by OPR-03's warning and the README note. No extra opt-in, per the ticket.
- The original's head can move between `publish`'s `ls-remote` and the carry merge. `advanceOutside` checks `trustHead` on the original before every carry merge, so moved commits are never merged; they were never on the carry branch.
