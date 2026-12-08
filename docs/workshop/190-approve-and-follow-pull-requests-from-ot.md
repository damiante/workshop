# 190 — Approve and follow pull requests from other people in Workshop

## Context

OPR-01 (#188) imports a pull request from someone else once one of your authors approves its head commit **on GitHub**: a `tickets` row with `kind = 'pr'`, `approved_sha`, `approved_by` and `workshop/stage:merge`. Merging is still blocked by a guard in `loop.ts` (lifted by #189).

This ticket lets the owner do the same from Workshop: list a repository's open pull requests from other people, approve one ("Merge this pull request"), withdraw it, and see approved ones on the Tickets page. It works the same with a GitHub App and a personal access token, because it only reads pull requests and edits labels, as the sync already does under both.

## Approach

**An approval made in Workshop is recorded in Workshop, not as a GitHub review.** Posting an `APPROVE` review was the alternative. It fails under App sign-in (the review is by `slug[bot]`, which isn't one of your authors, so `approvedBy` would ignore it), GitHub refuses it when the owner opened the pull request themselves under a token, and it would count toward the branch protection's required reviews, which is not what the owner asked for. The ticket's hint (record `approved_sha`, add the label, upsert the row) matches this choice.

So a new column `approved_here` marks a row you approved in Workshop. `approved_by` stays null on those rows (Workshop has a single owner and no login for them).

**The sync must keep a Workshop approval.** Adding the label changes the pull request's `updated_at`. The next sync then reads reviews, finds no GitHub approval and would drop the row. The one sync change: when the row has `approved_here = 1`, skip `approvedBy` and keep the approval. Everything else stays: a head that moved, or a closed pull request, still drops the row. An approval stays pinned to `approved_sha`.

**The approval is pinned to the commit the owner looked at.** The approve request carries the `sha` the list showed. If the head moved since, it's refused, so a push between reading and clicking can't be approved unseen.

**Reuse OPR-01's code path.** The upsert and the "lose" step in `syncOutsidePulls` move into `tickets.ts` as `storeOutsidePull` and `dropOutsidePull`. Both the sync and the new routes call them. The sync otherwise behaves exactly as before.

**Unapprove only withdraws Workshop's own approval.** A GitHub approval would just be imported again on the next sync, so for those rows the route answers 409 and tells the owner to request changes on GitHub.

**Routes live on `apiRouter`**, so they're in OpenAPI (the test requires it). Approving refuses API tokens inline with its own message, because `sessionOnly`'s text is about connections. Listing is open to tokens. Unapproving is allowed with a write token, because withdrawing approval never merges code.

## Changes

### Server

- `server/src/db.ts`: append one migration (see Data).
- `server/src/tickets.ts`:
  - `TicketRow.approved_here: number` with a one-line doc comment.
  - `isAllowedTicket`: for `kind = 'pr'`, `t.approved_sha !== null && (t.approved_here === 1 || isAllowedAuthor(t.approved_by ?? '', repo))`.
  - `storeOutsidePull(repo, pull: RemotePullRequest, approval: { by: string | null; here: boolean }): TicketRow`. This is the existing upsert from `sync.ts`, plus `approved_here` in the column list and in `DO UPDATE SET`. It returns the stored row.
  - `dropOutsidePull(repo, number, labels: string[], row?: TicketRow)`. This is `lose` from `sync.ts`: remove the `workshop/` labels through `sourceFor(repo).setLabels`, then delete the row if there is one. It returns whether a row was deleted. The caller publishes.
  - `ticketView`: add `approvedBy` (`t.approved_by`) and `approvedInWorkshop` (`t.approved_here === 1`).
  - `outsidePullView(pull, row?)` → `OutsidePullView` (below). It's approved when `row?.approved_sha === pull.headSha`.
- `server/src/scheduler/sync.ts`, in `syncOutsidePulls` only:
  - `lose` calls `dropOutsidePull` and sets `touched`.
  - The upsert becomes `storeOutsidePull(repo, pull, { by: approver, here: false })`.
  - Before `approvedBy`: if `row?.approved_here`, call `storeOutsidePull(repo, pull, { by: null, here: true })`, re-apply the merge label with `editLabels`, `seenPulls.set`, then `continue`. That refreshes the title and `updated_at`.
  - Leave the head-moved and closed checks as they are.
- `server/src/providers/types.ts`:
  - `RemotePullRequest` gains `draft: boolean`.
  - `VcsHost` gains `pullRequest(repo, number): Promise<(RemotePullRequest & { state: 'open' | 'closed' | 'merged' }) | null>`, which returns null when there's no such pull request.
- `server/src/providers/github/index.ts`:
  - Extract the `listPullRequests` mapper into `pullOf(p, repo)` and add `draft: Boolean(p.draft)`.
  - `pullRequest` uses `GET /repos/{owner}/{repo}/pulls/{pull_number}`, maps it with `pullOf`, and works out `state` like `pullRequestState` does. It returns null on 404.
- `server/src/http/api.ts`: three routes, described below. Add a small `outsideRepoParam(id)` helper (whole number, otherwise 400; 404 "Repository not found."), like `ticketParam`. Wrap provider errors from listing as `HttpError(502, "Workshop couldn't list the pull requests: …")`, as `/repos/:id/contributors` does.
- `server/src/http/openapi.ts`: add the three paths and an `OutsidePullView` schema, plus `approvedBy` and `approvedInWorkshop` on `TicketView`. Mark approve as session only in its description.

#### `GET /api/repos/:id/pull-requests`

1. Call `vcsFor(repo).listPullRequests`.
2. Drop the ones `syncOutsidePulls` skips: `headRef` starting `workshop/`, and `headRepo === undefined`. Export a predicate `isOutsidePull(pull)` from `tickets.ts` and use it in both places.
3. Map each one with `outsidePullView` against the `kind = 'pr'` rows of that repository (one query).
4. Sort by number, newest first.

Nothing is stored.

#### `POST /api/repos/:id/pull-requests/:number/approve`

Body: `{ "sha": "<40-hex head commit>" }`. Checks, in this order:

| Condition | Status | `error` |
|---|---|---|
| API token (`res.locals.token`) | 403 | "API tokens can't approve code. Sign in to Workshop to approve a pull request." |
| `sha` missing or not 40 hex characters | 400 | "Say which commit you're approving (sha)." |
| Repository turned off | 409 | "Turn the repository on first." |
| `pullRequest` returns null | 404 | "Pull request #N wasn't found in owner/repo." |
| `state` is `merged` or `closed` | 409 | "Pull request #N is already merged." / "Pull request #N is closed." |
| `draft` | 409 | "Pull request #N is a draft. Approve it once it's ready for review." |
| `headRef` starts `workshop/` | 409 | "Workshop opened this pull request itself. It follows it through its ticket." |
| `headRepo === undefined` | 409 | "The fork this pull request came from was deleted, so Workshop can't merge it." |
| `sha` ≠ `headSha` (case-insensitive) | 409 | "Pull request #N has new commits since you looked. Review them, then approve again." |

Then:

1. If a `kind = 'pr'` row already has `approved_sha === headSha`, answer with its `ticketView`. That makes the route idempotent, and a GitHub approval stays a GitHub approval.
2. Otherwise `storeOutsidePull(repo, pull, { by: null, here: true })`, `publish('tickets')`, then `editLabels(row, [label.stage('merge')], [])`.
3. If the label edit throws, answer 502 "Workshop recorded your approval but couldn't add the label on GitHub: …. It tries again on the next sync." The sync's unchanged path re-applies the label.
4. `kick()`, then answer `ticketView(row, repo)`.

#### `POST /api/repos/:id/pull-requests/:number/unapprove`

| Condition | Status | `error` |
|---|---|---|
| No `kind = 'pr'` row | 404 | "Workshop isn't following pull request #N." |
| `approved_here = 0` | 409 | "{approved_by} approved this pull request on GitHub. Request changes there to stop Workshop merging it." |
| `activeRunId(row.id)` | 409 | "An agent is working on this pull request. Stop its run first." |

Otherwise call `dropOutsidePull(repo, number, labelsOf(row), row)`, `publish('tickets')`, and answer `{ "ok": true }`. If removing the label fails, the error propagates and the row stays. That's safer than a leftover merge label with no row behind it, although the next sync would remove that label anyway.

### Client

- `client/src/components/OutsidePulls.tsx` (new): a `<details>` panel titled "Pull requests from other people", closed by default, on the Tickets page between the toolbar and the board. Its contents mount only while it's open, so the page doesn't call GitHub on every load.
  - Repositories come from `useApi<RepoView[]>('/repos', ['repos'])`, enabled ones only. When the page's repository filter is set, only that one is shown.
  - Each repository is a sub-list fed by `useApi<OutsidePullView[]>('/repos/{id}/pull-requests', ['tickets'])`, under a heading with the repository's name. Its empty state is "No open pull requests from other people."
  - Each pull request shows:
    - `#N` and the title, linked to the pull request;
    - "by {author}";
    - "from {headRepo}" or "from branch {headRef}";
    - a "Draft" tag;
    - the short SHA in mono.
  - The action depends on the pull request:
    - Not approved: a "Merge this pull request" button (disabled for drafts). It opens a `Modal` with this copy: "Workshop merges commit `abc1234` as it is now: through GitHub when it can, or with the Merge agent when it conflicts. If anyone pushes again, it waits for you to approve the new commits."
    - From a fork, the modal adds: "Resolving conflicts may push {author}'s code to a branch in this repository, where workflows run with the repository's secrets."
    - The modal's confirm button is "Merge this pull request" and sends `{ sha: headSha }`.
    - Approved in Workshop: muted "Approved in Workshop" and a "Stop merging" button (unapprove).
    - Approved on GitHub: muted "Approved on GitHub by {login}".
  - Errors go through `ErrorNote`, showing the server's message.
- `client/src/pages/Tickets.tsx`: render `<OutsidePulls repo={repo} />`. In `Card`, for `t.kind === 'pr'`:
  - Add a "Pull request" tag, and a small muted line "by {author} · from {headRepo ?? 'a branch in this repository'}". The title already links to the pull request (`t.url`).
  - Hide the separate "Pull request #N" link, "Change status", `NominateControls` and `PushControls`. Stage edits and pushes don't apply to someone else's pull request.
  - Show the same "Stop merging" button when `approvedInWorkshop`, otherwise "Approved on GitHub by {approvedBy}".
  - Put the stop-merging control in `OutsidePulls.tsx` as an exported `StopMerging` component, so the card and the list share it.
- Use only existing `theme.css` classes (`tag`, `row`, `small`, `muted`, `stack`, `card`). Add CSS only if the list needs a compact row layout, using the existing tokens.

### Docs

- `docs/api.md`: the three routes, their refusals, the session-only approve, and the new `TicketView` fields `approvedBy` and `approvedInWorkshop`.
- `docs/design/workflow.md`, in the "Pull requests from other people" subsection:
  - you can approve in Workshop too, and the approval is pinned to the commit you saw;
  - a push drops it;
  - "Stop merging" withdraws a Workshop approval, while a GitHub approval is withdrawn on GitHub;
  - the fork secrets warning.
- `README.md`: extend the line about outside pull requests: "or approve it from the Tickets page".
- `server/AGENTS.md`: the `tickets.ts` map row mentions outside pull request rows. `client/AGENTS.md`: add `OutsidePulls` to the components row.

## Data and interfaces

Migration, appended to `MIGRATIONS`:

```sql
-- Pull requests from other people you approved in Workshop rather than with a GitHub review (#190).
ALTER TABLE tickets ADD COLUMN approved_here INTEGER NOT NULL DEFAULT 0;
```

`server/src/api-types.ts`:

```ts
// TicketView gains:
/** Who approved this pull request on GitHub; null when you approved it in Workshop, and for an issue. */
approvedBy: string | null;
/** You approved this pull request in Workshop; Stop merging withdraws it. */
approvedInWorkshop: boolean;

/** An open pull request from someone else on a repository (GET /repos/{id}/pull-requests). */
export interface OutsidePullView {
  number: number;
  title: string;
  url: string;
  author: string;
  /** The fork's full name; null for a branch in this repository. */
  headRepo: string | null;
  headRef: string;
  headSha: string;
  draft: boolean;
  /** The Workshop ticket while the current head is approved, in Workshop or on GitHub; null when it isn't. */
  ticketId: number | null;
  /** Approved in Workshop (true), on GitHub (false), or not approved (null). */
  approvedInWorkshop: boolean | null;
  /** The GitHub reviewer, when approved on GitHub. */
  approvedBy: string | null;
}
```

## Tests

**`server/test/api.test.ts`**, new `describe('pull requests from other people')`:

- Setup:
  - Extend `fakeVcs` with `listPullRequests` and `pullRequest`.
  - Record `fakeTickets.setLabels` with `vi.fn`.
  - Insert a GitHub connection and an enabled repo as the repo tests do (around line 748).
  - Add a `pull(over)` helper: number 40, `headRef: 'fix-typo'`, `headRepo: 'friend/app'`, `headSha: 'a'.repeat(40)`, `draft: false`, `state: 'open'`.
- Approve with a session: 200, the row has `kind = 'pr'`, `approved_sha` set to the head, `approved_here = 1`, and `branch`/`head_repo` set. `setLabels` was called with `(…, 40, ['workshop/stage:merge'], [])`, and the response is a `TicketView` with `approvedInWorkshop: true`.
- Approve again with the same sha: 200, no second row and no second label call.
- Refusals, each with no row and no `setLabels` call:
  - closed (409);
  - merged (409);
  - draft (409);
  - Workshop's own (`headRef: 'workshop/3-x'`, 409);
  - deleted fork (409);
  - stale `sha` (409);
  - missing `sha` (400);
  - unknown number (404);
  - write API token (403, with the "API tokens can't approve code" message).
- Unapprove: the row is gone and `setLabels` removed `workshop/stage:merge`. Then:
  - 404 when nothing is followed;
  - 409 on a row with `approved_here = 0, approved_by = 'me'`;
  - 409 with an active run.
- List: Workshop's own and deleted-fork pull requests are left out; an approved one has `ticketId` and `approvedInWorkshop: true`; a moved head shows not approved. Check the keys against the `OutsidePullView` OpenAPI schema. The existing OpenAPI route test covers the new paths.

**`server/test/pipeline.test.ts`**, in `describe('outside pull requests')`:

- A row with `approved_here = 1` survives a sync with a newer `updatedAt` while `approvedBy` returns null. `approvedBy` isn't called, and the label is kept.
- The same row is dropped, and its label removed, when `headSha` changes.
- The existing OPR-01 cases still pass after the extraction. Add `draft: false` to their `pull()` helper.

**`server/test/github.test.ts`**: `pullRequest` maps a draft fork pull request (`draft`, `headRepo`, `state`), reports `merged`, and returns null on 404. `listPullRequests` maps `draft`.

**Browser:**

1. Run the app: `npm run build`, then the server with a fake or real GitHub connection. If a real connection isn't available, insert rows and stub the provider.
2. Screenshot the Tickets page at desktop and phone widths, in both themes: the open panel with an unapproved fork pull request, the confirm modal, and an approved `Pull request` card.
3. Save the screenshots to `/work/media/`.

Run `npm run typecheck` and `npm test` once each when done.

## Risks and open questions

- **Race with a running sync.** A sync that read the row before an approval was stored may see stale `pull.labels` without the new label, so it removes nothing. The next sync settles it. Acceptable.
- **A GitHub approval and a Workshop approval at once.** Unapproving a Workshop approval while a GitHub approval of the same head exists makes the next sync import it again as a GitHub approval. That's correct, and it's documented.
- **Drafts approved on GitHub** are still imported by the sync, which OPR-01 left alone and which is out of scope here. Only the Workshop route refuses drafts.
- **The list calls GitHub** once per enabled repository while the panel is open, and again whenever `tickets` publishes. The panel being closed by default keeps that small. A cache can come later if rate limits show up.
- **Merging is still guarded** until #189. Approved rows show "Workshop doesn't merge pull requests from other people yet" as their next step. The button copy describes the intended outcome, as the ticket asks.
