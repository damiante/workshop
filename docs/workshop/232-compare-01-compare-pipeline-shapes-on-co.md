# COMPARE-01: Compare pipeline shapes on cost, rework, change requests and time to PR (#232)

## Context

SHAPE-01 (#229) stores the shape each ticket was classified with in `tickets.pipeline_shape` (`'staged' | 'build'`, null on older rows, which means staged; see `shapeOf` in `server/src/tickets.ts`). To choose between the shapes we need four figures per shape, using only records we already keep: cost per merged PR, code-review send-backs per ticket, the share of PRs where you requested changes, and the median time from first run to PR opened. These go on `GET /api/pipeline-shapes` and in a small table on the Usage page. Sample counts are shown so a small sample isn't over-read.

## Approach

A new module, `server/src/shape-stats.ts`, sits beside `ticket-totals.ts`. It reads `tickets`, `spend` and `runs` and computes the figures in TypeScript. It doesn't edit `spend.ts`, only imports `USAGE_RANGES`.

**Which data supports each figure.** The sizing comment said "changes requested" and "PR opened" can't be recovered. Reading the code, both can be recovered from the order of the ticket's runs, as long as the runs are still stored:

- `spend` outlives runs and has `repo`, `ticket`, `agent` and `ts`. Merged PR counts and cost come from `tickets` and `spend`, so they cover all history.
- A Code review send-back (`planReview` in `workflow/transitions.ts`) moves the ticket straight to `design` or `implement`, with no Classifier run in between. A change you request on the PR goes through `sync.ts` to the `reclassify` stage, which always starts a **Classifier run with `mode = 'delta'`** (`nextStep` in `workflow/labels.ts`).
- The PR is opened in the publish step of the Code review run that doesn't send the ticket back (`plan.openPr`), and that run's `ended_at` is written after the PR is opened (`runner.ts` ~1150). So "PR opened" is that run's `ended_at`, accurate to within seconds.
- Runs are deleted after `retentionDays` (30 by default, `cleanup` in `scheduler/loop.ts`). Rework, change requests and time to PR are therefore computed only over tickets whose **run history is complete**, meaning the earliest remaining run is a `classifier` run with `mode = 'normal'`. The response reports that count, and the UI names the retention period. No new tracking is added. The PR must say that these three figures cover only tickets whose runs are still kept, and that `pr_status` alone couldn't answer the question.

### Definitions (per shape, `COALESCE(t.pipeline_shape, 'staged')`)

Ticket rows are those with `kind = 'issue'` that **entered the pipeline**: `pipeline_shape IS NOT NULL`, or the ticket has a `spend` row whose `agent` isn't `'classifier'`. This keeps tickets the Classifier rejected out of staged. A ticket's spend is matched by `spend.repo = repos.full_name AND spend.ticket = tickets.number`.

- **First activity**: the smaller of `MIN(spend.ts)` and `MIN(runs.started_at)` for the ticket. **Range**: keep tickets whose first activity is `>= now - span`, where the span is 24 h, 7, 30 or 90 days, or no limit for `all`. This is a plain cutoff, not calendar buckets, and it's fine because the stats aren't bucketed.
- `tickets`: the number of ticket rows.
- `mergedPrs`: tickets with `pr_number IS NOT NULL AND pr_status = 'merged'`. Pushes to the default branch have no PR, so they don't count.
- `costUsd`: `SUM(spend.cost_usd)` over all the tickets, merged or not. Abandoned work counts against its shape. `costPerMergedPr = costUsd / mergedPrs`, or null when `mergedPrs = 0`.
- **Tracked tickets** (`tracked`): tickets whose earliest run (by `started_at`) is a `normal` Classifier run. For these, walk the runs with `status = 'succeeded'` in `started_at` order:
  - **Send-back**: a `code-review` run whose next succeeded run is a work agent, meaning anything other than `classifier`, `code-review` or `merge`. This also covers a future `build` agent. `sendBacks` is the sum, and `reworkPerTicket = sendBacks / tracked` (null if `tracked = 0`).
  - **PR opened at**: only when the ticket has `pr_number`. It's the `ended_at` of the first `code-review` run that isn't a send-back.
  - `prs`: tracked tickets with `pr_number IS NOT NULL` and a found PR-opened time. `changesRequested`: those `prs` tickets that have a `classifier` run with `mode = 'delta'` (any status, since the request happened either way) or `pr_status = 'changes_requested'` now. `changesRequestedShare = changesRequested / prs` (null if 0).
  - `medianMsToPr`: the median over `prs` of `prOpenedAt - firstRunStartedAt`, or null if there are none. With an even count, take the mean of the two middle values.

Always return both shapes, `staged` then `build`, with zeros and nulls when there is no data.

## Changes

- **`server/src/api-types.ts`**: add `ShapeStats` and `PipelineShapeStats` (below). Types only.
- **`server/src/shape-stats.ts`** (new): `export function pipelineShapeStats(range: UsageRange, now = Date.now()): PipelineShapeStats`. Use one query for ticket rows with cost and first activity (grouped by ticket, with spend aggregated in a subquery), and one query for the runs of those tickets (`SELECT ticket_id, agent, mode, status, started_at, ended_at FROM runs WHERE ticket_id IN (...) ORDER BY ticket_id, started_at`, or join on the same filter). Then fold per ticket in TypeScript. Read `retentionDays` from `getSettings()`. Add a doc comment on each definition, in the style of `ticket-totals.ts`.
- **`server/src/http/api.ts`**: add `apiRouter.get('/pipeline-shapes', …)` next to `/usage/history`, validating `range` (default `'30d'`) the same way and with the same message (`'Range must be 24h, 7d, 30d, 90d or all.'`).
- **`server/src/http/openapi.ts`**: add `ShapeStats` and `PipelineShapeStats` schemas, plus the `'/pipeline-shapes'` path with a `range` query, next to `/usage/history`.
- **`docs/api.md`**: add a curl example after the usage history one: `curl "$WORKSHOP/api/pipeline-shapes?range=90d" …`, with a one-line comment.
- **`docs/design/workflow.md`**: add one sentence beside the pipeline-shape paragraph from SHAPE-01, saying the Usage page compares shapes and how send-backs and change requests are inferred from runs (within retention).
- **`client/src/pages/Usage.tsx`**: add a `PipelineShapes({ range })` panel after `TicketUsage`. It always renders, outside the `data &&` block, because it has its own fetch: `useApi<PipelineShapeStats>(`/pipeline-shapes?range=${range}`, ['runs', 'tickets'])`. Use the existing `Panel`, `table-wrap`/`spend-table` markup, `money` and `duration` (`duration(0, ms)`).
  - Rows: Staged, Build. Columns and cell text:
    - "Tickets": `tickets`.
    - "Merged PRs": `mergedPrs`.
    - "Cost per merged PR": `money(costPerMergedPr)`, with `of ${money(costUsd)}` muted.
    - "Rework per ticket": `1.5` followed by `(3 in 2 tickets)`.
    - "Changes requested": `25%` followed by `(1 of 4 PRs)`.
    - "Median time to PR": `2 h 10 min` followed by `(4 PRs)`.
  - A null figure shows "Not enough data" in the muted style.
  - Intro text, plain and in sentence case: "Tickets that started in this range, by how they were built. Cost counts every ticket, merged or not. Rework, changes requested and time to PR only count tickets whose runs are all still kept (runs are deleted after {retentionDays} days)."
  - If both shapes have `tickets = 0`: "No tickets started in this range."

## Data and interfaces

```ts
/** One pipeline shape's figures for the Usage page (#232). */
export interface ShapeStats {
  shape: PipelineShape;
  /** Tickets of this shape whose first agent activity is in the range. */
  tickets: number;
  mergedPrs: number;
  /** Token-equivalent cost of all those tickets, merged or not. */
  costUsd: number;
  costPerMergedPr: number | null;
  /** Tickets whose runs are all still kept (earliest is the first Classifier run); the next figures cover only these. */
  tracked: number;
  sendBacks: number;
  reworkPerTicket: number | null;
  /** Tracked tickets with a pull request. */
  prs: number;
  changesRequested: number;
  changesRequestedShare: number | null;
  medianMsToPr: number | null;
}
export interface PipelineShapeStats {
  range: UsageRange;
  retentionDays: number;
  /** staged, then build. */
  shapes: ShapeStats[];
}
```

`GET /api/pipeline-shapes?range=24h|7d|30d|90d|all` (default `30d`) returns `200 PipelineShapeStats`. A bad range returns `400 { error }`. There are no schema or settings changes.

## Tests

- **`server/test/shape-stats.test.ts`** (new). Set it up like `spend.test.ts`: `initDb(':memory:')`, then insert a connection, a repo and tickets, plus `runs` and `spend` rows directly. Seed:
  - Staged A: merged PR. Runs: classifier (normal), design, design-review, implement, code-review, implement (a send-back), code-review (opens the PR), then a delta classifier, implement and code-review (a change request). Spend on several runs.
  - Staged B: open, with no PR. Classifier and implement runs, plus spend. It counts in tickets and cost, but not in merged PRs or PRs.
  - Build C: merged PR. Runs: classifier, implement, code-review (opens the PR), with no send-back. The `pipeline_shape = 'build'` ticket uses `implement`, since there's no build agent yet.
  - Build D: merged PR whose early runs were deleted. Its earliest remaining run is code-review, but its spend rows include old ones. It counts in mergedPrs and cost, but not in `tracked`.
  - Rejected E: `pipeline_shape` null, only classifier spend. Excluded.
  - Old ticket F: first activity before the 7d cutoff. In `all` but not in `7d`.

  Assert exact figures per shape: counts, `costPerMergedPr`, `sendBacks`/`reworkPerTicket`, `changesRequested`/`prs`, and `medianMsToPr` (use an even count on one shape to check the two-value median). Also check that failed runs are ignored in the send-back walk, and that both shapes come back with nulls on an empty range.
- **`server/test/api.test.ts`**: add a `describe('pipeline shapes')` block. Check that `?range=1y` gives 400 with the message, that the default gives 200 with `shapes.map(s => s.shape)` equal to `['staged', 'build']`, and that it returns `retentionDays`.
- Run `npm run typecheck` and `npm test`, once each. There is no client unit test unless the formatting is pulled out into a helper. If it is, test it in `client/test/`.

## Risks and open questions

- **Retention**: with the default 30 days, three of the figures only cover recent tickets. This is reported in the response and the UI, not fixed here. Keeping a durable record of send-backs, change requests and PR-open times would be a separate ticket.
- **Inference edges**: if you move a ticket to `reclassify` by hand, it counts as a change request, which is close to what you meant. If you move a ticket from code review back to implementation by hand, it counts as a send-back. Tickets that push to the default branch never have a PR, so they're absent from the PR figures.
- **The build shape has no runs yet**: its rows will be zero until the Build agent ticket lands. The "work agent" rule (anything but classifier, code-review and merge) already covers a `build` agent.
