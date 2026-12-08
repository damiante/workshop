# #204: Read a task run's ticket batch and store it

## Context

Part 2 of #168. A task agent can plan a set of tickets as a batch, which part 3 will load into GitHub. Part 1 (#203) added the pure validator `planBatch` in `server/src/workflow/batch.ts`. This ticket gives agents a place to write a batch (`.workshop-tickets/` at the root of the checkout, one JSON file per ticket). When a task run ends, Workshop reads the folder from the run's volume, validates it, stores it on the run with any errors and an empty per-ticket load state, and shows it on `RunView`. The folder is never pushed.

## Approach

- Do the same as `copyBackMedia` (`server/src/scheduler/runner.ts:410`): after `parseResult` succeeds in `runAgent`, a new `copyBackBatch(ctx)` reads `/work/repo/.workshop-tickets` with `ctx.env.readArchive`, untars it, and passes the entries to a new pure function `readBatch` in `workflow/batch.ts`. That function applies the limits, parses each file and runs `planBatch`. The result is stored in a new `run_batches` table. It only runs for task runs (`r.task_id !== null`). Ticket runs ignore the folder.
- The batch never fails a run. A batch that is invalid or over a limit is stored with readable errors, so the agent's report and the errors appear together. If the archive can't be read (host error), the run gets a warning with `warn()` from `media.ts` and nothing is stored, the same as with media.
- Write with `INSERT OR REPLACE` keyed by `run_id`, so storing again after a restart is harmless.
- The publish step leaves the folder out by removing it from the index before the leftover-work commit. This also covers a folder the agent committed: the tip won't contain it, although an earlier commit still will. The protocol text tells agents not to commit it.

## Changes

### `server/src/workflow/batch.ts`

Add these constants and the pure `readBatch`:

```ts
export const BATCH_DIR = '.workshop-tickets';
export const MAX_BATCH_FILES = 200;
export const MAX_BATCH_FILE_BYTES = 64 * 1024;   // GitHub caps an issue body at 65,536 characters
export const MAX_BATCH_BYTES = 4 * 1048576;      // readArchive's maxBytes (tar overhead included)

/** A batch read from a run's checkout: tickets in load order when valid, else in file-name order, and readable errors. */
export function readBatch(entries: TarEntry[]): { tickets: BatchTicket[]; errors: string[] } | null
```

(`import type { TarEntry } from '../providers/docker/tar.ts'` is type-only, so the module stays pure.)

- Entry names arrive as `.workshop-tickets/…` (strip a leading `./`). Skip the folder's own `dir` entry. Return `null` when no other entries remain (empty folder: nothing stored).
- Any other entry (subfolder, link, a name not ending in `.json`, a nested path) adds the error `"<name>: only .json files directly in .workshop-tickets/ are read"` and is skipped.
- More than `MAX_BATCH_FILES` `.json` files: the error `"The batch has N files; Workshop reads at most 200"`. Read only the first 200, sorted by name, so the stored tickets stay bounded.
- Sort by file name and read each file:
  - over `MAX_BATCH_FILE_BYTES`: the error `"<file>: larger than 64 KB"`, skip it;
  - JSON that doesn't parse or isn't an object: `"<file>: isn't valid JSON"` / `"<file>: must be a JSON object"`, skip it;
  - normalise to `BatchTicket`: `id` is a string `id`, else the file name without `.json`. `title` and `body` are kept if they're strings, else `''` (`planBatch` then reports them). `deps` must be an array of strings, default `[]`; otherwise the error `"<file>: deps must be a list of ticket ids or #numbers"` and `[]`. `labels` is optional and must be an array of strings when present (same kind of error).
- Run `planBatch` on the parsed tickets, including when reading found errors, so the owner sees everything at once. `errors = [...readErrors, ...plan.errors]`. `tickets` = `plan.order` when everything is valid, otherwise the parsed tickets in file order.

### `server/src/scheduler/runner.ts`

Add `copyBackBatch(ctx)` next to `copyBackMedia`, and call it right after `await copyBackMedia(ctx, parsed)`:

```ts
/** Reads a task run's ticket batch (/work/repo/.workshop-tickets) and stores it with its errors. Read problems are run warnings. */
async function copyBackBatch(ctx: Ctx) {
  const r = ctx.run;
  if (!r.volume || r.task_id === null) return;
  try {
    const archive = await ctx.env.readArchive({ image: ctx.image, volume: r.volume, path: `/work/repo/${BATCH_DIR}`, labels: ctx.labels, maxBytes: MAX_BATCH_BYTES });
    const batch = archive && readBatch(untar(archive));
    if (batch) saveBatch(r.id, batch);
  } catch (err) {
    if (/larger than/.test((err as Error).message)) saveBatch(r.id, { tickets: [], errors: [`The batch folder is larger than ${MAX_BATCH_BYTES / 1048576} MB`] });
    else warn(r.id, `Workshop couldn't read ${BATCH_DIR}: ${(err as Error).message}`);
  }
}
```

The `setRun(... 'publishing' ...)` that follows already publishes `runs`. `publish('tasks')` happens later when the run settles, so `saveBatch` doesn't need to publish anything.

### `server/src/providers/docker/index.ts`

`readArchive`'s error currently says `Media folder is larger than …`. Change it to `` `${p.path} is larger than ${…} MB` `` so the error fits both callers. The existing tests match `larger than` and still pass.

### `server/src/runs.ts`

- `saveBatch(runId, { tickets, errors })`: `INSERT OR REPLACE INTO run_batches (run_id, tickets, errors, load, created_at) VALUES (?, ?, ?, '{}', ?)`, with `errors` set to `NULL` when the list is empty.
- `VIEW_SQL`: `LEFT JOIN run_batches b ON b.run_id = runs.id`, selecting `b.tickets AS batch_tickets, b.errors AS batch_errors, b.load AS batch_load`. Add those three fields to `ViewRow` as `string | null`.
- In `toView`, set `batch` to `null` when `batch_tickets` is null, otherwise `{ tickets: JSON.parse(…), errors: JSON.parse(batch_errors ?? '[]'), load: JSON.parse(batch_load) }`.

### `server/src/db.ts`

Add a new last entry to `MIGRATIONS`:

```sql
-- A task run's ticket batch (#204): what the agent left in .workshop-tickets/, validated.
CREATE TABLE run_batches (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  tickets TEXT NOT NULL,     -- JSON BatchTicket[]: load order when valid, file order otherwise
  errors TEXT,               -- JSON string[]; null when the batch is valid
  load TEXT NOT NULL DEFAULT '{}', -- JSON { [ticket id]: BatchTicketLoad }, filled when it's loaded (#168 part 3)
  created_at INTEGER NOT NULL
);
```

This only adds a table, so existing data is untouched. Task runs are kept past retention, so their batches stay with them. Deleting a task cascades through `runs` to the batch.

### `server/src/workflow/prompts.ts`

`taskProtocolText`: add a bullet after the "no GitHub access" one, for every task agent:

> - If the task asks you to plan tickets, write them to `/work/repo/.workshop-tickets/`, one JSON file per ticket: `{"id": "short-id", "title": "…", "body": "Markdown", "deps": ["other-id", "#123"], "labels": ["…"]}`. `id` defaults to the file name without `.json`. `deps` lists the batch tickets or existing issues (`#123`) that must be done first. `labels` is optional. Don't commit the folder: Workshop reads it when you finish, validates it, shows it to the owner on the task's page, and never pushes it. At most 200 files of 64 KB each.

### `agent/entrypoint.sh` (publish)

Between `g "${w[@]}" add -A` and the `diff --cached --quiet` check, add:

```sh
    # A task's ticket batch is read by Workshop from the volume, never pushed.
    g "${w[@]}" rm -r -q --cached --ignore-unmatch -- .workshop-tickets
```

If the agent left only the batch, nothing is committed, and `SKIP_EMPTY` still skips the push.

### `server/src/api-types.ts`

Add these types next to `BatchTicket`:

```ts
/** How loading one batch ticket went. Empty until loading exists (#168 part 3). */
export interface BatchTicketLoad {
  /** The issue it became. */
  number?: number;
}

/** The ticket batch a task run left in .workshop-tickets/. */
export interface RunBatch {
  /** In load order when the batch is valid, otherwise in file-name order. */
  tickets: BatchTicket[];
  /** Why the batch can't be loaded; empty when it's valid. */
  errors: string[];
  /** Load state by ticket id. */
  load: Record<string, BatchTicketLoad>;
}
```

`RunView` gets `/** The ticket batch a task run left; null for ticket runs and runs without one. */ batch: RunBatch | null;`. `TaskView` already carries it through `runs: RunView[]`, so `TaskView` itself doesn't change.

### `server/src/http/openapi.ts`

Add `BatchTicket` (`id`, `title`, `body`, `deps`: array of str, `labels`: optional array of str) and `RunBatch` (`tickets`, `errors`, `load`: an object with `additionalProperties` of `{ number?: int }`, following the file's helpers) schemas. Add `batch: { ...nullable(ref('RunBatch')), description: … }` to `RunView`.

### `docs/api.md`

In **Tasks**, add a "**Ticket batches**" bullet: where agents write the batch, the file format, the limits, that it's never pushed, and that the run's `batch` holds `tickets`, `errors` (empty means valid) and `load` (empty until loading exists). Also extend the last paragraph's list of task-only `RunView` fields with `batch`.

### Fixtures

`client/test/graph.test.ts` and anything else that builds a full `RunView` literal (find them with `grep -rn "mediaCount" client server/test`) need `batch: null` to typecheck.

## Data and interfaces

- New table `run_batches` (above). Additive migration.
- `RunView.batch: RunBatch | null` (new types `RunBatch` and `BatchTicketLoad`), in `api-types.ts` and `openapi.ts`, and described in `docs/api.md`.
- New agent contract: `/work/repo/.workshop-tickets/*.json`, described in `taskProtocolText`.

## Tests

- `server/test/pipeline.test.ts`. The `FakeEnv.readArchive` ignores the path, so give it a `batch: Buffer | null` field and return `p.path.endsWith('.workshop-tickets') ? this.batch : this.archive`. Then, in the `tasks` describe block, using its `create`/`settle`/`tar` helpers:
  - a valid batch (two files, one depending on the other, given in reverse name order) is stored: `runView(id).batch` has `tickets` in load order, `errors: []` and `load: {}`. The `readArchive` call used `/work/repo/.workshop-tickets`;
  - an invalid batch (unknown dep, bad JSON in one file, a non-.json file) is stored with all those errors, and the run still `succeeded`;
  - limits: 201 files gives the count error and 200 stored tickets; a file over 64 KB is skipped with its error; `readArchive` throwing `… is larger than …` stores the size error. Another thrown error only logs a warning and stores no batch;
  - no folder (`batch = null`) gives `batch: null`. A ticket run whose archive contains a batch stores nothing (`SELECT COUNT(*) FROM run_batches`);
  - `getTask` / `taskView(taskId).runs[0].batch` exposes it.
- `server/test/db.test.ts`: if it checks that columns survive migrations, check that the migration runs on a database with existing runs and that their rows are unchanged.
- `server/test/workflow.test.ts`: the `taskProtocolText` test also expects `.workshop-tickets` in both variants (`publishes` true and false). Add a few `readBatch` unit cases (id from the file name, `./` prefix, `deps` default, empty folder returns `null`) if they're easier there than in the pipeline.
- `server/test/api.test.ts`: only the fixture update, if any.
- Run once: `npm run typecheck` and `npm test`. The entrypoint change can't be tested without Docker. Optionally check it by hand with the "Trying the agent image locally" steps in `server/AGENTS.md`: put a file in `.workshop-tickets/` and confirm the push doesn't contain it.

## Risks and open questions

- A repository that has a real `.workshop-tickets/` on its default branch would get that folder deleted by the next task push. This is unlikely, and the name is Workshop-specific. Accepted.
- If an agent commits the folder, its history keeps the files even though the tip doesn't. The protocol text says not to commit it.
- The limits (200 files, 64 KB each, 4 MB total) are judgement calls. 200 tickets already needs about 600 or more GitHub writes, which part 3 will meter.
- Using the file name as the default `id` is a convenience I chose. The content's `id` wins when both are given.
