# #205: Load a stored ticket batch onto GitHub (resumable, rate limited)

## Context

Part 3 of #168. Part 2 (#204) stores a task run's validated ticket batch in `run_batches` (`tickets` in load order, `errors`, and an empty `load` map) and shows it as `RunView.batch`. This ticket adds the owner's go-ahead: `POST /api/tasks/{id}/runs/{runId}/tickets` loads the batch onto the repository's GitHub Issues. Workshop goes through the stored order, and each ticket is created with `workshop/skip`, linked to what blocks it, and then released. That way the sync never picks up a ticket before its "blocked by" links exist. The load must survive restarts without opening duplicates. It must also stay under GitHub's secondary limit for content creation (about 500 writes an hour, 80 a minute) and publish its progress on `tasks`. #171 builds the UI on top of this.

## Approach

- A new module, `server/src/batches.ts`, holds the loader. It is a background async job in the server process and is not part of the scheduler tick, because a 200-ticket batch takes over an hour. The route starts it, and `startScheduler()` resumes any batch left `loading` when the server starts. An in-memory `Set` of the run ids being loaded stops a second loop on the same batch.
- The loader follows `publish.mjs`'s `publish()` (`docs/skill/feature-planner/scripts/publish.mjs:127`), which is per ticket. It does not follow `openParts`, which creates everything first and links afterwards. Each finished step is written to the `load` JSON immediately. Steps are idempotent: `addBlocker` checks for an existing link, and `setLabels` ignores a 404 on removal. The one step that can't be repeated safely is the create. Before sending it, the loader records `creating: <epoch ms>`. If a restart finds `creating` set without a `number`, the loader looks for the issue with `source.listChanged(repo, since)` before it creates anything. This uses the existing provider method, so no new one is needed.
- Rate limiting uses a module-level sliding window (the timestamps of writes sent in the last hour), shared by every load in the process, because GitHub's limit applies to the account. A pure `nextWriteAt(sent, now)` in `workflow/batch.ts` decides the wait, using the same constants as `publish.mjs`: `PER_HOUR = 450` and `PER_MINUTE = 70`.
- Secondary limits: Octokit's throttle already retries once for waits of 60 s or less (`shortWait` in `providers/github/index.ts`). Longer limits reach the loader as a 403 or 429. The loader then waits for `retry-after` seconds. Without that header it waits until `x-ratelimit-reset` (epoch seconds), and without either it backs off 1, 2, 4, 8 and then 15 minutes. It keeps retrying for as long as GitHub keeps limiting. Other temporary errors (`isTransient`: 5xx or network) back off the same way, but give up after 5 tries. Any other error stops the load as `failed` with a readable message, for example `#12 isn't an issue in me/app.` from `addBlocker`. POSTing again resumes it.
- The `labels` provider capability needs no change. `TicketSource.setLabels(repo, n, add, remove)` already removes labels.

## Changes

### `server/src/workflow/batch.ts` (pure)

```ts
export const PER_HOUR = 450;   // GitHub's secondary limit on content creation is about 500 an hour
export const PER_MINUTE = 70;  // ...and about 80 a minute
/** When the next write may go, given the times of writes in the last hour (oldest first). `now` when there's room. */
export function nextWriteAt(sent: number[], now: number): number
```
Ignore entries older than an hour. If `PER_HOUR` writes remain, the next write may go at `oldest + 1 h`. If `PER_MINUTE` writes fall in the last minute, it may go at the oldest of those plus 1 min. Otherwise it may go at `now`.

```ts
/** How long to wait before retrying a GitHub rate-limit refusal: retry-after, else x-ratelimit-reset, else backoff by attempt. */
export function limitWaitMs(headers: Record<string, unknown>, now: number, attempt: number): number
```
The backoff is `min(60_000 * 2 ** attempt, 15 * 60_000)`. Add 1 s to whichever wait is used.

### `server/src/batches.ts` (new)

```ts
/** Starts loading a run's batch (the route has checked it). Resolves when the load ends; callers don't await it. */
export function startLoad(runId: string): void
/** On boot: continues every batch left loading. */
export function resumeLoads(): void
/** For tests: the shared write window and the loop guard. */
export function resetLoads(): void
async function loadBatch(runId: string): Promise<void>
```

`startLoad`: if `active.has(runId)`, return. Otherwise set `load_status = 'loading'`, `load_error = NULL`, `publish('tasks')`, add the run to `active`, and call `void loadBatch(runId).finally(() => active.delete(runId))`.

`loadBatch(runId)`. Read the batch row, the run and `getRepo(run.repo_id)`, then `source = sourceFor(repo)` and `ref = repoRef(repo)`. Every GitHub write goes through `write(fn)`, described below.

1. Call `ensureLabels(ref, [LABEL_DEFS skip entry])` once, through `write()`. The repository may not have Workshop's labels if it was never enabled. It counts as the "1 to start" in `writesFor`.
2. For each `t` of `tickets`, in the stored order. `s = load[t.id] ?? {}`. `saveLoad(runId, t.id, patch)` merges the patch into the stored `load` JSON and publishes `tasks`.
   - **Create.** `title = t.title.trim().replace(/\s+/g, ' ')`. If `s.creating` is set and `s.number` isn't:
     - `found = (await source.listChanged(ref, new Date(s.creating - 60_000).toISOString()))`, filtered to issues whose title is `title`, whose labels include `workshop/skip`, whose author is `source.selfLogin()`, and whose number isn't already recorded for another ticket in `load`;
     - take the lowest such number. If one is found, `saveLoad({ number, url, creating: undefined })`.

     If `s.number` is still missing:
     - `saveLoad({ creating: Date.now() })`;
     - `made = await write(() => source.createTicket(ref, { title, body: t.body, labels: [...new Set([label.skip, ...(t.labels ?? [])])] }))`;
     - `saveLoad({ number: made.number, url: made.url, creating: undefined })`;
     - `storeCreated(repo, made, …)`, from `scheduler/raise.ts`, so the ticket is in the local index straight away.
   - **Link.** For each `d` of `t.deps` not in `s.linked ?? []`:
     - `blocker = isExistingIssue(d) ? Number(d.slice(1)) : load[d].number`. That number is always set, because the order puts deps first;
     - `await write(() => source.addBlocker(ref, s.number, blocker))`, then `saveLoad({ linked: [...linked, d] })`.
   - **Release.** If `!s.released` and `t.labels` doesn't itself include `workshop/skip`: `await write(() => source.setLabels(ref, s.number, [], [label.skip]))`, then `saveLoad({ released: true })`.
3. Set `load_status = 'loaded'` and `load_wait_until = NULL`, then `publish('tasks')`.
4. On an error that isn't retried: set `load_status = 'failed'`, `load_error = message`, `load_wait_until = NULL`, then `publish('tasks')`. Also log it on the run with `warn(runId, …)` from `media.ts`.

`write(fn)`. All waiting goes through one `wait(runId, until)` helper. It sets `load_wait_until`, publishes `tasks`, waits with `setTimeout`, and then clears `load_wait_until`.
- Throttle: loop on `at = nextWriteAt(sent, Date.now())` and wait while `at > now`. Then `sent.push(Date.now())`, dropping entries older than an hour.
- Call `fn()`. On an error:
  - rate limited (`isRateLimited(err)` from `gates.ts`, or a 403 whose message matches `/rate limit/i`): wait `limitWaitMs(err.response?.headers ?? {}, now, attempt)` and retry. There is no try cap;
  - `isTransient(err)`: the same backoff, up to 5 attempts;
  - otherwise rethrow.
- Reads (`listChanged`, and the reads inside `addBlocker`) don't count as writes. `addBlocker` is still sent through `write()`, because the POST inside it is a write.

Waiting for a limit isn't an error, so a load never fails because of GitHub's limits.

### `server/src/scheduler/loop.ts`

In `startScheduler()`, call `resumeLoads()` from `batches.ts`. It finds the `run_batches` rows `WHERE load_status = 'loading'` and calls `startLoad` on each.

### `server/src/runs.ts`

- `saveBatch`: change it so it never overwrites a batch that has started loading: `INSERT … ON CONFLICT (run_id) DO UPDATE SET tickets = excluded.tickets, errors = excluded.errors, load = '{}' WHERE run_batches.load_status = 'idle'`.
- `VIEW_SQL` and `ViewRow`: also select `b.load_status, b.load_error, b.load_wait_until`. `toView` adds `status`, `error` and `waitingUntil` to `batch`.

### `server/src/db.ts`

Add a new last entry to `MIGRATIONS`:

```sql
-- Loading a ticket batch onto GitHub (#205).
ALTER TABLE run_batches ADD COLUMN load_status TEXT NOT NULL DEFAULT 'idle'; -- idle | loading | loaded | failed
ALTER TABLE run_batches ADD COLUMN load_error TEXT;                          -- why the last load stopped
ALTER TABLE run_batches ADD COLUMN load_wait_until INTEGER;                  -- set while waiting for GitHub's limits
```

### `server/src/http/api.ts`

```ts
/** Loads a task run's ticket batch onto GitHub: least dependent first, each held with workshop/skip until linked. */
apiRouter.post('/tasks/:id/runs/:runId/tickets', (req, res) => { … res.status(202).json(runView(r.id)); });
```
Checks, in this order:
- `taskOf(id)`;
- `r = getRun(runId)` with `r.task_id === task.id`, else 404 `Run not found.`;
- `ACTIVE_STATUSES.includes(r.status)` → 409 `The run is still going. Load its tickets once it finishes.`;
- no batch row → 400 `This run left no ticket batch.`;
- `errors` not null → 400 `This batch has errors, so Workshop can't load it. Ask the agent to fix them in another run.`;
- `load_status === 'loading'` → 409 `The tickets are already loading.`;
- `load_status === 'loaded'` → 409 `These tickets are already on GitHub.`.

Then call `startLoad(r.id)`. `failed` and `idle` both start, and `failed` resumes where the last load stopped. The token check needs no new code: the auth middleware already refuses a read-only token's POST with 403 `This API token is read-only.`

### `server/src/api-types.ts`

```ts
/** How loading one batch ticket went. */
export interface BatchTicketLoad {
  /** The issue it became. */
  number?: number;
  url?: string;
  /** When the create was sent, until its number is stored: a restart looks for the issue instead of opening another. */
  creating?: number;
  /** Deps linked so far: batch ids or #numbers. */
  linked?: string[];
  /** workshop/skip removed, so Workshop works on it. */
  released?: boolean;
}

export type BatchLoadStatus = 'idle' | 'loading' | 'loaded' | 'failed';
```
`RunBatch` gains three fields:
- `status: BatchLoadStatus`;
- `error: string | null`, why the last load stopped;
- `waitingUntil: number | null`, set while the load waits for GitHub's limits.

### `server/src/http/openapi.ts`

- Add the route under `'/tasks/{id}/runs/{runId}/tickets'`, with `params: ['id', 'runId']`, `status: '202'`, `ok: ref('RunView')` and `errors: [400, 403, 404, 409]`. The summary says what is loaded, in what order, the limits, resuming, and each refusal.
- `RunBatch`: add `status` (`enumOf('idle','loading','loaded','failed')`), `error` (`nullable(str)`) and `waitingUntil` (`nullable(int)`). Extend `load`'s `additionalProperties` to cover the new `BatchTicketLoad` fields. Update the `load` description, which currently says "Empty until loading exists".

### `docs/api.md`

In **Tasks**, extend the "Ticket batches" bullet. Remove "empty until loading exists". Describe the new route with a `curl` line in the style of the file's examples, the create, link and release order, the limits (450 an hour, 70 a minute, waiting out GitHub's limits), resuming after a restart or after `failed`, the refusals, and `status`, `error` and `waitingUntil`.

### Fixtures

Every literal `RunBatch` in tests or the client (`grep -rn "batch:" client server/test`) needs the new fields to typecheck.

## Data and interfaces

- Three new columns on `run_batches`, added by an additive migration.
- `RunBatch` gains `status`, `error` and `waitingUntil`. `BatchTicketLoad` gains `url`, `creating`, `linked` and `released`.
- New route `POST /api/tasks/{id}/runs/{runId}/tickets`, which needs a write token or a session. It returns 202 with a `RunView`; refusals are 400, 403, 404 and 409.

## Tests

`server/test/pipeline.test.ts`, in the `tasks` block, with provider mocks added to `fake.tickets`:
- `createTicket` hands out numbers from 100 and records calls;
- `listChanged` defaults to `[]`;
- `ensureLabels` is a `vi.fn`.

Seed a finished task run with `saveBatch` directly (three tickets: `a`, `b` deps `[a, #3]`, `c` deps `[b]`), call `startLoad`, and await it. Either export `loadBatch` for tests or poll until `load_status` isn't `loading`. Call `resetLoads()` in `beforeEach`.
- **Order.** A single ordered call log across the three mocks reads, per ticket: create (labels include `workshop/skip`), `addBlocker(…, 101, 100)` and `addBlocker(…, 101, 3)`, `setLabels(…, n, [], ['workshop/skip'])`. Ticket `b` is created only after `a` is released. The final `load` has `number`, `linked` and `released` for each ticket, and `batch.status` is `loaded`.
- **Crash mid-load.** Make `addBlocker` throw a non-transient error on `c`. The batch ends `failed` with that message and `a` and `b` are loaded. Clear the error and start again: `createTicket` isn't called for `a` or `b`, and `c` finishes. For the second resume case, set `b` to `{ creating: <time> }` with no number, and have `listChanged` return an issue with `b`'s title, `workshop/skip` and the bot author. The resume adopts that number and `createTicket` is called only for `c`. For a restart, set `load_status = 'loading'` in the database, call `resumeLoads()`, and the batch finishes.
- **Secondary limit.** Make `createTicket` reject once with `{ status: 403, message: 'You have exceeded a secondary rate limit', response: { headers: { 'retry-after': '120' } } }`. Use `vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })`, which the file already does. While it waits, `batch.waitingUntil` is set and the load is still `loading`. Advance by 121 s and it completes, with exactly one more `createTicket` call.
- **Invalid batch.** A `saveBatch` with errors: the route refuses it (in `api.test.ts`), and no provider call is made.

`server/test/workflow.test.ts`:
- `nextWriteAt`: under both limits it returns now; at 70 in the last minute it returns the oldest plus 60 s; at 450 in the hour it returns the oldest plus 1 h; old entries are ignored;
- `limitWaitMs`: `retry-after` wins, then `x-ratelimit-reset`, then the backoff and its cap.

`server/test/api.test.ts`, in the tasks block. Mock or stub `startLoad`, or let it fail fast on the test's missing connection, which is harmless:
- unknown task gives 404; a run from another task gives 404;
- a run without a batch gives 400; a batch with errors gives 400;
- an active run gives 409; `load_status` `loading` gives 409 and `loaded` gives 409;
- a read-only token gives 403 with `This API token is read-only.`;
- a valid batch gives 202 with `batch.status === 'loading'`.

`server/test/db.test.ts`: if it checks columns across migrations, cover the new ones.

Run once: `npm run typecheck` and `npm test`.

## Risks and open questions

- The write window is kept in memory, so a restart forgets the writes of the last hour. Workshop's other GitHub writes (labels, comments) don't count towards it either. Both cases fall back on waiting out GitHub's own limit, which is accepted.
- The duplicate check after a crash matches title, the skip label and Workshop as author, created since the recorded time. Two batch tickets with the same title are told apart by numbers already recorded. A ticket someone opens by hand with the same title and `workshop/skip` in that minute could be adopted by mistake, which is very unlikely.
- GitHub can refuse a ticket outright, for example a title over 256 characters or a `#N` that isn't an issue. The load then stops as `failed` with GitHub's message, and the owner needs another run to fix the batch. Validation in `planBatch` doesn't check titles against GitHub's length limit, which is a possible follow-up.
- Loading a batch whose run is from a task on a repository without a ticket connection fails at once with `sourceFor`'s message (`failed`), not with a 4xx. This is acceptable, since the run could only exist with a repository.
