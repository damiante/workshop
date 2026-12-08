# 170: Queue task runs until a host or allowance is free

## Context

A task run (`loop.startTaskRun`, `loop.newTask`) starts now or is refused with 409 by `openTaskGate`. While tickets fill every host slot, or a subscription is at its limit, the owner has to retry by hand. REPLY-01 (#172) needs a reply to a task to wait instead of bouncing.

Outcome: when the only reasons a task run can't start are ones that clear by themselves, the run is stored as `queued` and the allocation pass starts it, oldest first and ahead of ticket work, as soon as it can. The owner sees it with its reason on the task page, the Dashboard and the run view, and can cancel it. Every other refusal stays a 409.

## Approach

A new run status, `queued`, on the existing `runs` row. No second queue table. The allocation pass (`allocate()` in `scheduler/loop.ts`) first walks queued runs oldest first and starts each one whose `taskGate` now opens, then fills the remaining slots with tickets as today. A queued run counts as active for the one-run-per-task rule (unique index and `activeTaskRunId`).

**Which reasons queue.** `taskGate` gains `queueable: boolean`, true when `blockedBy` is one of:

- a connection-level block from `agentGate` when a connection was picked (`gate.modelConnectionId !== null`): subscription allowance, your limits, the burndown line, "Checking allowance", or an API key's daily cap. All of these reset;
- GitHub's rate limit (it resets at a known time; the ticket's hint names allowance and API caps, but this is the same kind of cap, and refusing it would make REPLY-01 bounce for no reason);
- no host slot: "Every agent host is busy or offline" or "… outside its schedule", when at least one host exists.

Still refused with 409: no model for the agent, no connection that offers the model (no key, every subscription paused, no token), no agent hosts at all, a closed task, a task with an active (or queued) run, and a failed allowance probe in `openTaskGate` (unchanged: Workshop can't tell whether it will clear).

**What's stored while queued.** `agent`, `prompt`, `browser`, `repo_id`, `task_id`, `size` (from `agentSize('task', …, browser)`), `model` and `billing` from the agent class at queue time (both columns are `NOT NULL`; replaced when it starts), `environment_id`, `model_connection_id`, `slot` and `volume` null, `started_at` = the time it was queued, and the reason in a new `queue_reason` column. When it starts, every placement field is written, `started_at` is reset to the start time (so durations and ordering of a started run mean what they mean today) and `queue_reason` is cleared.

**Starting a queued run.** The allocation pass runs `taskGate` again for each queued run, so the connection and model are chosen at start time like any launch. If a gate now says something non-queueable (say the owner removed the model), the run stays queued and shows that reason; the owner can cancel it. That matches how blocked tickets wait, and avoids silently failing a run the owner asked for.

**Cancel.** `POST /api/runs/:id/stop` already goes through `stopRun`, which works for a queued run once `queued` is in `ACTIVE_STATUSES` (no container to kill; `settled()` kicks so nothing else changes).

**Closing a task with a queued run cancels the run** (the ticket asks us to pick; refusing would make the owner cancel first for no benefit, as nothing has run yet). Closing with a starting/running/publishing/paused run is still refused.

## Changes

### `server/src/db.ts`
Append one migration (never edit shipped ones):
```sql
ALTER TABLE runs ADD COLUMN queue_reason TEXT; -- why a queued task run is waiting
DROP INDEX runs_one_active_per_task;
CREATE UNIQUE INDEX runs_one_active_per_task ON runs(task_id)
  WHERE status IN ('queued', 'starting', 'running', 'publishing', 'paused');
```
`runs_one_active_per_ticket` stays as is (tickets never queue).

### `server/src/api-types.ts`
- `RunStatus` gains `'queued'` (first in the union).
- `RunView` gains `queueReason: string | null` with a doc comment ("Why a queued task run hasn't started yet, e.g. 'Every agent host is busy or offline'. Null otherwise.").
- `Overview` gains `queuedRuns: RunView[]` ("Task runs waiting to start, oldest first. They start ahead of the ticket queue.").

### `server/src/runs.ts`
- `RunRow` gains `queue_reason: string | null`.
- `ACTIVE_STATUSES` gains `'queued'`. `RUNNING_SQL` does **not** (a queued run holds no slot, and `reattachRuns` must not drive it).
- `toView`: `queueReason: r.queue_reason`.

### `server/src/tasks.ts`
- `activeTaskRunId`: add `'queued'` to the status list.
- `setTaskClosed`: when closing, cancel a queued run instead of refusing:
  ```ts
  const active = activeTaskRunId(id);
  const queued = active !== null && getRun(active)?.status === 'queued';
  check(!closed || !active || queued, 'Stop the running agent before closing this task.', 409);
  ...
  if (closed && queued) {
    run("UPDATE runs SET status = 'cancelled', error = ?, queue_reason = NULL, ended_at = ? WHERE id = ? AND status = 'queued'", 'Cancelled: the task was closed before this agent started.', now, active);
    publish('runs');
  }
  ```
  (`getRun` from `runs.ts`; tasks.ts must not import runner.ts.)

### `server/src/scheduler/runner.ts`
- Split `launch()`'s tail (`publish('runs')`, ticket publish, `touchTask`, `void drive(id)`) into a small local helper and add:
  - `queueRun(p: { taskId; repoId; prompt; browser; agent; size; model; billing; reason }): string | null`: inserts the row with status `'queued'` as described above; returns null on the UNIQUE conflict (same pattern as `launch`); publishes `runs` and touches the task. Doesn't drive.
  - `startQueued(runId, p: { environmentId; size; slot; modelConnectionId; model; billing }): boolean`: `UPDATE runs SET status = 'starting', environment_id = ?, size = ?, slot = ?, model_connection_id = ?, model = ?, billing = ?, volume = ?, queue_reason = NULL, started_at = ? WHERE id = ? AND status = 'queued'` (volume `workshop-run-<id>`, as `launch` sets it). Returns false when no row changed (cancelled meanwhile); otherwise appends a `workshop` log line ("Started after waiting in the queue.") and runs the shared tail.
- `drive()` (line ~1095): return early for `queued` too, as for `paused`.
- `requestPause`: `check(r.status !== 'queued', "This agent hasn't started yet. Cancel it instead.", 409)` before the active check.
- `stopRun`: unchanged logic; it already handles a run with no container. Also clear `queue_reason` in its `setRun` (harmless for other statuses).

### `server/src/scheduler/loop.ts`
- `taskGate` returns `queueable` as defined above (computed beside `blockedBy`: connection block → `gate.modelConnectionId !== null`; GitHub → true; host → `hosts.length > 0`; missing model / no connection → false).
- `openTaskGate`: after the probe step, `check(!gate.blockedBy || gate.queueable, …same message…, 409)`. Update its doc comment ("A closed gate refuses it (409) unless it only waits for a slot or a limit to reset; then the run is queued.").
- `startTaskRun`: after the closed-task re-check, if `gate.blockedBy` call `queueRun({ …, size: gate.size, model: gate.model!, billing: gate.billing, reason: gate.blockedBy })`, else `launch` as today. Same `check(id, 'An agent is already working on this task.', 409)`. Still returns the run id. Update the doc comment.
- `newTask`: unchanged flow; the first run may come back queued. Update its comment.
- New `startQueuedRuns()`, called at the top of `allocate()` (so tests calling `allocate` see the order, and it runs before tickets on every pass):
  ```ts
  for (const r of all<RunRow>("SELECT * FROM runs WHERE status = 'queued' ORDER BY started_at, rowid")) {
    const gate = taskGate(r.agent, getRepo(r.repo_id)!, Boolean(r.browser));
    if (!gate.blockedBy) { startQueued(r.id, { environmentId: gate.hostId!, size: gate.size, slot: gate.slot!, modelConnectionId: gate.modelConnectionId!, model: gate.model!, billing: gate.billing }); continue; }
    if (gate.blockedBy === 'Checking allowance' && gate.modelConnectionId) void probeAllowance(gate.modelConnectionId).catch(() => {});
    if (gate.blockedBy !== r.queue_reason) { run('UPDATE runs SET queue_reason = ? WHERE id = ?', gate.blockedBy, r.id); publish('runs'); }
  }
  ```
  A blocked older run doesn't hold back a younger one that fits (same as tickets). `taskGate` reads host loads afresh each call, so a run started in the loop counts against the next. `startTaskRun`'s existing `kick()` in the API means a queued run is reconsidered within a second, and `onRunSettled` kicks when a slot frees.
- `resumePaused` stays before `allocate` in `allocateOnce` (work under way still goes first).

### `server/src/http/api.ts`
- `/overview`: `queuedRuns: runViews("runs.status = 'queued'").reverse()` (runViews is newest first). `running` unchanged.
- `/tasks/:id/runs` and `/tasks` already answer 202 with the run / task; update their doc comments ("starts its agent now, or queues it…").

### `server/src/http/openapi.ts`
- `RunStatus` enum gains `'queued'`; `RunView` gains `queueReason: nullable(str)`; `Overview` gains `queuedRuns: array(ref('RunView'))`. Update the descriptions of `POST /tasks` and `POST /tasks/{id}/runs` (202: started or queued; 409 reasons) and `PUT /tasks/{id}/closed` (cancels a queued run).

### `docs/api.md`
- Tasks section: replace "**Agents start now or not at all.**" with "**Agents start now, or wait in the queue.**": which reasons queue (busy or out-of-schedule hosts, allowance and your limits, API daily cap, GitHub's rate limit) and which still refuse with 409 (no model, no connection for it, no hosts, closed task, an agent already active or queued). The response is 202 with `status: "queued"` and `queueReason`; queued runs start oldest first ahead of tickets; one queued or active run per task; cancel with `POST /api/runs/:id/stop`; closing the task cancels a queued run (still 409 for a working one). `POST /api/tasks` then stores the task with its queued run.
- Mention `queuedRuns` in `/api/overview`, and `queued` / `queueReason` where task `RunView`s are described.
- `POST /api/runs/:id/pause` answers 409 for a queued run.

### `server/AGENTS.md`
Run lifecycle: add `queued` (a task run waiting for a slot or a resetting limit; `queue_reason`; started by `startQueuedRuns` at the top of `allocate`; counts as active for `runs_one_active_per_task`; not in `RUNNING_SQL`). Fix the Tasks bullet's "with no queue of their own".

### Client
- `client/src/format.ts`: `ACTIVE` gains `'queued'`; `RUN_STATUS.queued = { label: 'Queued', tone: 'idle' }`.
- `client/src/pages/RunView.tsx`: `ACTIVE` gains `'queued'`. For a queued run: the Stop button reads **Cancel** with the confirm "Cancel this agent? It hasn't started yet. The task stays open."; hide Pause/Keep paused; the status row shows `Queued {clock(startedAt)}, waiting {duration}` instead of Started/running, hides the host, and adds `<span>Waiting: {run.queueReason}</span>`.
- `client/src/pages/Task.tsx`:
  - `RunBlock`: for a queued run show `waiting {duration}` instead of `running …`, a `Waiting: {queueReason}` line, and a **Cancel** button (`api('/runs/<id>/stop', { body: {} })`, same confirm text) with its error shown inline.
  - `Task`: the close button is disabled only for a working run (`t.latest` active and not queued); its title stays "Stop the running agent first". Closing with a queued run needs no confirm beyond the existing click.
  - `StartAgent`: while the latest run is queued, say "An agent is queued on this task. You can start another when it finishes or you cancel it."
  - After starting, if the response's status is `queued`, nothing else is needed: the live `runs` topic redraws the block.
- `client/src/pages/Dashboard.tsx`: in **Up next**, list `data.queuedRuns` above the tickets: `{AGENT_LABEL[agent]} on Task {id}` (link to `/runs/:id`), the task title, a `Task` tag, and `Waiting: {queueReason}`. The empty state applies only when both lists are empty. The "Nothing running" hint uses the first queued run's reason before the ticket queue's.
- `Tasks.tsx` / `Runs.tsx` need nothing beyond the new label (`taskState` goes through `runStatus`); `Runs.tsx` already shows `–` for a null host.

UI copy is plain and sentence case: "Queued", "Waiting: Every agent host is busy or offline", "Cancel".

## Data and interfaces

- DB: `runs.queue_reason TEXT` (nullable); `runs_one_active_per_task` recreated with `queued`. Additive: no existing row changes.
- `RunStatus` += `'queued'`; `RunView.queueReason: string | null`; `Overview.queuedRuns: RunView[]`.
- `POST /api/tasks/:id/runs`: 202 with the run, `status: "queued"` when it waits. `POST /api/tasks`: 202 with the task, `latest.status: "queued"` when it waits. 409 reasons unchanged for the non-queueable cases.
- `PUT /api/tasks/:id/closed {closed: true}`: cancels a queued run (status `cancelled`, `error` "Cancelled: the task was closed before this agent started.").
- `POST /api/runs/:id/stop` on a queued run: `cancelled`, `error` "Stopped from Workshop.". `POST /api/runs/:id/pause` on a queued run: 409.

## Tests

`server/test/pipeline.test.ts`, `describe('tasks') › describe('starting')` (helpers `create`, `follow`, `runsOf`, `hang`, `setLimitsSlots` exist):

- **Update** "ignores the operation mode, and takes a host slot…": the second `create()` no longer rejects; it stores a task whose run is `queued` with `queue_reason` "Every agent host is busy or offline", no `environment_id`, and no container started.
- **New** "queues a run while every host is busy and starts it first when a slot frees": `hang()`, `saveSettings({ mode: 'always' })` so ticket 1 is a ready candidate; first task takes the slot; second task's run is queued; cancel the first (`stopRun`), call `allocate(getSettings(), Date.now())`; the queued run is `starting` on `ids.env` with a slot, `queue_reason` null, `started_at` reset, and ticket 1 has no run (still "Every agent host is busy or offline" in `buildQueue`).
- **New** "a queued run counts as active, and cancelling it frees the task": `follow(taskId)` while queued rejects "An agent is already working on this task."; `stopRun(id, 'Stopped from Workshop.', true)` → `cancelled`; `follow` then works.
- **Keep** "refuses without a model for the chosen agent" (409 message, no task, no run).
- **Update** "refuses when the subscription is over its limits" → "queues while the subscription is over its limits": run queued with reason "5-hour allowance at 95%"; after `fresh()` and `allocate`, it starts.
- **New** "closing the task cancels its queued run": queued run → `setTaskClosed(taskId, true)` succeeds, run `cancelled` with the close message; a working run still refuses (existing test).
- **New** "refuses when no agent hosts are connected" (temporarily remove/disable the env connection the way other tests do, or assert via `taskGate` behaviour through `create()`): 409 "No agent hosts connected", nothing stored.
- **New**: `requestPause` on a queued run throws "This agent hasn't started yet. Cancel it instead."
- Existing "refuses a run when the task is closed while the allowance is read" must still pass.

`server/test/api.test.ts`, `describe('tasks')`:
- **New** "queues a run when no host is free and answers 202 with it": set up so the task's gate only fails on hosts (e.g. a model chosen for the Task agent with an API key connection, and the existing busy fixture / an environment connection with its slot taken by an inserted `running` run). `POST /api/tasks/:id/runs` → 202, body `status: 'queued'`, `queueReason` set, keys equal `OPENAPI.components.schemas.RunView` properties. `PUT /tasks/:id/closed {closed:true}` then succeeds and the run is `cancelled`.
- Any test asserting `Overview` keys against OpenAPI picks up `queuedRuns` automatically; update fixtures if one lists keys by hand.

`server/test/db.test.ts`: if it lists indexes or columns explicitly, add `queue_reason`.

Run: `npm run typecheck` and `npm test` (once each, after the change). With the browser available, start `npm run dev:server` + `npm run dev:client`, queue a task run with a host whose slots are full, and save screenshots of the task page, the Dashboard's Up next panel and the run view to `/work/media/`.

## Risks and open questions

- **Borrowing:** `taskGate` keeps larger slots for ready larger tickets (`place(…, waiting)`), so a queued standard task won't borrow a large slot a large ticket could use. It still gets every same-size slot first. Accepted: it matches Start now and keeps contested large slots for large work.
- **Non-queueable reasons after queuing** (model removed, every subscription paused) leave the run queued with that reason until the owner cancels or fixes it. Deliberate (see Approach); a run never fails without an attempt.
- **`model` while queued** is the agent class's model at queue time and may differ from the one picked at start (Codex pairing, a changed agent setting). It's overwritten at start; views of a queued run show the class model.
- **Ticket `launchNow`** (Start now on a ticket) doesn't look at queued task runs: an explicit ticket start can take the slot first. Left alone per the ticket's "leave ticket gating alone".
- **Spend/usage projections** count runs by `model_connection_id`/`ended_at`; queued rows have no connection, so they aren't counted as unfinished on any subscription. Check `unfinishedOn` and Usage views still behave.
