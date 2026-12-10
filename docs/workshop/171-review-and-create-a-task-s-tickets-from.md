# 171 — Review and create a task's tickets from the task page

## Context

BATCH-01 (#205, #218) stores the ticket batch a task run leaves in `.workshop-tickets/` as `run.batch` (`RunBatch` in `server/src/api-types.ts`) and loads it onto GitHub with `POST /api/tasks/:id/runs/:runId/tickets`, publishing progress on the `tasks` topic. Nothing in the UI shows it yet.

Outcome: on the task page, a run that left a batch shows a **Tickets** section in its run block. The owner reads the proposed tickets in load order, sees validation errors instead of a button when the batch is invalid, clicks **Create N tickets**, and watches them get created, linked and released, ending with the issue numbers. Server unchanged.

## Approach

- **Client only.** `RunBatch` has `tickets` (already in load order when valid), `errors`, `load`, `status`, `error`, `waitingUntil`. Waves and the GitHub request count aren't stored, but both are cheap to derive from `tickets`. Recompute them in a pure client module that mirrors `planBatch`'s depth and `writesFor` in `server/src/workflow/batch.ts`. The client can't import that module (client rule: type-only imports from the server), so copy the two small calculations and the two limits (`PER_HOUR` 450, `PER_MINUTE` 70), with a comment pointing at the server source. Adding fields to `RunBatch` was the alternative. It would touch the server, which the ticket says to leave alone, for about 15 lines of logic.
- **Live updates come for free.** `Task` already uses `useApi('/tasks/:id', ['tasks', 'runs', 'activity'])`, and the loader publishes `tasks` after each step, so the panel re-renders as numbers appear. The button's 202 response doesn't need handling beyond clearing the error.
- **Pure logic in `client/src/batch.ts`, rendering in `client/src/components/TicketBatch.tsx`.** This matches `sync.ts`/`SyncButton` and `access.ts`. Test the pure parts in a unit test and the states with `renderToStaticMarkup`, as `client/test/default-change.test.tsx` does.
- **No confirm dialog.** The ticket asks for one click, and the button text plus the line under it say exactly what happens.

## Changes

### `client/src/batch.ts` (new, pure)

```ts
import type { BatchTicket, RunBatch } from '../../server/src/api-types.ts';

// Mirrors server/src/workflow/batch.ts: writesFor, planBatch's depth, PER_HOUR and PER_MINUTE.
export const isExistingIssue = (dep: string) => /^#\d+$/.test(dep);

/** Waves (longest chain of batch deps) and GitHub writes: 1 + per ticket a create, a link per dep and a release. */
export function batchShape(tickets: BatchTicket[]): { waves: number; writes: number };

/** Rough minutes to load `writes` writes at 70 a minute and 450 an hour; at least 1. */
export function loadMinutes(writes: number): number;
// writes <= 450: Math.max(1, Math.ceil(writes / 70))
// otherwise:     60 * Math.floor(writes / 450) + Math.ceil((writes % 450) / 70)

/** "About 3 minutes", "About 1 minute", "About 2 hours" (round minutes >= 90 to hours). */
export function loadTime(minutes: number): string;

/** Counts for the progress bars: tickets with an issue number, with every dep linked (no deps counts once created), released. */
export function loadProgress(b: RunBatch): { total: number; created: number; linked: number; released: number };

/** What the panel shows. */
export type BatchView = 'invalid' | 'ready' | 'loading' | 'failed' | 'loaded';
export function batchView(b: RunBatch): BatchView; // errors.length ? 'invalid' : status === 'idle' ? 'ready' : status
```

`batchShape` computes depth with a memo and a `visiting` guard, so a bad batch can't make it loop: a cycle counts as depth 0. Use it for invalid batches too. It ignores `#N` deps and deps that aren't in the batch. Waves = max depth + 1, and 0 for an empty list.

### `client/src/components/TicketBatch.tsx` (new)

`export function TicketBatch({ taskId, run }: { taskId: number; run: RunView })`. It renders nothing when `run.batch` is null. The layout fits inside the run block's `<li>` as a `stack`:

1. `<strong>Tickets</strong>`, then a muted summary line: `{n} tickets in {waves} waves, about {writes} GitHub requests.` (singular forms for 1). Invalid batch: `{n} tickets proposed.` only.
2. **Invalid:** "Workshop can't create these tickets:" followed by a `<ul>` of `errors` in `var(--error-text)` with `overflowWrap: 'anywhere'`. Then a muted "Ask the agent to fix them: reply below or start another agent." No button.
3. **Ready:** a `primary` button **Create {n} tickets**, with a muted line next to it: "Workshop creates them on GitHub least dependent first. {loadTime(loadMinutes(writes))}." While the POST is in flight, the button is disabled and reads "Creating…". Errors go through `ErrorNote` with the server's message (400 errors, 409 loading or loaded, 404).
4. **Loading:** three `Progress` bars (from `components/ui.tsx`): "Created", "Linked", "Released", each `value` of `total`, with text `{value} of {total}`. If `waitingUntil` is set, a muted "Waiting for GitHub's limits until {clock(waitingUntil)}."
5. **Failed:** the same bars, `batch.error` in `--error-text`, and a button **Carry on creating** with a muted "Workshop picks up where it stopped and doesn't open duplicates." It calls the same route.
6. **Loaded:** "Created on GitHub:" followed by the issue links (`#123`, `target="_blank"`), in load order.
7. **The ticket list** (`<ol className="list batch-tickets">`), in every state, in `batch.tickets` order. Each item:
   - a row: `id` in mono and muted, the title, and on the right the issue link `#N` once `load[id].number` is set. While loading, add a small status word: "Released", "Linked" or "Created". "Not created yet" stays plain muted text, with no tone.
   - when `deps.length`: a small muted line "Waits for {deps.join(', ')}". Labels, when present: small muted "Labels: …".
   - `<details><summary>Description</summary><Markdown text={body} /></details>`, collapsed by default.

The list can hold up to 200 items. Leave it fully listed. The bodies are what make it long, and they're collapsed.

### `client/src/pages/Task.tsx`

`RunBlock` takes a `taskId` prop and renders `<TicketBatch taskId={taskId} run={run} />` after the result block (after findings and the error). `Task` passes `t.id`.

### `client/src/theme.css`

Add a small block for `.batch-tickets`: compact items, `details` styled like `.transcript details` (border, radius, `summary` with a pointer cursor and padding, but in Plex Sans, not mono, and not clipped to one line), and titles that wrap (`overflow-wrap: anywhere`) so nothing scrolls sideways at 390px. Use existing tokens only; add no colours.

### `client/AGENTS.md`

Add `src/batch.ts` to the pure-modules row ("ticket batch waves, request count, load time and progress"). Add `TicketBatch` to the components list.

## Data and interfaces

None. It uses the existing `RunView.batch: RunBatch | null` and `POST /api/tasks/:id/runs/:runId/tickets` (202 with the run; 400/404/409 `{ error }`). No changes to `docs/api.md` or OpenAPI.

## Tests

- `client/test/batch.test.ts`: `batchShape` covers a chain (a←b←c gives 3 waves), a diamond, `#N` deps that are ignored, a cycle that doesn't hang, an empty list, and writes = 1 + Σ(2 + deps). `loadMinutes`: 1 → 1, 70 → 1, 71 → 2, 450 → 7, 451 → 61. Also cover `loadTime` wording, `loadProgress` counts for a mid-load `load` map (a ticket with no deps counts as linked once created), and `batchView` for each status and for errors.
- `client/test/ticket-batch.test.tsx` (`renderToStaticMarkup`, like `default-change.test.tsx`):
  - a valid idle batch shows the titles in order, "Waits for", `<details>`, "Create 3 tickets" and the "least dependent first" line;
  - an invalid batch shows the errors and no `Create` button;
  - a mid-load batch shows `role="meter"` bars with "1 of 3", a `#101` link, and no `Create` button;
  - a failed batch shows the error and "Carry on creating";
  - a loaded batch shows every issue link;
  - `batch: null` renders an empty string.
- Run `npm run typecheck` and `npm test`.
- **Screenshots** (browser): run the server (`npm run build && npm start`, or both dev servers) with a scratch database. Insert one task with runs whose `run_batches` rows are a valid idle batch, an invalid one, a mid-load one (`load_status = 'loading'`, part of `load` filled, `load_wait_until` set) and a loaded one, with the run rows finished. Capture the task page at 390px and 1280px in both themes (set `data-theme` on `<html>`). Save to `/work/media/`. Don't click Create against a real repository.

## Risks and open questions

- **Copied logic can drift** from `server/src/workflow/batch.ts`. The comment names the source, and only the numbers shown depend on it. Loading always uses the server's own plan.
- **The time estimate is rough.** It ignores request latency and GitHub's own 403/429 waits. "About" covers that, and `waitingUntil` explains any longer wait while it happens.
- **A batch on an older run stays creatable.** A later run's batch is shown in its own block. Each is loaded independently, as the server allows.
