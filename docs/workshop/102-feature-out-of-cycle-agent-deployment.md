# Tasks: agents outside the ticket workflow (#102)

## Context

Every run belongs to a ticket and a stage of the label workflow. When the owner is away from their desk and hits something (an error in Workshop itself, say), they can't just point an agent at it the way they would in their own Claude Code session.

This branch adds **tasks**: virtual tickets on a repository. A task stays open until the owner closes it. The owner starts each agent on it by hand (Task, Design, Design adversary, Implementation or Code reviewer), with optional instructions. Every run's reported outcome is kept and shown on the task page, and later runs read the earlier ones. There are no labels, comments, pull requests or automatic transitions. The feature is built: the Tasks page, task page, runs, close and reopen, history, the Dashboard, Runs list and run view (commits 006382c to 916ff43).

**This revision.** The owner's latest review asks to bring the branch up to date before anything else. It is 78 commits behind `origin/main`, and 21 files conflict. Main has since rewritten allocation (allocate as soon as a slot frees #133/#158, work-conserving placement by agent size #135, subscription choice near the reset #160, repo priority above unblocks #151, connection picked from the model and your connection order). It also counts usage per response, splits large tickets, adds per-run stats and the `activity` topic, merges the base into ticket branches, and adds eleven migrations, one of them the `run_stats` table that references `runs`. The review also asks to:
- fix two minor findings from the earlier code review;
- rewrite the PR description for tasks as they are now.

The newest main commit (8bfa615, merge-stage conflict status) only touches ticket code in `loop.ts`, `runner.ts` (`publishRun`) and `sync.ts`. Take it as is.

Outcome: the branch contains `main`. Task runs go through main's allocation code (same connection choice and placement as **Start now** on a ticket), and nothing of main's new code breaks on a run with no ticket. `npm run typecheck` and `npm test` pass.

## Approach

- **Merge `origin/main` into the branch, don't rebase.** The branch's commits are pushed and reviewed, and a merge keeps both histories. Resolve by intent, not hunk by hunk. Where main rewrote a function the branch also changed, start from **main's version** and re-apply the branch's task handling to it. The checklist is `git diff $(git merge-base HEAD origin/main) HEAD -- server/src client/src`. Re-apply every hunk in it, or drop it only where Changes says to. The places that need more than re-applying are listed under Changes. The branch's task-only files (`server/src/tasks.ts`, `client/src/pages/Task.tsx`, `client/src/pages/Tasks.tsx`) carry over unchanged except where noted.
- **One connection gate for tickets and tasks.** The branch's `agentGate` was cut from the old `buildQueue`. Redo it from main's `buildQueue` body, the part from "Choose a model" through the subscription pick, including API connection lookup, Codex pairing (`offering(…, agent)`, `pair`) and `pickSubscription`. Hosts stay out of it, because main places hosts after all candidates are built. Task placement then uses main's `place(hosts, size, waiting)`, so a task run borrows a larger pool only when no larger ready ticket could use it. "Ready" means what the scheduler would really start, operation mode and hours included. A ticket held by the mode won't take the slot, and a refused task has no queue to wait in.
- **Freeing the slot on the result (#158) applies to tasks because they share `runAgent`.** Main's #158 stops the run container `RESULT_GRACE_MS` after the result when no background task is listed. It also turns off background work in the image and tells agents to finish background commands before returning. Task runs use the same `runAgent`, so they get the kill as long as the task path doesn't fork it. `publishTask` runs after `runAgent` returns, like `publishRun`. The task protocol gains the same rules: the three protocol lines move into a shared constant. A pipeline test proves it for a task run.
- **The tasks migration moves to the end of `MIGRATIONS`, and it also has to deal with `run_stats`.** `PRAGMA foreign_keys = ON` is set for migrations too, and they run inside a transaction, where the pragma can't be turned off. `DROP TABLE runs` does an implicit `DELETE FROM runs`, and that fires `run_stats`' `ON DELETE CASCADE`. The rebuild would wipe every run's stats. So the migration copies `run_stats` to a temp table first and restores it after the rename. It also carries main's `size` and `slot` columns and recreates main's `runs_ticket` index.

## Changes

### Merge mechanics

- `git merge origin/main`. When main has moved on since this design, merge the latest. The owner expects `agent/entrypoint.sh` to conflict with a separate write-token fix in `publish` once that reaches main. Keep both changes: main's fix, and the branch's `SKIP_EMPTY` early exit before the push. Today it merges cleanly.
- `client/AGENTS.md`, `server/AGENTS.md`, `docs/api.md` and `docs/design/architecture.md`: keep both sides' text.
- Every `Record<AgentName, …>` main added gets a `task` entry, for example `AGENT_INFO`'s `maxTurns` and `timeoutMin` (200 and 120, as the seed uses). `tsc` lists them.

### Server

- `src/db.ts`: move the tasks migration to be the **last** entry, after `CREATE INDEX runs_ticket`. In it:
  - first `CREATE TEMP TABLE run_stats_keep AS SELECT * FROM run_stats;`;
  - `runs_new` adds main's `size TEXT` and `slot TEXT` (after `publish_failing_since`, in main's order), and the `INSERT … SELECT` copies both;
  - after the rename:
    - `INSERT INTO run_stats SELECT * FROM run_stats_keep WHERE run_id IN (SELECT id FROM runs); DROP TABLE run_stats_keep;`. The inner-join backfill drops runs whose ticket row is gone, so their stats go too;
    - recreate `CREATE INDEX runs_ticket ON runs (ticket_id, started_at);`, and add `CREATE INDEX runs_task ON runs (task_id, started_at);` for the task page's query;
  - the Task agent seed: `INSERT OR IGNORE INTO agent_classes (name, model, effort, billing, max_turns, timeout_min) SELECT 'task', model, effort, billing, 200, 120 …`. Leave out `model_connection_id`: main no longer reads an agent's connection.
  - The rest stays as built: `tasks`, the CHECK, both one-active indexes, and the comment.
- `src/scheduler/loop.ts`, starting from main's file:
  - **`agentGate(agent, subs, spentToday, s): Gate`** (`Gate = { blockedBy, modelConnectionId, model, billing }`) holds main's `buildQueue` lines from `if (!blockedBy && !cls.model)` to the end of the subscription branch, unchanged in behaviour.
  - **`buildQueue`:** split its loop into **`ticketCandidates(s, now, opts)`**, which returns the hostless, unsorted candidates. `buildQueue` keeps the host placement, `after` and the sort. In the loop, compute the ticket reasons as now: dependency, checking blockers, GitHub, mode and merge lane. Then `const gate = blockedBy ? { blockedBy, modelConnectionId: null, model: cls.model, billing: cls.billing } : agentGate(agent, t.bypass_limits ? bypassPool : pool, spentToday, s)`. That way a ticket blocked for its own reasons keeps main's null connection.
  - **`taskGate(agent, repo, browser)`** returns `Gate & { hostId, size, slot }`:
    - `size = agentSize('task', parseLabels([]), browser)`;
    - the gate is `agentGate(agent, subscriptions(s, now), apiSpendSince(startOfDay(now, s.timezone)), s)`;
    - when that passes, the repository's GitHub block, as `buildQueue` computes it: `vcsConn(repo)?.rateLimitedUntil?.()` gives main's "GitHub's rate limit is used up until …" text. Start now on a ticket has this gate. A task run needs GitHub too, to get its git token and to push;
    - when that passes, `waiting = ticketCandidates(s, now).filter((c) => !c.blockedBy).map((c) => c.size)`, with the mode applied. Off hours, a ticket that's waiting doesn't keep the larger slot from a task, because the scheduler won't start that ticket;
    - `at = place(hostLoads(), size, waiting)`. With no `at`, `blockedBy` is main's host text ("Every agent host is busy or offline" or "No agent hosts connected").
  - **`openTaskGate(agent, repo, browser)`:** as built. `newTask`'s check before it creates the task passes `browser` too, so a browser task is checked against a large slot from the start. Drop the branch's `probes` map and its `probeAllowance`/`readAllowance` split. Main's `probeAllowance` already returns the running check for a connection, so `await probeAllowance(id, true)` waits for it.
  - **`startTaskRun` and `newTask`:** as built (re-reading the closed task after the gate, with no `await` before `launch`). `launch` also gets `size` and `slot` from the gate.
  - **`bypassesLimits(r)`:** `r.ticket_id !== null && Boolean(getTicket(r.ticket_id)?.bypass_limits)`.
  - **`resumePaused`:** re-apply the branch's two task changes to main's version: the task abort wording, and `r.ticket_id !== null &&` in the mode check. Keep main's `slot` handling.
  - **`cleanup`:** re-apply the branch's `if (r.task_id !== null) continue;` after `deleteLog`, and keep `export`.
- `src/scheduler/runner.ts`, starting from main's file. Re-apply the branch's task code: `Ctx.ticket | null`, `Ctx.task`, `Ctx.what`, `branchFor`, `context()`, the task `runSpec` branch, `publishTask`, `launch`'s columns, `touchTask` calls and guarded `markRunning`. Then handle main's new ticket assumptions:
  - `context()`: the task image is `imageFor('task', parseLabels([]), images, Boolean(r.browser))` (see `labels.ts`).
  - `runSpec`: `mayRaise` and `mayRaiseBlockers` run only for `ctx.ticket`. A task's schema stays `taskSchemaFor(r.agent)`, with no `noticed` or blockers. Leave the task branch with no `return` of its own, so it reaches main's shared tail, `modelsOf(model).step?.('run')`. That way a task run on Codex uses its provider's command.
  - `runAgent`: in `overThreshold`, use `ctx.ticket?.bypass_limits` instead of `getTicket(r.ticket_id)`. `parseResult`'s split rule only applies to the classifier, so pass `splitRule(ctx.ticket!, r.mode)` only there. Main's two `ctx.labels['workshop.ticket']` alerts become `ctx.what`. Keep main's usage-per-response block (`addTurns`, the `claude.spent` estimate) ahead of the status check, unchanged: `recordSpend` already takes the repository from the run.
  - Hunks that are easy to miss in the checklist: the `copyBackMedia` guard (`r.ticket_id === null` returns), the subscription-switch abort wording in `runAgent`, `drive`'s `ctx.ticket ? publishRun(ctx) : publishTask(ctx)`, `publishRun`'s `getTicket(r.ticket_id!)`, `branchFor` in `prepareSpec` and `publishSpec`, and `deferPublish`'s give-up alert ("Task N in owner/repo", `getRepo(r.repo_id)`).
  - `publishTask`: after a successful push with `pushed.ahead && pushed.after && pushed.after !== pushed.before`, record `vcs.diffStats?.(repo, default_branch, pushed.after)` with `setDiff`, warning on failure, as `publishRun` does. The Runs page's Changes column then works for tasks. Nothing else changes: the slot is freed by `runAgent`'s result kill, and `drive`'s `finally` calls `settled()`.
  - `deferPublish`: the rate-limit lookup uses `getRepo(r.repo_id)`, not the ticket's repository.
  - `fail`: keep the branch's `touchTask`, with `limitReached` and `sendBackToSplit` after the `if (!t) return`, so a task run that hits its limit just fails. `stopRun`: keep both main's `settled()` and the branch's `touchTask`.
- `src/tickets.ts`: `activeRunIds()` adds `AND ticket_id IS NOT NULL`, so task runs don't add a `null` key.
- `src/workflow/labels.ts`: in main's `usesBrowser`, add `'task'` next to `design` and `design-review` (`ui` is the task's browser flag). `imageFor('task', …, browser)` and `agentSize('task', …, browser)` then give the browser image and a large slot. Drop the branch's own `imageFor` edit.
- `src/workflow/prompts.ts`:
  - move main's three lines (tests once per state, `kill <pid>`, no background commands left before the result) into `const SHARED_RULES`, used by both `protocolText` and `taskProtocolText`, just before their last line;
  - in `taskProtocolText`'s branch line, add "with `origin/<base>` merged in when it merges cleanly. If it conflicts, Workshop leaves it out and nothing merges it later, so merge it yourself only if the task needs it." Main's prepare sets `MERGE_BASE` for every agent but the two reviewers, and task runs share `prepareSpec`. Main's prepare leaves a conflict "for the Merge agent", but tasks have no Merge agent.
- `src/workflow/schemas.ts` and `src/api-types.ts`: main's `Finding` gained `cause`, `evidence`, `consequence` and `repeat`. Define it in `api-types.ts` with literal unions (`'severe' | 'moderate' | 'minor'`, `'design' | 'implementation'`). In `schemas.ts`, import and re-export it, and declare `SEVERITIES` and `CAUSES` with `as const satisfies readonly …[]`, so the two can't drift. `TASK_REVIEW_SCHEMA` keeps using main's `REVIEW_SCHEMA.properties.findings`. Merge `SCHEMAS` with main's `{ properties }` type.
- `src/agents.ts`: main's `agentViews` with the branch's Task case, `taskProtocolText(…)` for `task`, and main's `protocolText({ …, review })` otherwise.
- `src/runs.ts`: `VIEW_SQL` keeps main's `run_stats` join and fields, plus the branch's `LEFT JOIN tickets`, `LEFT JOIN repos ON r.id = runs.repo_id` and `LEFT JOIN tasks`. `toView` sets both sets of fields. `ticketRunViews` stays.
- `src/spend.ts`: keep the branch's `recordSpend` query. In `backfillSpend`'s `filled` UPDATE, use the same `LEFT JOIN tickets` and repository `COALESCE(runs.repo_id, tickets.repo_id)` (main schema only) as its INSERT, so task rows get their repo.
- `src/http/api.ts` and `openapi.ts`: keep both sides' routes. OpenAPI `Finding` gets the new fields, and `RunView` keeps main's `publishRetryAt`, `turns` and `diff`.
- **Minor finding: the browser flag error.** `browserFlag`'s message becomes "Say whether the agent gets a browser: browser must be true or false." `PUT /tasks/:id/closed`'s message becomes "Say whether the task is closed: closed must be true or false."

### Client

- `src/format.ts`, `src/main.tsx`, `src/pages/Runs.tsx` and `test/format.test.ts`: keep both sides. Runs keeps main's Turns and Changes columns and the `activity` topic, with the branch's "Ticket or task" column through `runSubject`.
- `src/pages/Task.tsx`:
  - subscribe to `['tasks', 'runs', 'activity']`, so a working run's activity updates;
  - in `Findings`, show `consequence` under the detail when it's set.
- **Minor finding: a failed task shows its summary twice.** `publishTask` stores a `failed` outcome's summary as both `error` and `summary`, and `RunView.tsx` shows both, one red and one green. In `RunView.tsx`, when `run.error === run.summary`, render only the summary, as `<Markdown className="notice error">`, so its markdown (the questions list) still renders. Otherwise keep both as they are. Don't base this on `status === 'failed'`: a ticket run that reported and then failed to publish has a real summary of the agent's work and a separate error, and that summary must stay green.
- Any page main added that reads `run.ticketId` or `run.ticket` as non-null (`tsc` finds them) uses `runSubject(run)`.

### PR description

Workshop only comments on an existing pull request, and agents have no GitHub access, so nothing in the pipeline can edit the description. Implementation writes its result `summary` as the full replacement description, and Workshop posts it as the "Updated after review" comment. The first line says it replaces the description. It covers:
- what a task is;
- the Tasks page and the task page;
- choosing an agent per run, with instructions;
- the history each run reads;
- stored outcomes;
- close and reopen;
- the shared branch with no pull request;
- that tasks start now or not at all, on Start now's gates;
- the API routes;
- the migration.

The old single-run `POST /api/tasks {prompt}` wording goes. The owner pastes it into the PR.

## Data and interfaces

- **DB:** no new schema beyond what the branch built. The tasks migration moves to the end, and also carries `size`, `slot`, `runs_ticket`, the new `runs_task` index and the `run_stats` rows.
- **API:** unchanged from the branch: `GET`/`POST /api/tasks`, `GET /api/tasks/{id}`, `POST /api/tasks/{id}/runs`, `PUT /api/tasks/{id}/closed`. `Finding` gains main's fields. `RunView` has both main's new fields and the branch's `task`, `prompt` and `result`, and its ticket fields are null for task runs.
- **Events:** `tasks` (branch) and `activity` (main) both stay in `Topic`.

## Tests

Adapt main's new tests, which insert into `runs` directly, to the `repo_id NOT NULL` column, with `(SELECT repo_id FROM tickets WHERE id = ?)` as the branch's tests do. Keep every existing branch test passing. Add:

- `server/test/db.test.ts`:
  - the column-preservation test inserts `size` and `slot` too;
  - a `run_stats` row for a kept run survives the migration, and one for a dropped (ticketless) run is gone;
  - `runs_ticket` and `runs_task` exist (`PRAGMA index_list(runs)`);
  - the Task seed has no `model_connection_id` in its expectation.
- `server/test/workflow.test.ts`:
  - `taskProtocolText` contains the shared rules (the `kill <pid>` line), as `protocolText` does;
  - `agentSize('task', parseLabels([]), true)` is `large`, and `imageFor('task', …, true)` is the browser image.
- `server/test/pipeline.test.ts`:
  - **slot freed on the result:** a task run whose run container keeps going after a `DONE` result is killed after `RESULT_GRACE_MS`, publishes, ends `succeeded`, and `onRunSettled` fires. Mirror main's #158 test;
  - **placement:** on a host with a free large pool and a full standard pool, a task run without a browser borrows the large slot (`slot = 'large'`, `size = 'standard'`). With a ready large-sized ticket waiting, it's refused with "Every agent host is busy or offline", as Start now on a standard ticket would be. With the operation mode off, the same waiting ticket doesn't hold it back, and the task borrows the slot;
  - **GitHub rate limit:** with the repository's VCS mock reporting `rateLimitedUntil`, starting a task run is refused (409) with main's "GitHub's rate limit is used up until …" text, and no run is created;
  - **subscription choice:** with two subscriptions where the first is over its limits, a task run goes to the second (`model_connection_id`). This is the same `pickSubscription` path as a ticket;
  - a browser task run gets `size = 'large'` and the browser image;
  - a task run that hits its turn limit (`error_max_turns`) fails without touching any ticket, with no split;
  - a task run whose push moved the branch records `run_stats` diff stats;
  - a task run's publish deferred by a GitHub rate limit gets `publish_retry_at` from the repository's reset time.
- `server/test/api.test.ts`: the two new validation messages.
- `client/test/`: no new reducer logic. Update `format.test.ts` and `access.test.ts` only as the merge needs.
- Run `npm run typecheck` and `npm test` once after the merge, and again after fixes as needed. `WORKSHOP_TEST_DOCKER_SOCKET` isn't available here.
- **Browser check** (Playwright; no Docker host, so stub `/api/tasks`, `/api/tasks/:id`, `/api/overview`, `/api/runs` and `/api/runs/:id` with `page.route`). At 1280px and 390px in the dark theme, plus the task page in light, check that main's pages still render with tasks in them:
  - the Dashboard with a task run under Running and under its host;
  - the Runs list with Turns and Changes for a task run;
  - a task page with three runs, including Code reviewer findings with a consequence;
  - a failed task run's page with its summary shown once, in red;
  - a ticket run that reported and then failed to publish, with its summary in green and its error in red.

  Save them to `/work/media/` with a `v3-` prefix.

## Risks and open questions

- **Rebuilding `runs`** is still the riskiest step. Moving the migration is only safe because it never shipped: images publish only from `main`. If the owner ran this branch against their real database, its `user_version` already counts the old position, and that database must be restored from before the branch. Assumed not, as before.
- **The `run_stats` cascade** would be silent data loss on every install if missed. The db test guards it.
- **Placement cost:** `taskGate` builds the ticket candidates once per request, to get `waiting`. That's acceptable for a click, and the priority graph is cached.
- **Codex:** a stage agent on a task can land on a Codex subscription when its roles include that agent, as for tickets. The `task` agent itself isn't in any provider's roles, so it always goes to a Claude subscription or API key.
- **The PR description** depends on the owner pasting Implementation's comment. Editing it automatically would need a new Workshop feature.
- Left as before: write tokens can start task runs; tasks can't be deleted or edited; there's no queue; tasks have no media; a run that fails before publishing loses its unpushed commits.

## Review history

- 2026-11-25, design adversary (single-run version): allowance wait, outcome-driven status, inner-join backfill, branch deletion for images that ignore `SKIP_EMPTY`, task wording, secrets warning, stubbed browser checks.
- 2026-11-26, owner's PR review: persistent tasks with many runs, an agent per run, stored outcomes, close and reopen, task page.
- 2026-11-26, design adversary: 14 criticisms, 10 adopted: the close race, the first-run default, task protocol wording, the rules line, `environmentText`, run order, findings detail, the alert wording. All built.
- 2026-12-05, owner's PR review: merge `main`, redo `agentGate` against main's allocation, task runs on Start now's placement and subscription choice, #158 slot freeing, ticket-less safety in main's new code, migration order, two minor findings, PR description.
- 2026-12-06, design adversary: 9 criticisms of the merge plan, 7 adopted (see Review).

## Review

I checked the design against `origin/main` (8bfa615) and the branch, at the 2026-12-06 design adversary review.

1. **Task runs skip main's GitHub rate-limit gate.** Main's `buildQueue` holds every ticket, Start now included, while the repository's GitHub rate limit is used up (`githubBlock`). The planned `agentGate` starts after that check, so `taskGate` never sees it. A task started then would fail at prepare, because minting the git token is a REST call, or wait in publish and use up more of the quota. **Fix:** `taskGate` takes the repository and checks `vcsConn(repo)?.rateLimitedUntil?.()` with main's wording, plus a pipeline test. **Adopted.**
2. **Mode-held tickets block tasks from free slots.** `waiting` came from `ticketCandidates(…, { ignoreMode: true })`. Off hours or with the mode off, which is when the owner is away and uses tasks, every ready ticket counts as waiting even though the scheduler won't start it. A standard task would then be refused a free large slot that stays idle, and tasks don't queue. **Fix:** build `waiting` with the mode applied. The task still goes through the same `place()` rule as Start now ("borrow only when no larger ready candidate could use it"), with "ready" meaning ready to start. Test added. **Adopted.** This differs from `launchNow`, which inherits `ignoreMode` for the whole queue. I didn't change `launchNow`, which is outside this ticket.
3. **The re-apply list for `runner.ts` was incomplete.** "Start from main's file and re-apply" listed some branch hunks but left out the `copyBackMedia` guard and `deferPublish`'s give-up alert. Without the guard, a task run inserts media with a null `ticket_id`, and the `NOT NULL` constraint turns that into a warning on every run. Without the give-up alert fix, `getTicket(null)!` crashes. The list also left out the subscription-switch abort wording, `drive`'s dispatch to `publishTask`, and `branchFor` in `prepareSpec` and `publishSpec`. **Fix:** use `git diff <merge-base> HEAD` as the checklist, re-apply every hunk unless Changes says to drop it, and name the easy-to-miss hunks. **Adopted.**
4. **The "summary twice" fix would turn real summaries red.** It keyed the red style on `status === 'failed'`. A ticket run that reported and then failed (since 916ff43 these show their result) has a genuine summary of the agent's work plus a separate publish error. **Fix:** collapse to one red, markdown-rendered summary only when `run.error === run.summary`, and add that case to the browser check. **Adopted.**
5. **`newTask`'s check before creating the task ignored the browser flag.** A browser task was first checked against a standard slot. It passed, the task was created, then the real start failed and deleted the task. **Fix:** pass `browser` (and the repository) to that check too. **Adopted.**
6. **Diff stats could be recorded for a deleted branch.** If an older image ignores `SKIP_EMPTY`, `publishTask` deletes the empty branch, but `pushed.after !== pushed.before` still holds, so it would ask GitHub to compare a branch that's gone. **Fix:** also require `pushed.ahead`. **Adopted.**
7. **Base-merge conflicts on a task branch are never resolved.** Main's prepare skips a conflicting merge and says it's "left for the Merge agent". Tasks have no Merge agent, and the planned protocol line said nothing about this. **Fix:** the task protocol says Workshop leaves the conflict out, nothing merges it later, and the agent merges it only if the task needs it. **Adopted.**
8. **The PR description still won't be rewritten.** The owner asked for it, and the pipeline can't do it: `updatePullRequest` exists on the GitHub provider, but nothing calls it. **Fix considered:** let Implementation's result replace the PR body. **Not adopted.** That's a new Workshop feature for every ticket, outside this branch. The design keeps the paste-from-comment plan.
9. **Rebuilding `runs` with the `run_stats` copy.** I checked whether the temp-table copy is needed or whether a cheaper route exists. `foreign_keys = ON` can't be turned off inside the migration transaction, and `DROP TABLE` cascades, so the copy is needed. `run_stats` is the only table that references `runs`, and `runs_ticket` is main's only index on it besides the one-active index, so the plan is complete. **No change.**

The browser-flag error wording and the rest of the design hold up against the code.
