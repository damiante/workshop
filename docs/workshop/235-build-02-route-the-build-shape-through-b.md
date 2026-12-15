# #235 [BUILD-02] Route the build shape through Build and the Code reviewer

## Context

BUILD-01 added the Build agent. SHAPE-01 copies the repository's `pipeline_shape` to `tickets.pipeline_shape` when the Classifier accepts a ticket. Routing ignores the shape for now: `planTransition` fails a `build` result with "Tickets are not routed to the Build agent yet."

After this change, a ticket whose shape is `build` goes Classifier → `stage:build` → `stage:code-review` → pull request, or a push to the default branch. Qualifying findings send it back to `stage:build`, still bounded by `MAX_REWORKS`. A `staged` ticket, including one with a null shape, keeps the existing route. That holds even if the repository setting flips while the ticket is in flight.

## Approach

Add a `build` stage and pass the ticket's shape into the pure transition logic. Routing then stays in `transitions.ts`/`labels.ts` and can be unit-tested.

- **Shape in `PlanContext`.** Add `shape: PipelineShape`. `publishRun` sets it as follows:
  - normal-mode Classifier run: `ctx.repo.pipeline_shape`, because this is when the shape is fixed;
  - every other run, delta Classifier included: `shapeOf(t)`.

  A null shape stays `staged`. This deliberately changes SHAPE-01's delta behaviour, which filled a null shape with the repository's current shape. Old tickets in flight were classified staged, and filling them with `build` would move them onto Build. The Classifier plan carries the shape (`Plan.shape`), and the runner's existing `shape` step writes `plan.shape` instead of re-reading the repository. A retried publish therefore writes the shape the plan routed on.
- **Routing.** It depends only on the stored shape, never on which stage the ticket is in. A ticket in `design`, `design-review` or `implement` therefore finishes on staged by construction. A staged ticket is never routed to `build`. A build ticket only reaches design or implement if someone moves it there by hand, and then those agents run as usual.
- **Doc path.** No change: Build already gets `docPathOf(t)`, the same path as Design. The Code reviewer reads it "if that file exists".

## Changes

### Server

- `server/src/api-types.ts`: add `'build'` to `Stage`, after `'implement'`.
- `server/src/http/openapi.ts`: add `'build'` to the `Stage` enum in the same position.
- `server/src/workflow/labels.ts`:
  - `STAGES`: insert `'build'` after `'implement'`. `LABEL_DEFS` then gets `workshop/stage:build` automatically.
  - `STAGE_TEXT.build = 'build next'`.
  - `nextStep`: add `case 'build'` to the agent-stage group, so it runs `{ agent: 'build' }`.
  - `STAGE_OF_AGENT`: add `build: 'build'`. A reconcile of a rescued Build push then replays the Build transition.
  - `stageAfterClassify(size, shape: PipelineShape = 'staged')`: return `'build'` for `build`, and keep the existing rule otherwise. The return type becomes `'implement' | 'design' | 'build'`.
  - `usesBrowser`: `build` uses the browser when `state.needs` includes `browser` or `ui` is set, because it does both design and implementation.
  - `agentSize`: treat `build` like `implement` on XL.
- `server/src/workflow/transitions.ts`:
  - `NEXT_TEXT`: add `build: 'build'`.
  - `PlanContext.shape: PipelineShape` (required; tests pass it).
  - `Plan.shape?: PipelineShape`: "Store the ticket's pipeline shape (an accepting Classifier)".
  - `stageForRework(size, findings, on, shape: PipelineShape = 'staged')`: if anything qualifies and `shape === 'build'`, return `'build'`, whatever the `cause`. Otherwise keep the current logic. The return type gains `'build'`.
  - `planTransition`: replace the `case 'build'` placeholder with:
    ```ts
    case 'build':
      return { ...moveTo(ctx.labels, 'code-review'), publish: true, handOff: true, comment: 'Build finished and pushed. Next: code review.' };
    ```
    This mirrors Implementation. It has no doc link because Build may not have written one.
  - `needs_info` and `blocked` from Build need no change: they are already handled generically and publish partial work.
  - `planReview`: pass `ctx.shape` to `stageForRework`.
  - `planClassifier`: on accept, use `stageAfterClassify(size, ctx.shape)` and add `shape: ctx.shape` to the returned plan.
- `server/src/workflow/schemas.ts`: add `'build'` to `BLOCKING_AGENTS`. Build replaces Implementation, so it may return `blocked` and `raise_blockers` the same way. This also turns on the blockers protocol text and the open-ticket index for Build in the runner.
- `server/src/workflow/prompts.ts`:
  - Add `'build'` to `REWORK_AGENTS`, so a reworked Build run sees "Code review findings to fix".
  - In `taskLine`'s `case 'build'`, add the same rework sentence as `implement`, after the `reviewed` line.

  These are per-ticket instructions, not the role prompt (`DEFAULT_PROMPTS`), which stays untouched as the ticket requires.
- `server/src/scheduler/gates.ts` `stepPriority`: `build` → 3, the same as `design`. It is a ticket's first work stage.
- `server/src/scheduler/runner.ts`:
  - `publishRun`: pass `shape: r.agent === 'classifier' && r.mode === 'normal' ? ctx.repo.pipeline_shape : shapeOf(t)` into `planTransition`. Import `shapeOf` from `../tickets.ts`.
  - Replace the `shape` step's condition and SQL with `if (plan.shape) await step('shape', async () => run('UPDATE tickets SET pipeline_shape = ? WHERE id = ?', plan.shape, t.id));`, and update its comment.
  - `openOrUpdatePr`: show the `**Design:**` link only when `shapeOf(t) === 'staged'` (and M/L/XL as now). Build may not write a doc, and a dead link is worse than none. Build's summary already says whether it wrote one.
  - The handoff error "The implementation agent finished without committing any changes." becomes ``The ${AGENT_INFO[r.agent].label} agent finished without committing any changes.`` Update any test that matches the old text.
- `server/src/projection.ts`:
  - Add `const BUILD_PIPELINE: AgentName[] = ['classifier', 'build', 'code-review', 'merge']`.
  - `remainingAgents(stage, shape: PipelineShape = 'staged')` picks the pipeline by shape. A `build` stage slices `BUILD_PIPELINE`. A staged stage on a build ticket, or the reverse after a manual move, uses `PIPELINE` and slices from the stage, as now.
  - `ticketEstimate` gains a `shape` argument that it passes through.
- `server/src/spend.ts`:
  - `STAGE_ORDER`: insert `'build'` after `'implement'`.
  - `backlog`: return `{ state, shape: state.size ? shapeOf(t) : repo.pipeline_shape }` and pass it to `ticketEstimate`.
  - Count tickets with a `build` run as finished history too: `h.agent === 'implement' || h.agent === 'build'`.
- `server/src/http/connections.ts`: when `pipelineShape === 'build'` and the repository is enabled, call `ensureLabels(repoRef(repo), LABEL_DEFS)`. This is the same additive pattern as `designAdversary === 'label'`, so `workshop/stage:build` exists with its colour and description before the first build ticket.

### Client

- `client/src/format.ts` `STAGE_TEXT.build = 'Build'`.
- `client/src/projections.ts` `STAGE_COUNT.build = 'to build'`.
- `client/src/pages/Tickets.tsx`: add a `{ title: 'Build', match: (t) => t.stage === 'build' }` column after Implementation.
- `client/src/pages/Connections.tsx` Pipeline shape tooltip: drop "For now every ticket is still built in stages." Keep "A ticket keeps the shape it had when it was classified."
- Check any other `Record<Stage, …>` in the client; `npm run typecheck` will flag it.

### Docs

- `docs/design/workflow.md`:
  - Label table: add `workshop/stage:build` ("Build agent next").
  - "What happens next": add `build` to the agent stages.
  - Transitions table:
    - Classifier accept rows: say they apply to staged, and add "accept, build shape → size, `stage:build`".
    - Add "Build | done | `stage:code-review` | Push; store the summary (`tickets.handoff`); comment".
    - Add Build to the blocked row.
    - Code reviewer rework row: `stage:build` for build tickets.
  - Replace "Routing doesn't use the shape yet." and the "Tickets aren't routed to it yet" paragraph with the routing rules above: shape fixed at a normal classification; null means staged; a delta keeps it; rework and change requests go to Build; a manual move to another stage runs that stage's agent. Also mention `REWORK_AGENTS` includes Build.
  - The paragraph that starts "Every ticket gets a code review after Implementation": change it to "after Implementation or Build".
- `docs/design/workflow.md` line 3 / `architecture.md`: add a sentence noting that `ticket-state-transition.drawio.svg` shows the staged shape, and that the build shape replaces Design, Design adversary and Implementation with one Build stage. Edit the drawio only if it can be done cleanly; otherwise leave it and say so in the PR.
- `docs/api.md`: add `build` wherever the `Stage` values are listed (grep `design-review`).

## Data and interfaces

- New label `workshop/stage:build`. New `Stage` value `build` in the API types and OpenAPI. `PATCH` ticket state accepts it through `STAGES`.
- No migration. A null `tickets.pipeline_shape` keeps meaning staged, and a delta classification now fills it with `staged` rather than the repository's shape.

## Tests

`server/test/workflow.test.ts`. Existing `PlanContext` fixtures need `shape: 'staged'` added.

- `stageAfterClassify`: `build` → `build` for every size; staged unchanged.
- `nextStep` for `stage:build` → the Build agent. `describeStep` → "Build".
- `planTransition`, Classifier accept with `shape: 'build'`: `stage:build`, `shape: 'build'` in the plan, comment "Next: build". The same with `staged` → design or implement as now. Delta accept on build → `stage:build`.
- Build `done` → `stage:code-review`, `publish`, `handOff`.
- Build `needs_info` → `needs-info` and publish. `blocked` → `addBlockers`/`raiseBlockers` with `raisedBy: 'build'` and publish. `failed` → failure.
- `schemaFor('build', { blockers: true })` allows `blocked`. `parseResult` for `build` accepts `noticed`.
- `stageForRework` with `build`: severe, any cause → `build`; nothing qualifying → null.
- `planReview` on a build ticket: findings → `stage:build` with rework count; after `MAX_REWORKS` → `pr-review` flagged. A staged M ticket with `cause: design` still goes to `design`.
- Reconcile of a rescued `build` result → `stage:code-review`.
- `imageFor`/`agentSize` for `build`.
- `server/test/projection.test.ts`: `remainingAgents` for build.

`server/test/pipeline.test.ts`, in the `pipeline shape` describe:

- **Build end to end.** The repository is `build` and the ticket has no labels. Classifier accepts M → `stage:build`. Run `go('build')` → push and `stage:code-review`. Code review with a severe finding → `stage:build`, and the next Build prompt contains the findings. Build again, then a clean code review → PR opened with Build's summary and no Design link.
- **Staged in flight.** A staged ticket (`pipeline_shape = 'staged'`) sits at `stage:implement`, then the repository flips to `build`. Implement → code review; a severe `cause: design` finding on M → `stage:design`, not build. A delta Classifier on it → `stage:design`/`implement`.
- **Null shape.** A null-shape ticket in `reclassify` with the repository on `build` → the delta routes staged and stores `staged`. Update the existing "fills a missing shape" test if its wording assumes the repository's shape.

Run `npm run typecheck` and `npm test` once the change is complete.

## Risks and open questions

- The ticket's concurrency note says not to edit agent prompts. The design touches `prompts.ts` only in `REWORK_AGENTS` and the per-ticket `taskLine` rework sentence, not `DEFAULT_PROMPTS`. Without that change a reworked Build run wouldn't see the findings. Say so in the PR.
- `BLOCKING_AGENTS` lives in `schemas.ts`, outside the owned files. It needs a one-line addition for Build to be able to return `blocked`.
- Changing SHAPE-01's delta fill (repository shape → `staged`) is a deliberate behaviour change. Call it out in the PR.
- Cost estimates for build tickets average `build` spend over all finished tickets of a size, staged ones included (as `costTable` does for every agent). Early projections for build tickets will run low. The comparison stats are COMPARE-01's concern and stay as they are.
