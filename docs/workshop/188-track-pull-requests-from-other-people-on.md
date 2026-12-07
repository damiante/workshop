# 188 — Track pull requests from other people once you approve them

## Context

Workshop only merges pull requests it opened itself. The owner wants to approve a pull request someone else opened on a tracked repository (from a branch in the same repository or from a fork) and have Workshop take it to `workshop/stage:merge` like one of its own tickets. This ticket only **tracks** these pull requests: it imports approved ones as `kind = 'pr'` rows with the merge label and keeps them in step with GitHub. It doesn't merge them or run agents on them. A guard in the scheduler stops that until "Merge outside pull requests through the API" lifts it.

Outcome:

- An approval of the current head commit, by someone in `settings.authors`, imports the pull request: a `tickets` row with `kind = 'pr'`, `approved_sha` set to that commit and `workshop/stage:merge` on the pull request.
- The approval is gone when the head moves, when a newer review requests changes, or when the pull request closes. Workshop then removes its `workshop/*` labels from the pull request and drops the row.
- A `workshop/stage:merge` label someone added by hand, with no approval behind it, is removed.
- Workshop's own pull requests (branches starting `workshop/`) are never imported, whether it signs in as an App or with a personal access token.
- The rows show in the ticket list and the queue, blocked with a reason. Nothing merges them and no agent starts on them.

## Approach

**A row exists only while the pull request is approved.** Issues and pull requests share GitHub's number space, so the row fits in `tickets` under `UNIQUE (repo_id, number)`. When approval is lost and the pull request is still open, the row is **deleted**, not kept without a stage. A pull request row with no stage label would read as "Classify next" in every view and to `nextStep`. Deleting it is safe because the guard means no runs, media or links hang off it (`ON DELETE CASCADE` covers them anyway). The ticket that lifts the guard must revisit this once runs exist (see Risks).

**One new sync step, `syncOutsidePulls(repo)`, in `sync.ts`.** It runs after `syncReviews` inside `syncRepo`'s `try`. Each sync it lists open pull requests (one paginated call), then per pull request:

1. Skip it when `headRef` starts with `workshop/`. That's how Workshop's own pull requests are recognised, not by author, because with a token they're authored by the owner. Also skip it when the head repository is gone (deleted fork, `headRepo === undefined` from the provider, see below). Without the repository Workshop can't say where the branch lives.
2. `row` = the `kind = 'pr'` row for that number, if any.
3. **Head moved:** `row && pull.headSha !== row.approved_sha` → lose (no review read needed).
4. **Unchanged:** if `pull.updatedAt` equals the last seen value (`row?.updated_at`, else an in-memory `seenPulls` map keyed `${repo.id}#${number}`), don't read reviews. If `row` exists, call `editLabels(row, [stage:merge], [])`. That's a no-op locally when the label is there already, and it retries a label edit that failed last time. Then move on.
5. **Changed:** `approver = await vcs.approvedBy(ref, number, pull.headSha, settings.authors)`.
   - With an approver: upsert the row (fields below), then `editLabels(row, [label.stage('merge')], [])`.
   - Without one: if `row` exists, lose. Otherwise, if `pull.labels` has any `workshop/` label (hand-added), remove those labels with `sourceFor(repo).setLabels(ref, number, [], those)`.
6. Record `seenPulls.set(key, pull.updatedAt)`.

Then for each `kind = 'pr'` row whose number isn't in the open list (closed, or merged by someone else): remove its `workshop/*` labels (best effort, catch and log) and delete the row.

**Lose** means: remove every `workshop/` label from the pull request (from `pull.labels`, or `labelsOf(row)` for closed ones), delete the row, `publish('tickets')`. Each pull request goes in its own `try/catch` that logs and continues, like `syncReviews`. If the listing itself fails, the error propagates the way `listChanged` does.

`seenPulls` lives in memory. After a restart Workshop reads reviews once for every open pull request, which is harmless. Workshop's own label edits change `updated_at`, so the following sync reads reviews once more, which is also harmless. A head move is caught from the listing alone. GitHub bumps `updated_at` for new reviews and label changes, so change detection stays correct.

**Review rule (provider).** The new `approvedBy` returns the login of the reviewer whose latest `APPROVED`/`CHANGES_REQUESTED` review of `headSha`, among `reviewers`, is an approval, and null otherwise. It deliberately doesn't use `asksForChanges`: on outside pull requests the owner can request changes properly, so a `COMMENTED` review never counts, under either auth. A dismissed review has state `DISMISSED`, so it's ignored. A newer `CHANGES_REQUESTED` review makes the latest decisive review a request for changes, so the result is null and the row is lost on that sync.

**Allowlist and nomination for these rows.** A new `approved_by` column stores the approver, so later checks don't use the pull request's author:

- `isAllowedTicket(t)` in `tickets.ts`: for `kind = 'pr'`, `t.approved_sha !== null && isAllowedAuthor(t.approved_by ?? '')`; otherwise `isAllowedAuthor(t.author)`. It replaces `isAllowedAuthor(t.author)` wherever a ticket row is checked: `loop.ts` (`settleManual`, `mergeApproved`, `buildQueue`), `http/api.ts:273`, `spend.ts:342`. `storeChanged` keeps `isAllowedAuthor` because it handles issues only.
- `ticketInScope(t, repo)`: `(t.kind === 'pr' && t.approved_sha !== null) || inScope(...)`. An approval counts as nomination. `ticketView` (the `next` text and `nominated`) and `settleManual` call `inScope` directly today. Switch them to `ticketInScope`, and set `nominated` to `true` for approved `pr` rows in nominated-only repositories.

**Keep the existing passes off these rows.**

- `syncReviews` would run `finishMerged`/`stopAfterClosedPr` on them, which close issues and delete branches. That breaks data safety on a contributor's branch. Its query gets `AND kind = 'issue'`.
- The links backfill query in `syncBlockers` gets `AND kind = 'issue'`, because `blockers()` refuses pull requests.

**Guard** (loop.ts). Each spot gets the comment `// Guard until "Merge outside pull requests through the API": outside pull requests are tracked, not merged or worked on.`

- `mergeApproved`: `if (t.kind === 'pr') continue;`.
- `buildQueue`: `const outside = t.kind === 'pr'`. The merge skip becomes `if (step.kind === 'merge' && t.pr_status !== 'conflict' && !outside) continue;`, so the row still appears. `blockedBy` starts as `outside ? "Workshop doesn't merge pull requests from other people yet" : …existing chain`. `allocate` and `launchNow` only start candidates with no `blockedBy`, so nothing starts. `launchNow` answers 409 "Can't start an agent yet: Workshop doesn't merge pull requests from other people yet."
- `mergeLanes` needs no change, because it only counts tickets with Merge runs.

## Changes

- `server/src/db.ts`: append a migration (see Data).
- `server/src/tickets.ts`: add `kind`, `head_repo`, `maintainer_can_modify`, `approved_sha` and `approved_by` to `TicketRow`, each with a one-line doc comment. Add `isAllowedTicket`, change `ticketInScope`, and in `ticketView` use `ticketInScope` and add the new view fields.
- `server/src/api-types.ts`: add to `TicketView`: `kind: 'issue' | 'pr'`, `headRepo: string | null` (the fork's full name, null for a branch in the same repository or for an issue), `approvedSha: string | null`.
- `server/src/http/openapi.ts`: add the three fields to the `TicketView` schema.
- `server/src/providers/types.ts`: add `RemotePullRequest`, plus `listPullRequests` and `approvedBy` on `VcsHost`.
- `server/src/providers/github/index.ts`:
  - `listPullRequests`: `kit.paginate('GET /repos/{owner}/{repo}/pulls', { ...split(repo), state: 'open', per_page: 100 })`, mapped to `RemotePullRequest`. `headRepo` is `null` when `head.repo.full_name` equals `repo.fullName` (compared case-insensitively), the fork's full name otherwise, and `undefined` when `head.repo` is null.
  - `approvedBy`: paginate reviews like `pullRequestState`, filter on `commit_id === headSha`, the allowed login and state `APPROVED | CHANGES_REQUESTED`, take `.at(-1)`, and return its login when it's an approval.
  - `listChanged` keeps dropping pull requests.
- `server/src/scheduler/sync.ts`: add `syncOutsidePulls` and `seenPulls` (export `seenPulls` so tests can clear it), call it from `syncRepo`, and add the two `kind = 'issue'` filters. Upsert:
  ```sql
  INSERT INTO tickets (repo_id, number, node_id, title, body, url, author, state, labels, updated_at, created_at,
                       kind, branch, pr_number, pr_url, head_repo, maintainer_can_modify, approved_sha, approved_by)
  VALUES (…, 'open', …, 'pr', headRef, number, url, headRepo, mcm ? 1 : 0, headSha, approver)
  ON CONFLICT (repo_id, number) DO UPDATE SET title, body, url, labels, updated_at, branch, head_repo,
    maintainer_can_modify, approved_sha, approved_by = excluded.*
  ```
  `ON CONFLICT` only ever matches a `pr` row, because issues and pull requests can't share a number.
- `server/src/scheduler/loop.ts`: the guard, and `isAllowedTicket`/`ticketInScope` in place of `isAllowedAuthor`/`inScope` on rows.
- `server/src/http/api.ts:273`, `server/src/spend.ts:342`: use `isAllowedTicket`.
- Docs:
  - `docs/design/workflow.md`: a short "Pull requests from other people" subsection under "Your review": approval rules, what drops the approval, the hand-added label, and that this ticket doesn't merge them yet.
  - `README.md`: one line in the review section.
  - `docs/api.md`: the new `TicketView` fields.
  - `server/AGENTS.md`: the map row for `sync.ts` ("…and import outside pull requests you approved").

Leave alone: `merge.ts`, `runner.ts`, `agent/entrypoint.sh`, the client. The client compiles unchanged with the added type fields.

## Data and interfaces

Migration, appended to `MIGRATIONS` (additive):

```sql
-- Pull requests from other people that you approved (#188). Rows exist only while the approval holds.
ALTER TABLE tickets ADD COLUMN kind TEXT NOT NULL DEFAULT 'issue';  -- 'issue' | 'pr'
ALTER TABLE tickets ADD COLUMN head_repo TEXT;                      -- fork full name; null for a same-repo branch
ALTER TABLE tickets ADD COLUMN maintainer_can_modify INTEGER;
ALTER TABLE tickets ADD COLUMN approved_sha TEXT;                   -- the head commit the approval was for
ALTER TABLE tickets ADD COLUMN approved_by TEXT;                    -- the allowed reviewer who approved it
```

`approved_by` goes beyond the ticket's column list. It lets `isAllowedTicket` re-check the approver against the current allowlist without a GitHub call.

Provider types:

```ts
/** An open pull request, as listed. */
export interface RemotePullRequest {
  number: number;
  nodeId?: string;
  title: string;
  body: string;
  author: string;
  url: string;
  labels: string[];
  updatedAt: string;
  createdAt?: string;
  headRef: string;
  /** The fork's full name; null for a branch in the same repository; undefined when the fork was deleted. */
  headRepo: string | null | undefined;
  headSha: string;
  maintainerCanModify: boolean;
}
// VcsHost
/** Open pull requests, every page. */
listPullRequests(repo: RepoRef): Promise<RemotePullRequest[]>;
/** Who approved `headSha`: the latest approving or changes-requested review of it by one of `reviewers`, when that's an approval. A comment review never counts. */
approvedBy(repo: RepoRef, number: number, headSha: string, reviewers: string[]): Promise<string | null>;
```

API: `TicketView` gains `kind`, `headRepo` and `approvedSha`. No new routes.

## Tests

`server/test/pipeline.test.ts`, in a new `describe('outside pull requests')` under `sync`. Use `fake.vcs.listPullRequests` and `fake.vcs.approvedBy`, a helper `pull(over)` (number 40, `headRef: 'fix-typo'`, `headRepo: 'friend/app'`, `headSha: 'aaa'`, `author: 'friend'`, `labels: []`), and `fake.tickets.listChanged = async () => []` with `pullRequestState` stubbed. In `beforeEach`, clear `seenPulls` and delete rows with `kind = 'pr'`. Cases:

1. Approval by an allowed reviewer (`approvedBy` → `'me'`): the row exists with `kind = 'pr'`, `approved_sha = 'aaa'`, `approved_by = 'me'`, `head_repo = 'friend/app'`, `branch = 'fix-typo'`, `pr_number = 40`, and `setLabels` was called with `(…, 40, [stage:merge], [])`.
2. Approval by someone not allowed, or of an older commit: `approvedBy` → null, so there's no row and no `setLabels`. Also assert that `approvedBy` was called with `headSha 'aaa'` and `getSettings().authors`, so the pinning and allowlist inputs are checked at this layer.
3. A push after approval: import, then list with `headSha: 'bbb'` and the merge label. The row is gone, `setLabels` removed `stage:merge`, and `approvedBy` wasn't called on the second sync.
4. Requested changes: import, then a newer `updatedAt` with `approvedBy` → null. The row is gone and the label removed.
5. Closed: import, then an empty listing. The row is gone.
6. Hand-added label: `labels: [stage:merge]` with `approvedBy` → null. The label is removed and there's no row.
7. Workshop's own pull requests: `headRef: 'workshop/3-add-dark-mode'`, `headRepo: null`, with `author: 'me'` (token) and with `author: 'bot[bot]'` (App), and `approvedBy` → `'me'`. Nothing is imported and `approvedBy` isn't called.
8. Unchanged `updatedAt` on a later sync: `approvedBy` isn't called again.
9. An existing issue's `syncReviews` behaviour is untouched. The existing `sync` tests cover that.

Guard test, in the same file (or near the `mergeApproved`/`launchNow` tests): insert an approved `kind = 'pr'` row at `stage:merge` (`pr_status` null, and again with `'conflict'`), plus a `fake.vcs.merge` spy. Then check that:

- `mergeApproved(false)` doesn't call `merge`/`updateBranch`;
- `buildQueue()` has a candidate for it with `blockedBy` "Workshop doesn't merge pull requests from other people yet";
- `launchNow(id)` throws 409;
- `allocate(...)` starts no run on it.

Run the same checks in a nominated-only repository to confirm the row isn't "Not nominated".

`server/test/github.test.ts`:

- `listPullRequests` maps a fork (`headRepo` is the fork's name), a same-repo branch (`null`, case-insensitive), and a deleted fork (`undefined`).
- `approvedBy` ignores reviews of another commit, ignores a `COMMENTED` review from the owner under token auth (`new GitHubApp({ auth: 'token', slug: 'me', … })`, as in the existing token tests), and returns null when the latest decisive review requests changes.

`server/test/api.test.ts`: only if the `TicketView` schema check covers fields. Otherwise no change.

Run `npm run typecheck` and `npm test` once each when done.

## Risks and open questions

- **Deleting the row** when approval is lost is a choice the ticket's hints leave open ("drop the row" is stated for closed and merged). It keeps views honest with no new UI. Once Merge agents run on these rows (the ticket that lifts the guard), a lost approval must not delete a row that has runs. That ticket should switch to clearing the stage and keeping the row, or stop the run first.
- **Removing every `workshop/` label** on loss also removes labels like `workshop/needs:browser` that someone set on purpose. Acceptable for now, since only Workshop acts on them.
- **A merge label you remove by hand** is added back on the next sync that sees the change, while the approval holds. To withdraw, request changes. Document this in `workflow.md`.
- A contributor could name a fork branch `workshop/…` to stay out of Workshop. That's harmless, because it only means the pull request isn't imported.
- The duplicate checks in `runner.ts` and `raise.ts` will see open `pr` rows as open tickets. That's harmless (only titles are compared for duplicates), and `runner.ts` is out of scope here.
- Rate limit: one extra paginated call per repository per sync, plus one reviews call per changed open pull request.
