# 233 — Carry on from progress after a limit hit

## Context

When a ticket run hits its turn limit or time limit, `runAgent` throws `LimitReached`. `drive` then calls `fail(runId, message, true)`. For an L or XL ticket whose split rule allows it, `sendBackToSplit` labels the ticket `workshop/too-big` and the Classifier must break it down. For other tickets it counts as a failed attempt, and the next attempt starts again from the remote branch. Either way the run's work on its volume is lost.

Since BUDGET-01 (#238), agents can see their budget, so a limit hit no longer shows that the ticket is too big. Outcome:

- A ticket run that hits its turn or time limit continues **in the same Claude session, on the same volume**, with a fresh turn limit and time limit. It does this up to `MAX_CONTINUATIONS = 2` times per run.
- Only when the cap is reached does the old path run: `too-big` for large splittable tickets (the comment says the limit was hit repeatedly), otherwise a counted failure.
- The Classifier runs and task runs are unchanged.
- The Classifier's step 7 gives the real reason for splitting: a reviewer must be able to read the pull request.
- The run records `continuations`, and the run view shows it.

## Approach

**Continue in the same session, inside the same `drive` call.** When a limit is hit, the session and the workspace (including uncommitted changes) are still on the run's volume. Paused runs already resume this way (`RESUME=1`, `--resume $SESSION_ID`, `resumes + 1`). The continuation reuses that mechanism without giving up the slot: `drive` loops over `runAgent` and starts a new `run` container straight away. `runAgent` already records new `max_turns`/`timeout_min` for a container-less `run` step, and the kill timer counts from `step_started_at`, so each segment gets fresh limits. Limits stay hard backstops per segment, and the cap bounds the total to 3× the agent's budget per attempt (and `MAX_ATTEMPTS` attempts per stage, as today).

Deviation from the ticket's hints, to note in the PR:
- **No new run and no branch publish on a limit hit.** The session always exists at the moment `LimitReached` is thrown, because it is raised in the same `drive` that ran the container, and a re-attach after a restart uses the same volume. So the hint's "otherwise a new run with notes and `git log`" case never arises. A push path for a run without a result would be new machinery that this approach doesn't need. The session itself carries the agent's notes. The continuation message gives the limit that was hit and the new budget, and tells the agent to check `git status`/`git log` to find its place after compaction.
- **The per-run API dollar cap (`error_max_budget_usd`) is not a continuation trigger.** It is a plain `Error` today, not `LimitReached`, and continuing would spend past the cap the owner set. It stays a hard stop.

Alternative considered: pause the run with a new `pause_reason` and let the tick resume it. Rejected. It would touch `PauseReason`, the client's pause copy and the resume gates in `loop.ts`, only to hand back a slot the run needs again at once.

## Changes

### `server/src/db.ts`
Append a `MIGRATIONS` entry:
```sql
ALTER TABLE runs ADD COLUMN continuations INTEGER NOT NULL DEFAULT 0; -- sessions continued after reaching the turn or time limit
```

### `server/src/runs.ts`
- `RunRow`: `continuations: number` (doc comment: times the agent's session was continued after it reached its turn or time limit).
- `toView`: `continuations: r.continuations`.

### `server/src/api-types.ts` / `server/src/http/openapi.ts`
- `RunView.continuations: number` with a doc comment. Add `continuations: int` to the RunView schema next to `maxTurns`.

### `server/src/workflow/prompts.ts`
- `DEFAULT_PROMPTS.classifier` step 7: start with the reason, and keep the rest as it is:
  `7. Break large work down so every pull request stays reviewable: a reviewer has to be able to read and understand the whole change. If you would size the ticket l or xl, return "split" instead, …` (the rest unchanged). Don't add anything about agents being unable to finish.
- `splitLine` (required case): `An agent ran out of turns or time on this ticket repeatedly, even continuing from its progress, so it must be broken down: …` (the rest unchanged; it keeps the phrase "ran out of turns or time" that a test checks).
- New exported `continueText(p: { limit: string; n: number; max: number; budget: Budget }): string`, the message that starts a continued session:
  ```
  Workshop stopped this session: ${limit} Your work so far is still here, uncommitted changes included. Continue from where you stopped (continuation ${n} of ${max}): check `git status` and `git log` to see where you are, and commit as you go.

  ${budgetText(budget)}

  When it's finished, return the structured result.
  ```
  It calls `budgetText` and doesn't change it (BUDGET-01 owns that text).

### `server/src/scheduler/runner.ts`
- `export const MAX_CONTINUATIONS = 2;` with a short comment (sessions continued per run after a limit hit; then the old path runs).
- `Ctx`: optional `continued?: string`, the limit message that ended the previous segment. It is set only for the segment that `drive` starts right after it.
- New `continueAfterLimit(ctx: Ctx, message: string): boolean`:
  - Read `getRun(ctx.run.id)`. Return false when `!ctx.ticket` (task run), `r.agent === 'classifier'`, `r.status !== 'running'` (stopped meanwhile), or `r.continuations >= MAX_CONTINUATIONS`.
  - Otherwise: `setRun(id, { step: 'run', container_id: null, continuations: r.continuations + 1, resumes: r.resumes + 1 })`. Then `appendLog` a workshop line, for example `${message} Workshop continues the session from where it stopped (continuation 1 of 2).` Set `ctx.run = getRun(id)!` and `ctx.continued = message`, and return true.
- `drive`: replace `if (ctx.run.status === 'running' && !(await runAgent(ctx))) return;` with a loop:
  ```ts
  while (ctx.run.status === 'running') {
    try {
      if (!(await runAgent(ctx))) return;
      break;
    } catch (err) {
      if (!(err instanceof LimitReached) || !continueAfterLimit(ctx, err.message)) throw err;
    }
  }
  ```
  The slot stays held (no `settled()` between segments). A failed `continueAfterLimit` falls through to the existing `fail(..., true)`.
- `runSpec`: when `ctx.continued` is set, add `RESUME_PROMPT: continueText({ limit: ctx.continued, n: r.continuations, max: MAX_CONTINUATIONS, budget: { ...budget, deadline: <now + timeout_min, same ISO format> } })` to `env`. Pull the ISO formatting into a small local helper shared with the existing deadline. Then clear `ctx.continued`, so that a later pause/resume in the same `drive` gets the default message. A usage pause later in the run, or a restart, falls back to the default resume text. That is acceptable.
- `sendBackToSplit`: the comment now says the limit was hit repeatedly, using `r.continuations + 1`:
  `**${name}** reached its limits ${times} times on this ticket, continuing from its progress each time:\n\n> ${message}\n\nIt's too big to work on as one ticket, so the Classifier will break it into smaller ones next.` Update the doc comment to match. Leave `fail`'s signature as it is. `fail` re-reads the run, so `r.continuations` is current.

### `agent/entrypoint.sh`
In the `RESUME` branch, use `"${RESUME_PROMPT:-Continue the task from where you stopped. When it's finished, return the structured result.}"` as the prompt, and update the comment (paused, or continued after a limit). An older image ignores the variable and uses the default text.

### `server/src/providers/openai/codex-run.mjs`
When resuming, use `process.env.RESUME_PROMPT` in place of the fixed "Continue the task…" sentence if it is set, and still append `closing`.

### `client/src/pages/RunView.tsx`
In `RunProgress`, one row: `{run.continuations > 0 && <Row label="Continued">{run.continuations === 1 ? 'Once' : `${run.continuations} times`} after reaching a limit</Row>}`. Update any client test fixtures that build a full `RunView` so that typecheck passes.

### Docs
- `docs/design/workflow.md`, "Failures, pauses and stops": add a bullet. **Reaching the turn or time limit** continues the same session on the same host with fresh limits and a message that gives the limit and the new budget, up to 2 times per run (not for the Classifier or tasks). After that, a large ticket that may be split gets `workshop/too-big`, and anything else counts as a failed attempt. The API dollar cap is still a hard stop. In the Budget bullet (line ~247), note that a continued session is told its new deadline in the continuation message.
- `README.md` line 25: rewrite "Running out of turns or time means too big". The agent first continues from its progress (twice). Only a large ticket that still runs out is sent back to the Classifier with `workshop/too-big`. Line 24: add the reviewable-PR reason.
- `docs/api.md` line ~206: document `continuations`.

## Data and interfaces

- New column `runs.continuations INTEGER NOT NULL DEFAULT 0`. `RunView.continuations: number`.
- New agent container env var `RESUME_PROMPT` (optional, `run` step only).
- No API routes and no settings change.

## Tests

`server/test/pipeline.test.ts` (in the "break down" describe near `outOfTurns`, ~line 2080):
1. **L ticket continues instead of `too-big`**: `size l`, `stage implement`. Override `fake.env.follow` so that the first `run` container prints `error_max_turns` and the second prints a `done` result. Container ids are `run-container-<n>`, so key off the id or a counter. Expect: the run `succeeded`, `continuations: 1`, `resumes: 1`, no `tooBig` label, `failures` 0. Two `run` specs; the second has `RESUME: '1'` and a `RESUME_PROMPT` containing `Reached the 300-turn limit.`, `continuation 1 of 2`, `git log` and `## Budget`.
2. **Cap reached → old path**: the existing "sends a large ticket back…" test with `outOfTurns()`: the script repeats on every container, so it now runs 3 `run` containers. Expect `failed`, `continuations: 2`, labels `[size xl, tooBig]`, and the comment containing `3 times`. Keep the rest of that test (the Classifier must split).
3. **Classifier hitting its limit is unchanged**: one `run` container, no `RESUME_PROMPT`, `failed`, `failures` 1, no `tooBig`.
4. **Time-limit tests** that insert a running row with `timeout_min 1` (`'slow'` ~2190, `'cut-short'` ~2280, the re-attach test ~1495, and any similar): a continued segment would start with the agent's full time limit and the test would hang. Seed `continuations = 2` in those inserts so they still test the final path. Add one test where the timed-out row has `continuations = 0` and the next segment returns a result, to show that a time-limit hit continues as well.
5. Existing out-of-turns tests (`labels the ticket failed after the second failed attempt`, the split-off and part-of-a-part tests, the task-run turn-limit test) should pass unchanged, with 3 segments per ticket attempt and 1 for tasks. Check them and adjust only the counts they assert.

`server/test/workflow.test.ts`:
- `DEFAULT_PROMPTS.classifier` contains `a reviewer has to be able to read` and doesn't contain "can't finish".
- `continueText` includes the limit, `n of max`, and `budgetText`'s output.
- The required `splitLine` text (the existing `taskPrompt` classifier test ~229) still contains `ran out of turns or time`.

Run: `npm run typecheck` and `npm test`.

## Risks and open questions

- **Resuming after a time-limit kill** resumes a session that was cut mid-turn. Claude Code's `--resume` replays the transcript up to the kill, and the agent re-orients from `git status`. If that segment fails without a result, it is an ordinary failed attempt, as today.
- **Context size**: a continued session carries its whole history. Claude Code compacts as needed. A fresh run with notes would avoid this, but it would need the publish-without-result path that this design avoids. If continued sessions turn out to struggle, that is a follow-up.
- **After the cap, the work is still not pushed** (same as today). `too-big` parts start on their own branches, so this matters little there.
- A continued segment can still pause for usage. It then resumes with the default message, which is correct.
- The new entrypoint text needs a rebuilt agent image. Older images fall back to the default resume message.
