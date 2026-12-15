# #230 [ADVERSARY-01] Make the Design adversary opt-in

## Context

Today, every L and XL ticket goes from Design to the Design adversary (`stageAfterDesign` in `server/src/workflow/labels.ts`). The owner wants this review to run only when asked. Each repository gets a **Design adversary** setting:
- `large` (the default) keeps today's behaviour.
- `label` runs the adversary only on tickets labelled `workshop/adversary`.
- `off` never runs it.

The Design adversary stays pickable as a task agent. That code path is separate, so it needs no change.

## Approach

Copy the SHAPE-01 / `rework_on` pattern: a `TEXT NOT NULL DEFAULT 'large'` column on `repos`, a string union in `api-types.ts`, validation and a write in `PUT /api/repos/:id`, and a `<select>` in the repository row.

Routing: `stageAfterDesign(size, labels, setting)` decides as follows:

| setting | M, no label | L/XL, no label | any size, with `workshop/adversary` |
|---|---|---|---|
| `large` | implement | design-review | design-review |
| `label` | implement | implement | design-review |
| `off` | implement | implement | implement |

The label also counts under `large`, so asking for an adversary on an M ticket works with the default setting. No existing ticket has the label, so nothing changes until the owner adds one. Only tickets that get a design (M, L, XL) ever reach this function: XS/S go straight to implementation.

The setting is read each time Design publishes, including after a rework sends the ticket back to design. It is not fixed at classification like `pipeline_shape`, because the stage it controls comes later and the hints say "consults the setting". It applies to the `staged` shape only. The `build` shape isn't routed yet (BUILD-02), and when it is, it won't reach `stageAfterDesign`.

The label is registered in `LABEL_DEFS`, so `ensureLabels` creates it in the repository. Workshop never adds or removes it. `planTransition` only moves stage labels, so nothing in it touches this label.

**Deviations from the hints (mention them in the PR):**
- The repo settings endpoint is session-only and not in the OpenAPI document or `docs/api.md`, same as SHAPE-01. No `TicketView` field is added, so `openapi.ts` and `docs/api.md` don't change.
- `stageAfterDesign` lives in `labels.ts`. `transitions.ts` only calls it.

## Changes

- `server/src/db.ts`: append a migration:
  ```sql
  -- When the Design adversary reviews a design (#230): large (L and XL tickets), label (tickets labelled workshop/adversary) or off.
  ALTER TABLE repos ADD COLUMN design_adversary TEXT NOT NULL DEFAULT 'large';
  ```
- `server/src/api-types.ts`:
  - Add, after `PipelineShape`: `/** When the Design adversary reviews a design: L and XL tickets, only tickets labelled workshop/adversary, or never. A labelled ticket always gets it unless it's off. */ export type DesignAdversary = 'large' | 'label' | 'off';`
  - Add `designAdversary: DesignAdversary` to `RepoView`, after `pipelineShape`.
- `server/src/tickets.ts`: add `design_adversary: DesignAdversary` to `RepoRow`, and `designAdversary: r.design_adversary` to `repoView`.
- `server/src/workflow/labels.ts`:
  - Add `/** You want the Design adversary to review this ticket's design. Workshop never adds or removes it. */ adversary: 'workshop/adversary',` to `label`.
  - Add `{ name: label.adversary, color: '5c6b73', description: 'Workshop: the Design adversary reviews the design (if the repository allows it)' }` to `LABEL_DEFS`. A GitHub label description can be at most 100 characters.
  - Replace `stageAfterDesign`:
    ```ts
    /** M, L and XL get a design; the Design adversary reviews it per the repository's setting (undefined is large). */
    export function stageAfterDesign(size: Size | null, labels: string[], setting: DesignAdversary = 'large'): 'implement' | 'design-review' {
      if (setting === 'off') return 'implement';
      if (labels.includes(label.adversary)) return 'design-review';
      return setting === 'large' && (size === 'l' || size === 'xl') ? 'design-review' : 'implement';
    }
    ```
  - Update the comment on `stageAfterClassify` ("L/XL also get a design review") to say the adversary depends on the setting.
- `server/src/workflow/transitions.ts`:
  - Add `/** When the Design adversary runs. Undefined is large. */ designAdversary?: DesignAdversary;` to `PlanContext`.
  - In the `design` case, change the call to `stageAfterDesign(ctx.state.size, ctx.labels, ctx.designAdversary)`.
- `server/src/scheduler/runner.ts`: in the `planTransition` context in `publishRun` (around line 975), add `designAdversary: ctx.repo.design_adversary,` next to `reworkOn`.
- `server/src/http/connections.ts` (`PUT /repos/:id`):
  - Destructure `designAdversary`.
  - Validate it with the other checks: `check(['large', 'label', 'off'].includes(designAdversary), 'Choose large, label or off for "Design adversary".')`.
  - Write it next to `pipeline_shape`. When the value is `'label'` and `repo.enabled && enabled !== false`, first `await sourceFor(repo).ensureLabels(repoRef(repo), LABEL_DEFS)`, as `raiseTickets` does. Repositories enabled before this change don't have the label yet.
- `client/src/repo-settings.ts`: add `designAdversary: DesignAdversary` to `RepoDraft` and to the `Pick`. Add `if (draft.designAdversary !== repo.designAdversary) body.designAdversary = draft.designAdversary;`.
- `client/src/pages/Connections.tsx` (`RepoRow`):
  - Add `designAdversary` to `saved()`.
  - Add a `<select>` after "Pipeline shape", in the same markup:
    - Label: "Design adversary".
    - Options: `large` "L and XL tickets", `label` "Tickets labelled workshop/adversary", `off` "Never".
    - `title`: "When the Design adversary reviews a design before implementation. Add the workshop/adversary label to a ticket to ask for it on that ticket, unless this is Never."
- Client fixtures with a full `RepoView` or `RepoDraft` (at least `client/test/repo-changes.test.ts`) get the new field. Fix whatever `npm run typecheck` reports.
- `docs/design/workflow.md`:
  - Labels table: add a `workshop/adversary` row ("You want the Design adversary on this ticket. Only you add or remove it; see **Design adversary** below").
  - Transition table, line 62: the Design row becomes `stage:implement`, or `stage:design-review` per the repository's **Design adversary** setting.
  - After the pipeline shape paragraph (line 92), add a paragraph on `repos.design_adversary`, with the routing table above in prose. Say that it's read when Design finishes and that it applies to the staged shape.
- `README.md` line 28: "**Design review** (L and XL only by default; per repository, only on tickets labelled `workshop/adversary`, or never)."

## Data and interfaces

- DB: `repos.design_adversary TEXT NOT NULL DEFAULT 'large'`.
- `PUT /api/repos/:id` accepts `designAdversary: 'large' | 'label' | 'off'`. Anything else returns 400 `Choose large, label or off for "Design adversary".`, and no field is saved. `GET /api/repos` returns `designAdversary`.
- New GitHub label `workshop/adversary`, created by `ensureLabels`.

## Tests

- `server/test/workflow.test.ts`, in `planTransition` next to "design goes to implement for M and to design review for L/XL":
  - `it.each` over setting × size (`m`, `l`, `xl`) × label present or absent (18 cases). Use `ctx({ agent: 'design', labels, designAdversary })` and check that `plan.add` equals the stage in the table above. Include `designAdversary: undefined`, which behaves like `large`, for L and M.
  - Assert that the plan never adds or removes `label.adversary`.
- `server/test/db.test.ts`: add `describe('the design adversary migration')`, modelled on "the pipeline shape migration". Locate it with `findIndex((m) => m.includes('design_adversary'))`. An existing repo reads `'large'`, and its other columns are unchanged.
- `server/test/api.test.ts`: add `describe('design adversary')`, modelled on "pipeline shape":
  - It defaults to `large`.
  - `PUT {designAdversary: 'label'}` returns 200 and the new value.
  - `'sometimes'`, `3` and `null`, each sent with `priority: 4`, return 400 with the exact message and save neither field.
  - Setting `label` on an enabled repo calls `ensureLabels` with a list that includes `workshop/adversary`. Use the fake ticket source's mock, as other `ensureLabels` assertions do. If none exist, spy on `fakeTickets.ensureLabels`.
- `server/test/pipeline.test.ts` (optional, only if cheap): one end-to-end check that a published L design on a repo set to `off` lands on `stage:implement`. This verifies that runner passes the setting through.
- `client/test/repo-changes.test.ts`: `designAdversary` is sent only when it changed.
- Run `npm run typecheck` and `npm test` once each.

## Risks and open questions

- Under `large`, the label also triggers the adversary on M tickets. The setting is still described as today's behaviour because no ticket carries the label yet. If the owner wants `large` to ignore the label, delete one line and update the test table.
- The setting is read when Design publishes, so changing it affects tickets already in design. That matches "consults the setting" and is harmless: the effect is one review more or fewer.
- Repos enabled earlier get the label only when they're set to `label` (or re-enabled). An owner who adds the label by hand under `large` creates it on GitHub themselves, which works the same.
