# Design: tasks can bypass usage limits (#223)

## Context

A ticket can already ignore your usage limits: an "Ignore usage limits" button sets `tickets.bypass_limits`. The scheduler then judges its launches (`subscriptions(s, now, true)` in `ticketCandidates`), resumes (`continueBlock`) and moves off a paused subscription (`moveTarget`) without your 5-hour, weekly and burndown limits. The runner's `overThreshold` doesn't pause it either. Limits that Claude reports, the "Checking allowance" freshness gate, API keys' daily caps, and the mode and hours still apply.

Tasks have no such switch. A task run that would go over your limits is queued ("5-hour allowance at 95%…"), or paused mid-run, until the limit resets. The outcome: the task page gets the same button, with the same meaning, for every run on that task.

## Approach

This mirrors the ticket feature. A `bypass_limits` column goes on `tasks`, with a `PUT /tasks/:id/bypass-limits` route and a `bypassLimits` field on the task views. Every place that judges a task run's limits reads the flag:

- `taskGate` takes a `bypass` argument and passes it to `subscriptions(s, now, bypass)`. This covers new runs (`openTaskGate` → `startTaskRun`) and queued runs (`startQueuedRuns`).
- `bypassesLimits(r)` in `loop.ts` also answers for task runs. Paused task runs then resume (`continueBlock`) and move (`moveTarget`) the way a ticket's runs do.
- `overThreshold` in the runner skips the check when the task has the flag. It reads the flag from the database each time, not from the `ctx.task` snapshot, so turning it on or off during a run takes effect at the next turn.

Lifecycle: a ticket's flag clears when the ticket closes. A task's flag clears when you close the task, which keeps the two consistent. It can't be turned on while the task is closed, but it can always be turned off. Turning it on calls `kick()`, which starts a queued run or resumes one paused at your limits.

## Changes

- `server/src/db.ts`: append to `MIGRATIONS`:
  ```sql
  ALTER TABLE tasks ADD COLUMN bypass_limits INTEGER NOT NULL DEFAULT 0; -- you let its agents run past your subscription limits; cleared when it closes
  ```
- `server/src/tasks.ts`:
  - `TaskRow` gains `bypass_limits: number` (0 or 1).
  - `summary()` adds `bypassLimits: Boolean(t.bypass_limits)`.
  - New `setTaskBypassLimits(id: number, on: boolean)`. It returns 404 'Task not found.' for an unknown task. When `on` and the task is closed, it refuses with 409 'Reopen this task first.'. It then runs `UPDATE tasks SET bypass_limits = ?, updated_at = ?` and calls `publish('tasks')` and `publish('runs')`.
  - `setTaskClosed`: when closing, also set `bypass_limits = 0` in the same `UPDATE`.
- `server/src/http/api.ts`: add `PUT /tasks/:id/bypass-limits` next to `/tasks/:id/open-pull-request`:
  ```ts
  const task = taskOf(req.params.id);
  check(typeof req.body?.bypassLimits === 'boolean', "Say whether this task's agents should ignore your usage limits.");
  setTaskBypassLimits(task.id, req.body.bypassLimits);
  if (req.body.bypassLimits) kick(); // starts its queued run, or resumes one paused at your limits
  res.json(taskView(task.id));
  ```
  It goes on `apiRouter`, so write tokens can call it, as they can for tickets. Import the new function.
- `server/src/http/openapi.ts`:
  - Add `bypassLimits: bool` to the `TaskSummary` (line 243) and `TaskView` (line 258) schemas.
  - Add a path `/tasks/{id}/bypass-limits` with `put`, `params: ['id']`, `body: object({ bypassLimits: bool })`, `ok: ref('TaskView')` and `errors: [400, 403, 404, 409]`. Summary: "Lets every agent on this task start, run and resume past your subscription usage limits, or removes that. Send { "bypassLimits": true | false }. Limits Claude reports, the API key's daily limit and host slots still apply. Refused (409) on a closed task; cleared when the task closes."
- `server/src/api-types.ts`: `TaskSummary` gains `/** Agents on the task ignore your 5-hour, weekly and burndown limits. */ bypassLimits: boolean;`. `TaskView` inherits it.
- `server/src/scheduler/loop.ts`:
  - `taskGate(agent, repo, browser, bypass: boolean)`: use `agentGate(agent, subscriptions(s, now, bypass), …)`. Leave the rest as it is.
  - `startQueuedRuns`: pass `Boolean(getTask(r.task_id!)?.bypass_limits)`.
  - `openTaskGate(agent, repo, browser, bypass)`: pass `bypass` to both `taskGate` calls.
  - `startTaskRun`: `openTaskGate(p.agent, repo, p.browser, Boolean(p.task.bypass_limits))`.
  - `newTask`: `openTaskGate(..., false)`. A new task has no flag yet.
  - `bypassesLimits`:
    ```ts
    const bypassesLimits = (r: RunRow) => Boolean(r.ticket_id !== null ? getTicket(r.ticket_id)?.bypass_limits : getTask(r.task_id!)?.bypass_limits);
    ```
    Update its doc comment to "this run's ticket or task". `getTask` is already imported.
- `server/src/scheduler/runner.ts`, in `overThreshold`:
  ```ts
  if (ctx.ticket?.bypass_limits) return null; // you let this ticket past your limits
  if (ctx.task && getTask(ctx.task.id)?.bypass_limits) return null; // or this task, maybe after it started
  ```
  `getTask` is already imported there.
- `client/src/pages/Task.tsx`:
  - Add `setBypass(bypassLimits)` in the same pattern as `setOpenPr`, calling `PUT /tasks/${t.id}/bypass-limits`.
  - In the header button row, before Close/Reopen:
    - When the task is open and the flag is off, show the button "Ignore usage limits", with the title "Agents on this task keep going past your 5-hour and weekly limits. Limits Claude reports still stop them.".
    - When the flag is on, show "Respect usage limits". It shows even on a closed task, which can't normally have the flag, so it can always be turned off.
    - Disable it with `busy`.
  - Add `{t.bypassLimits && <span className="tag">Ignores limits</span>}` to the header's small row next to `Status`, as `Ticket.tsx:74` does.
- `client/src/pages/Tasks.tsx`: optional. If the list shows tags per task, add the same "Ignores limits" tag. Skip it if the list has no tag row.

## Data and interfaces

- **Schema:** the new column `tasks.bypass_limits`, default 0.
- **API:**
  - New `PUT /api/tasks/:id/bypass-limits`, with body `{ bypassLimits: boolean }`. It returns `TaskView`. Errors: 400 when the value isn't a boolean, 404 for an unknown task, 409 for turning it on for a closed task.
  - `TaskSummary` and `TaskView` gain `bypassLimits: boolean`.

## Tests

`server/test/pipeline.test.ts`: add a describe block, 'a task ignoring usage limits', after 'ignoring usage limits'. Reuse that block's setup: mode, host `FakeEnv`, a subscription model on the `task` agent class, and `recordProbe(ids.model, { pct: 95, … })` to put the subscription over your 5-hour limit. Look at the existing `describe('tasks')` block for how it creates tasks and runs.

1. Over your limit, `startTaskRun` queues the run with a reason matching `/^5-hour allowance at 95%/`. After `setTaskBypassLimits(id, true)` and `allocate(...)`, the run is no longer queued: it started on `ids.model`.
2. A flagged task over your limit starts at once from `startTaskRun`, with no queueing.
3. The flag doesn't skip a limit Claude reported (`blockedUntil`), and it doesn't skip a stale reading ("Checking allowance"). Mirror the ticket test "still waits for a limit Claude reported…".
4. A task run paused for `threshold` over your limit stays paused in `resumePaused`. It resumes once the task is flagged and a slot is free.
5. Closing the task clears the flag.

`server/test/api.test.ts`, in `describe('tasks')`, modelled on the ticket bypass test near line 1925:

- 400 for a non-boolean value, and 404 for an unknown task.
- Turning it on returns `bypassLimits: true`, and turning it off returns `false`.
- On a closed task, turning it on is refused with 409, and turning it off works.
- `GET /api/tasks/:id` shows the field.

Run:

```sh
npm run typecheck
npm test
```

## Risks and open questions

- **Clearing on close is a judgement call.** Tasks are reopened more often than tickets, so a user may have to set the flag again after reopening. Clearing it is the safer default: a reopened task doesn't spend past your limits without you choosing to again.
- **Cost of the runner check.** `overThreshold` now reads the task from the database on each check. It's one indexed primary-key read per turn boundary, which is negligible.
- **Pause-for-burndown.** The ticket and task paths behave the same here: work under way already ignores the burndown line. The bypass only changes launches and the 5-hour and weekly pauses.
