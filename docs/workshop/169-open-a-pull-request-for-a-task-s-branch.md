# 169: Open a pull request for a task's branch when it has commits

## Context

A task's agents push to `workshop/task-<id>-<title>`, but nothing ever opens a pull request, so a task's output (a plan, a fix) can't reach the default branch through review. Add a per-task option, off by default: when it's on and a run pushes new commits, Workshop opens a pull request for the branch, or updates the body of the one it opened before. The task stores and shows the pull request's link. Workshop does nothing else with this pull request: no labels, no reviews, no merging, and closing the task leaves it open.

## Approach

- **Where:** in `publishTask` (`server/src/scheduler/runner.ts`), after the push. The server does the GitHub write, as it does for tickets; agent containers still get no write access.
- **When:** the task has `open_pr = 1` and this run pushed new commits (`pushed.ahead > 0 && pushed.after && pushed.after !== pushed.before`). A run that pushes nothing doesn't touch the pull request. That covers the Code reviewer (nothing to publish), an empty branch (`{"ahead":0}`), and a run that adds no commits to a branch that's already ahead. If you turn the option on after commits were pushed, the pull request opens on the next run that pushes commits. Say this in the UI hint and the docs.
- **Open or update:**
  - With no `tasks.pr_number`, call `vcs.openPullRequest(ref, { branch, title: task.title, body })`. Its 422 handling already takes over an open pull request for the branch if a retry or restart opened one without storing it.
  - With a stored number, call `vcs.pullRequestState(ref, number, [])`. If it's `open`, call `vcs.updatePullRequest(ref, number, body)`. If it's `closed` or `merged`, call `openPullRequest` to open a new one. Don't use `updatePullRequest` on a closed pull request: it sends `state: 'open'` and would reopen one you closed, and GitHub refuses that for a merged one.
  - Store `pr_number` and `pr_url` on the task, then `touchTask`.
  - This uses only existing provider methods, so there are no provider changes.
- **Body:** `${result.summary}` + (`\n\n**Tests:** ${result.tests}` when set) + `\n\n---\n_Opened by Workshop for task ${id}. Workshop doesn't review or merge it._`. Make "task ${id}" a link to `${config.publicUrl}/tasks/${id}` when `config.publicUrl` is set, and leave it plain when it isn't (the same idea as `screenshotsLine`). Put this in a small pure helper `taskPrBody(task, result, publicUrl)` in `server/src/tasks.ts` so a unit test can cover it.
- **Retries:** `publish_state` for tasks becomes `{ pushed?: Pushed; pr?: boolean }`. A retry skips the push when `pushed` is saved, as it does now, and skips the pull request step when `pr` is set. Save `{ pushed, pr: true }` after the step succeeds.
- **Errors:** a transient error is re-thrown, so `drive` → `deferPublish` retries the publish. Any other error (no permission, for example) must not fail a run whose work is already pushed: record it with `warn(r.id, "Workshop couldn't open the pull request for <branch>: <message>")` and finish the run as usual.
- **Ticket sync:** `syncOutsidePulls` (`server/src/scheduler/sync.ts`) already skips every head under `workshop/`, task branches included, and `listChanged` drops pull requests from the issue list. Nothing else matches pull requests to tickets by branch (`findPullRequest` is only called with a ticket's own branch). So no code change is needed, only a regression test and a doc comment that names task branches.
- **Closing a task:** `setTaskClosed` is unchanged, so closing never touches the pull request.

## Changes

- `server/src/db.ts`: append a migration:
  ```sql
  -- Tasks can open a pull request for their branch (#169).
  ALTER TABLE tasks ADD COLUMN open_pr INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN pr_number INTEGER;
  ALTER TABLE tasks ADD COLUMN pr_url TEXT;
  ```
- `server/src/tasks.ts`:
  - `TaskRow` gains `open_pr`, `pr_number` and `pr_url`.
  - `createTask` takes `openPr: boolean` and inserts it.
  - Add `setTaskOpenPr(id, on)`: it 404s when the task is missing, updates `open_pr` and `updated_at`, and publishes `tasks`.
  - `summary()` adds `openPullRequest: Boolean(t.open_pr)` and `pullRequestUrl: t.pr_url`.
  - Add `taskPrBody` (see Approach).
- `server/src/scheduler/loop.ts`: `newTask` takes `openPullRequest: boolean` and passes it to `createTask`.
- `server/src/scheduler/runner.ts`, `publishTask`: add the pull request step after the diff stats and before setting the final status. Update the doc comment, which says no pull request is opened.
- `server/src/http/api.ts`:
  - `POST /tasks` accepts an optional `openPullRequest`, validated like `browserFlag`. Error: `Say whether to open a pull request: openPullRequest must be true or false.`
  - New `PUT /tasks/:id/open-pull-request` with `{ "openPullRequest": boolean }` (same validation) calls `setTaskOpenPr` and answers with `taskView`. It's allowed on closed tasks too.
- `server/src/api-types.ts`: `TaskSummary` gains `openPullRequest: boolean`, documented as "Workshop opens or updates a pull request when a run pushes commits", and `pullRequestUrl: string | null`, documented as "The pull request Workshop opened for the branch, if any".
- `server/src/http/openapi.ts`:
  - Add both fields to the `TaskSummary` schema and add `openPullRequest: bool` to the `POST /tasks` body.
  - Add the new route.
  - Reword the `POST /tasks` summary ("no pull request is opened" → "opens a pull request only when openPullRequest is set").
- `server/src/scheduler/sync.ts`: in the `syncOutsidePulls` comment, mention that task branches (`workshop/task-*`) are skipped too.
- `client/src/pages/Tasks.tsx`:
  - Add a `PullRequestBox` checkbox beside `BrowserBox`, with the label "Open a pull request when an agent pushes commits". Send `openPullRequest` in the create body.
  - Rewrite the hint: "…which Workshop pushes when it has commits, and opens a pull request for if you ask it to. Workshop doesn't review or merge that pull request…"
- `client/src/pages/Task.tsx`:
  - In the header buttons, before "View branch", add a "View pull request" link button when `t.pullRequestUrl` is set.
  - Below the header row (beside the branch/status line), add the same checkbox, bound to `t.openPullRequest`. It calls `PUT /tasks/:id/open-pull-request`, is disabled while `busy`, and shows errors through the existing `problem` note.
- `docs/api.md`, Tasks section:
  - Document the `openPullRequest` field on create, the new PUT route with a curl example, and `pullRequestUrl`.
  - Replace "never opens a pull request" and "no … pull requests" with the rule: opened or updated after a run that pushes new commits; title is the task title; body is the run's summary and a link back; no labels, reviews or merging; a closed or merged one is replaced on the next push; closing the task leaves it open; the ticket sync ignores it.
- `README.md` and `server/AGENTS.md`: update the tasks paragraph in `server/AGENTS.md`, which says task runs "never touch … pull requests", and any line in `README.md` that says the same.

## Data and interfaces

- DB: `tasks.open_pr INTEGER NOT NULL DEFAULT 0`, `tasks.pr_number INTEGER`, `tasks.pr_url TEXT`. This is additive, and existing tasks keep the option off.
- API: `POST /api/tasks` accepts `openPullRequest?: boolean` (default false). `PUT /api/tasks/:id/open-pull-request` takes `{ openPullRequest: boolean }` and returns `TaskView`; it answers 400 for a body that isn't a boolean and 404 for an unknown task. `TaskSummary` and `TaskView` gain `openPullRequest` and `pullRequestUrl`.
- Run `publish_state` for task runs: `{ pushed?, pr?: true }`.

## Tests

Pipeline tests go in the `describe('tasks')` block of `server/test/pipeline.test.ts`:
- Add `updatePullRequest: vi.fn(async () => {})` to the fake vcs. Set `pullRequestState` per test as the existing tests do.
- Extend `create()` with `openPr`.
- Cases:
  1. With the option on, a run that pushes commits calls `openPullRequest` once with `{ branch: task.branch, title: TITLE }`. The body contains the summary, `**Tests:**` and `Workshop doesn't review or merge it`. The task stores `pr_number` 7 and `pr_url`, and `taskView` has `pullRequestUrl`. No labels, comments or review requests are made.
  2. A second run that pushes new commits, with `pullRequestState` returning `open`, calls `updatePullRequest(…, 7, body-with-new-summary)`. `openPullRequest` is still called only once.
  3. A run reporting `{"ahead":0}`, and a run whose `before === after`, open nothing.
  4. With the option off (the default), a run that pushes commits opens nothing. Keep the existing assertion in the first task test.
  5. A stored pull request whose state is `merged` gets a new one through `openPullRequest`.
  6. A transient `openPullRequest` failure defers the publish; the retry doesn't push again and opens exactly one pull request. A 403-style failure leaves the run `succeeded` with a warning.

Sync test, beside the outside-pulls test near `fake.vcs.listPullRequests = async () => pulls`: an approved pull request with `headRef: 'workshop/task-3-plan-x'` stores no ticket row and changes no labels.

API tests in `server/test/api.test.ts`:
- `POST /api/tasks` rejects `openPullRequest: "yes"` with 400 and stores the flag when it's `true`.
- `PUT /api/tasks/:id/open-pull-request` toggles the flag, rejects a non-boolean, and answers 404 for an unknown task.
- The OpenAPI route test covers the new route.

Unit test for `taskPrBody`, with and without a public URL. Put it in `workflow.test.ts`, or in the tasks block if that's simpler.

Run `npm run typecheck` and `npm test`. For the UI:
- Run `npm run dev:server` and `npm run dev:client` against a seeded database.
- Take Playwright screenshots of the New task form with the checkbox, and of a task page with the checkbox and the "View pull request" button (set `pr_url` in the database to show it).
- Save them to `/work/media/`.

## Risks and open questions

- **Closed pull requests:** a pull request you closed is replaced on the next push while the option is on. That's intended (turn the option off to stop it); the docs say so.
- **Extra API call:** `pullRequestState` also reads the reviews, which costs an extra request per publish. That's acceptable at task volume.
- **Long summaries:** the body isn't truncated, as with ticket pull requests. GitHub's 65,536-character limit would fail with a non-transient error, which only gives a warning.
