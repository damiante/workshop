# #229 [SHAPE-01] Per-repository pipeline shape setting

## Context

Each repository should choose how a ticket is built: `staged` (today: Design → Design adversary → Implementation) or `build` (one Build agent, added by a later ticket). This ticket stores and shows the choice only. It doesn't change routing. The ticket records the shape when the Classifier accepts it, so changing the repository setting later never moves a ticket that is already in flight.

## Approach

Follow the `rework_on` pattern exactly: a `TEXT` column with a default, a string union in `api-types.ts`, validation in the repo `PUT`, and a `<select>` in the repository row. The ticket gets its own nullable column. Workshop writes it in `publishRun` (runner) when a classifier run's result is `accept`, not through `planTransition`, because this ticket must not touch `transitions.ts`.

Rule for writing the ticket's shape:
- `normal` mode (a ticket starting from scratch): set it to the repository's current `pipeline_shape`.
- `delta` mode (re-sizing requested changes on a ticket in flight): keep the stored shape and only fill a null (`COALESCE(pipeline_shape, ?)`).

Do this inside a publish `step('shape', …)`, so that a publish retried after a GitHub failure doesn't pick up a setting changed in between.

Read side: `shapeOf(t) = t.pipeline_shape ?? 'staged'` (exported from `tickets.ts` for the later routing tickets). `TicketView.pipelineShape` is `shapeOf(t)` once the ticket has been sized (it has a size label), and `null` before classification and for `pr` tickets. This lets older classified tickets read as `staged`.

**Deviations from the hints (mention them in the PR):** the repo settings endpoint is `PUT /api/repos/:id` in `server/src/http/connections.ts`, not `http/api.ts`. It is session-only and not in the OpenAPI document or `docs/api.md`, and it stays that way, like `reworkOn`. `openapi.ts` and `docs/api.md` change only for the new `TicketView.pipelineShape` field.

## Changes

- `server/src/db.ts`: **append** one migration at the end of `MIGRATIONS`. Never insert it earlier: see 0fa9517.
  ```sql
  -- How a ticket is built (#229): staged (design, implementation) or build (one Build agent).
  ALTER TABLE repos ADD COLUMN pipeline_shape TEXT NOT NULL DEFAULT 'staged';
  ALTER TABLE tickets ADD COLUMN pipeline_shape TEXT; -- the repository's shape when the Classifier accepted it; null on older rows means staged
  ```
- `server/src/api-types.ts`:
  - Add `export type PipelineShape = 'staged' | 'build';`, with a doc comment, next to `ReworkOn`.
  - Add `pipelineShape: PipelineShape` to `RepoView`, with the comment "How tickets are built. Tickets keep the shape they were classified with."
  - Add `pipelineShape: PipelineShape | null` to `TicketView`, with the comment "How this ticket is built, fixed when it was classified; null until then."
- `server/src/tickets.ts`:
  - Add `pipeline_shape: PipelineShape` to `RepoRow` and `pipeline_shape: PipelineShape | null` to `TicketRow`.
  - In `repoView`, add `pipelineShape: r.pipeline_shape`.
  - In `ticketView`, add `pipelineShape: state.size ? shapeOf(t) : null`.
  - Export `shapeOf`.
- `server/src/http/connections.ts` (`PUT /repos/:id`):
  - Destructure `pipelineShape`.
  - Validate it with the other checks, before any write: `check(pipelineShape === 'staged' || pipelineShape === 'build', 'Choose staged or build for "Pipeline shape".')`.
  - Write it after the `reworkOn` write: `UPDATE repos SET pipeline_shape = ?`.
- `server/src/scheduler/runner.ts` (`publishRun`): after the `createBranch` block, add:
  ```ts
  if (r.agent === 'classifier' && (result as ClassifierResult).decision === 'accept') {
    await step('shape', async () => {
      run(r.mode === 'delta' ? 'UPDATE tickets SET pipeline_shape = COALESCE(pipeline_shape, ?) WHERE id = ?' : 'UPDATE tickets SET pipeline_shape = ? WHERE id = ?', ctx.repo.pipeline_shape, t.id);
    });
  }
  ```
  `step` takes `() => Promise<unknown>`, so the callback is `async`. Import `ClassifierResult` as a type if it isn't imported already. Don't change `transitions.ts` or the prompts.
- `server/src/http/openapi.ts`: in the `TicketView` schema, add `pipelineShape: { ...nullable(enumOf('staged', 'build')), description: 'How this ticket is built, fixed when it was classified; null until then.' }`.
- `client/src/repo-settings.ts`:
  - Add `pipelineShape: PipelineShape` to `RepoDraft` and to the `Pick` in `repoChanges`.
  - Add `if (draft.pipelineShape !== repo.pipelineShape) body.pipelineShape = draft.pipelineShape;`.
- `client/src/pages/Connections.tsx` (`RepoRow`):
  - Add `pipelineShape` to `saved()`.
  - Add a `<select>` right after "Send back for rework on", in the same markup. The label is "Pipeline shape", with options `staged` "Staged: design, implementation" and `build` "Single Build agent".
  - Use this `title`: "How Workshop builds a ticket. A ticket keeps the shape it had when it was classified. For now every ticket is still built in stages." The later Build agent ticket drops the last sentence.
- `client/src/pages/Ticket.tsx`: in the tag row after the size tag, add `{t.pipelineShape && <span className="tag">{t.pipelineShape === 'build' ? 'Single Build agent' : 'Staged'}</span>}`.
- Client fixtures that build a full `TicketView` or `RepoView`/`RepoDraft` need the new field so that typecheck passes. Expect `client/test/repo-changes.test.ts` at least, and any `TicketView` literals that `npm run typecheck` reports.
- `docs/api.md`: in the paragraph "Tickets carry `kind` …" (around line 188), add: "`pipelineShape` (`staged` or `build`) is how the ticket is built, fixed from its repository's **Pipeline shape** setting when the Classifier accepted it. Tickets classified before the setting existed read as `staged`, and it's null until classification."
- `docs/design/workflow.md`: next to the `repos.rework_on` paragraph, add one sentence about `repos.pipeline_shape` / `tickets.pipeline_shape` and the "fixed at classification" rule, and say that routing doesn't use it yet.

## Data and interfaces

- DB: `repos.pipeline_shape TEXT NOT NULL DEFAULT 'staged'`, `tickets.pipeline_shape TEXT NULL`.
- `PUT /api/repos/:id` accepts `pipelineShape: 'staged' | 'build'`. Anything else is 400 `Choose staged or build for "Pipeline shape".`, and no field is saved. `GET /api/repos` returns `pipelineShape`.
- `TicketView.pipelineShape: 'staged' | 'build' | null` (in OpenAPI).

## Tests

- `server/test/db.test.ts`: new `describe('the pipeline shape migration')`.
  - Run every migration but the last on an in-memory DB (as in `before()`/`apply`) and insert a repo and a ticket.
  - Run `MIGRATIONS.at(-1)`.
  - Expect `repos.pipeline_shape` = `'staged'`, `tickets.pipeline_shape` = `null`, and the other columns of the existing rows unchanged.
  - Note: `'the task skills migration'` also uses `MIGRATIONS.at(-1)`. It should still pass, because it only inserts a task. If it breaks, pin it to the skills migration by content (`findIndex`), not by position.
- `server/test/api.test.ts`: `describe('pipeline shape')`, modelled on `'send back for rework on'`.
  - It defaults to `staged` in `GET /api/repos`.
  - `PUT {pipelineShape: 'build'}` returns 200 with `pipelineShape: 'build'`.
  - `'sometimes'`, `3` and `null`, each sent together with `priority: 4`, return 400 with the exact message, and neither field is saved.
  - Also check that `GET /api/tickets/:id` carries `pipelineShape`: `null` before classification, `'staged'` for a ticket with a size label and a null column.
- `server/test/pipeline.test.ts`: next to `'classifies, sizes, and creates the linked branch'`.
  - Set `repos.pipeline_shape = 'build'` and classify (`accept`, normal mode). The ticket row has `'build'`.
  - Then set the repo to `'staged'`. The ticket still reads `'build'`.
  - Run a `delta` classification (as at line ~1711). It keeps `'build'`.
  - A `needs_info`/`reject` classification leaves the column null.
- `client/test/repo-changes.test.ts`: `pipelineShape` is sent only when it changed.
- Run `npm run typecheck` and `npm test` once each when done.

## Risks and open questions

- Choosing `build` has no effect until the Build agent ticket lands. The tooltip says so. The setting is still worth shipping first, as the ticket asks.
- The tag on the ticket page shows "Staged" on every classified ticket. That is a little noisy, but it's what "show it on the ticket page" asks for, and it makes later comparisons visible. Hiding it for `staged` would be a one-line change if the owner prefers.
- A ticket whose labels are reset so that it is classified again in `normal` mode takes the repository's current shape. It starts over, so that's intended.
