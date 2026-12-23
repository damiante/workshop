# Workshop API

Anything the web UI does with agents, settings and usage is available over HTTP, so scripts and home-automation tools can drive Workshop. The schema is an OpenAPI 3.1 document at `GET /api/openapi.json`.

## Tokens

Create a token in **Settings → API tokens**. Workshop shows it once; copy it then. Send it on every request:

```sh
export WORKSHOP=https://workshop.example.com
export TOKEN=wks_…
```

- **Full** tokens can use every endpoint described in the schema.
- **Read only** tokens can only make `GET` requests. Other methods get 403.
- Connections and API tokens can't be reached with a token. Managing them needs the web sign-in.
- A token can expire: pick its lifetime when you create it. An expired token gets 401, and Workshop removes it from the list 24 hours after it expires. Revoke one in Settings and it stops working immediately.

### Debugging with Claude

To have Claude Code look into a run, open the run and click **Give Claude access**. Workshop creates a read-only token that lasts 8 hours and shows a brief to paste into Claude Code: the instance URL, the token, how to send it, where the schema is, and the `curl` calls to start with for that run, its ticket and the alerts. Copy it, or select it from the text box when the clipboard isn't available. If Claude should act (resume a run, change settings), create a Full token in Settings instead.

### Agents on tasks

Every agent you start on a task gets a read-only token of its own, so a task can be "find out why run X failed" without you pasting one. It finds the token in `WORKSHOP_TOKEN` and this instance's address in `WORKSHOP_URL`, and its instructions say how to use them. The token works only while the agent does: Workshop revokes it when the agent finishes, fails, is stopped or pauses, and a resumed agent gets a new one. Settings → API tokens lists it meanwhile, and you can revoke it there.

This needs `WORKSHOP_PUBLIC_URL` (see the README), set to an address the agent containers can reach: `localhost` there means the container itself. Without it, agents get no token and are told so. Agents on tickets never get one.

This token is for Workshop only. For GitHub, agents on tasks get a separate one (see the README's [Security](../README.md#security) section).

## Examples

```sh
# Read status: mode, within operating hours, allowance and open alert count
curl $WORKSHOP/api/status -H "Authorization: Bearer $TOKEN"

# Pause Workshop (mode: paused, scheduled or always)
curl -X PUT $WORKSHOP/api/settings -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"mode":"paused"}'

# Change the ticket order: updated-asc (default), updated-desc, created-asc or created-desc
curl -X PUT $WORKSHOP/api/settings -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"ticketOrder":"updated-desc"}'

# Read usage: Claude allowance and limits per subscription, and today's API spend against each API key's limits
curl $WORKSHOP/api/usage -H "Authorization: Bearer $TOKEN"

# Change one subscription's usage limits (connection id from GET /api/usage; send any of them)
curl -X PUT $WORKSHOP/api/usage/limits/3 -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"fiveHour":50,"fiveHourStop":65}'

# Let the weekly burndown decide this subscription's weekly limit
curl -X PUT $WORKSHOP/api/usage/limits/3 -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"weekly":100,"burndown":true}'

# Change one API key's spend limits in US dollars (connection id from the apiCaps in GET /api/usage; send either)
curl -X PUT $WORKSHOP/api/usage/api-caps/3 -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"perRunUsd":2.5,"dailyUsd":30}'

# Lifetime token use and token-equivalent cost, by billing, model, project and month
curl $WORKSHOP/api/usage/lifetime -H "Authorization: Bearer $TOKEN"

# Usage over time with projections, burn rates, and when open tickets should finish and what they should cost, and the cost of each ticket: range 24h, 7d, 30d (default), 90d or all
curl "$WORKSHOP/api/usage/history?range=7d" -H "Authorization: Bearer $TOKEN"

# Compare pipeline shapes (staged and build): merged PRs, cost per merged PR, code-review send-backs, changes requested and time to PR; the last three only cover tickets whose runs are still kept
curl "$WORKSHOP/api/pipeline-shapes?range=90d" -H "Authorization: Bearer $TOKEN"

# The dependency graph of each enabled repository: which tickets wait for which, closed ones included
curl $WORKSHOP/api/dependencies -H "Authorization: Bearer $TOKEN"

# Start an agent on a ticket now (ticket id from GET /api/tickets)
curl -X POST $WORKSHOP/api/tickets/12/launch -H "Authorization: Bearer $TOKEN"

# Create a task and start its first agent (repo id from GET /api/tasks)
curl -X POST $WORKSHOP/api/tasks -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"repoId": 3, "body": "How does the sync decide which tickets to fetch?", "skills": ["name"]}'

# Read what the agent reported, then start a follow-up with another agent
curl $WORKSHOP/api/tasks/7 -H "Authorization: Bearer $TOKEN"
curl -X POST $WORKSHOP/api/tasks/7/runs -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"agent": "implement", "prompt": "Make it fetch only changed tickets, as you described."}'

# Close a task when it's done
curl -X PUT $WORKSHOP/api/tasks/7/closed -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"closed": true}'

# Push a ticket along while Workshop is paused (scope: stage or lifecycle)
curl -X POST $WORKSHOP/api/tickets/12/push -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"scope":"lifecycle"}'

# Work on a ticket before every other ticket, until it closes (false removes that)
curl -X PUT $WORKSHOP/api/tickets/12/prioritised -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"prioritised":true}'

# Let a ticket's agents run past your subscription usage limits, until it closes (false removes that)
curl -X PUT $WORKSHOP/api/tickets/12/bypass-limits -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"bypassLimits":true}'

# Switch an agent host off for new agents (it stays connected; running agents carry on)
curl -X PUT $WORKSHOP/api/hosts/3 -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"available":false}'

# Pause a run at its next step, freeing its host slot until you resume it
curl -X POST $WORKSHOP/api/runs/<run id>/pause -H "Authorization: Bearer $TOKEN"

# Resume a run you paused (or cancel a pause that hasn't happened yet)
curl -X POST $WORKSHOP/api/runs/<run id>/resume -H "Authorization: Bearer $TOKEN"

# Stop a run
curl -X POST $WORKSHOP/api/runs/<run id>/stop -H "Authorization: Bearer $TOKEN"
```

`/api/overview`'s `queue` holds the first 8 tickets in queue order, and `queueTotal` counts all of them. `queueWaiting` says why the whole queue waits: each reason (`blockedBy`, with every `Depends on …` counted together as `Depends on other tickets`) and how many queued tickets it holds back, most first, with `reason: null` counting the tickets that could start. Tickets waiting on other tickets come last in the queue, after everything that could start.

Usage limits are set per subscription. `PUT /api/settings` with the old global `fiveHourMax` or `weeklyMax` returns 400, and `/api/overview` and `/api/usage` no longer have a `thresholds` field: each `allowance` entry carries its own `limits`: no new agents start above `fiveHour` or `weekly`, and running agents pause above `fiveHourStop` or `weekly`. Before `fiveHourStop` existed, `fiveHour` did both, so a script that lowers `fiveHour` to stop running agents too must now send both. A change that would leave `fiveHourStop` below a fixed `fiveHour` returns 400.

By default Workshop works out `limits.fiveHour` from the agents running: `fiveHourStop` less `autoStart.perAgent` for each of the `autoStart.running` agents and the next one. `perAgent` is how many points of the 5-hour window an agent is expected to use before it finishes or the window resets, learned from the last 14 days. `autoStart.limit` is the same limit before it's cut off at 0: below 0, nothing new starts even at 0% usage. Sending `fiveHour` to `PUT /api/usage/limits/:id` sets a fixed start limit instead, and `autoStart` is then null. `"fiveHourAuto": true` turns it back on, and `false` goes back to the last fixed limit (`autoStart.fixed`).

With `autoStart` set, the newest agents pause as usage nears `fiveHourStop`, so the older ones can finish. Their runs show `pauseReason: "throttle"` and resume by themselves, oldest first, as older agents finish or the window resets. `autoStart.throttled` is how many are waiting. They count as running, and until they have resumed `limits.fiveHour` doesn't rise when another agent finishes.

API billing limits are set per connection too. `PUT /api/settings` with the old global `apiRunCapUsd` or `apiDailyCapUsd` returns 400, and `/api/usage` has an `apiCaps` entry for each connection with an API key (its `caps`, and `spentTodayUsd`) instead of those two fields. An API-billed agent uses the first key in your order that offers its model and is under its daily limit, so two keys with a $20 daily limit can spend up to $40 a day between them. Each run's budget is its key's per-run limit.

Each `allowance` entry also has a `burndown`. With `burndown.enabled`, the weekly limit Workshop starts agents under is the lower of `limits.weekly` and `burndown.ceiling`, a line that rises through the week to `burndown.target` (100% minus a margin Workshop adjusts each week) at the reset. Agents already under way ignore it: they pause only on the set limits (`fiveHourStop` and `weekly`) and Claude's own. `ceiling` is computed when it's off too, and is null without a weekly reading. `otherPerHour`, `workshopPerHour` and `duty` are the rates the line is shaped from, and `bound` says which part of the formula set it. `PUT /api/usage/limits/:id` takes `"burndown": true` or `false`; leaving it out keeps the current setting, and anything else returns 400. `/api/usage/history` adds `weeks`, how each closed week ended, and each sample's `ceiling`.

## Launching

`POST /api/tickets/:id/launch` starts whatever agent the ticket is due next and answers 202 with the run. It ignores the operation mode and operating hours, so it works while Workshop is paused. Every other check still applies: dependencies, a chosen model, the Claude allowance, the API cap and a free agent host. If one blocks the launch you get 409 with the reason.

## Tasks

A task is a virtual ticket outside the label workflow: a repository, a title and a description, with agents you start on it by hand, one at a time. Nothing happens automatically on a task: no labels, comments, reviews or next stage, and a pull request only if you ask for one. It stays open until you close it.

- `GET /api/tasks` lists the repositories (`repos`), the agents you can start on a task (`agents`: `task`, `design`, `design-review`, `implement`, `build`, `code-review`) and every task (`tasks`: open ones first, then the most recently changed), each with its run count, its `skills` and its `latest` run. `skills` lists the skills Workshop ships (`name` and `description`), which a new task can load.
- `POST /api/tasks` with `{"repoId": 3, "body": "…", "title": "…", "agent": "task", "browser": false, "openPullRequest": false, "skills": ["name"]}` creates a task and starts its first agent, and answers 202 with the task. Only `repoId` and `body` are needed: `title` defaults to the description's first line and `agent` to `task`, a general agent. `browser: true` gives the agent the browser image (Playwright with Chromium). `model` is an optional model id from `GET /api/models?usable=1`; it replaces the agent's own model for the run (an id no connection offers is refused with 400). `openPullRequest: true` makes Workshop open a pull request for the task's branch (default `false`). `skills` is an optional list of names from `GET /api/tasks`: every run on the task gets those skills under `.claude/skills/<name>/`, and the task shows them as `skills`. An unknown name is refused with 400, listing the available skills.
- `GET /api/tasks/:id` returns the task with every run on it, oldest first.
- `POST /api/tasks/:id/runs` with `{"agent": "implement", "prompt": "…", "browser": false, "model": "claude-opus-5-5"}` starts another agent on the task and answers 202 with the run. `prompt` is optional: use it to answer the last agent's questions or say what to do next.
- `PUT /api/tasks/:id/closed` with `{"closed": true}` closes the task, and `false` reopens it. A closed task can't start agents. Closing is refused with 409 while an agent is working on it.
- `PUT /api/tasks/:id/open-pull-request` with `{"openPullRequest": true}` turns the task's pull request on or off, and answers with the task. It works on closed tasks too.

```sh
curl -X PUT -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"openPullRequest": true}' http://localhost:3000/api/tasks/4/open-pull-request
```

A task has `openPullRequest` and `pullRequestUrl` (the pull request Workshop opened, or `null`).

How it works:

- **Agents start now, or wait in the queue.** Like launching a ticket, a task run ignores the operation mode and hours. The chosen agent's model and limits (Agents page), the Claude allowance, the API cap and a free agent host still apply. When the only reasons it can't start are ones that clear by themselves (every host busy or outside its schedule, a subscription's allowance or your limits, an API key's daily cap, GitHub's rate limit), the answer is still 202, with `status: "queued"` and a `queueReason` such as `Every agent host is busy or offline`; `POST /api/tasks` then stores the task with its queued run (`latest.status` is `queued`). Queued runs start oldest first, ahead of ticket work, as soon as they can. A queued run counts as the task's active run, so there's one queued or active run per task. Cancel it with `POST /api/runs/:id/stop`; closing the task cancels it too (a working agent still refuses the close with 409). Everything else still refuses with 409 and the reason, for example `Can't start the agent yet: Choose a model for Task on the Agents page.`: no model for the agent, no connection that offers it, no agent hosts at all, a closed task, or an agent already active or queued; `POST /api/tasks` then stores nothing. When the subscription's usage reading is stale, Workshop reads it first, so the request may take a few seconds longer (up to two minutes for each agent host it tries, if Claude is slow to answer). Disabled repositories can be used too.
- **Each run sees what came before.** Every run is a new Claude session. Its prompt holds the task's description, then each earlier run's instructions and report (oldest first, up to about 60,000 characters, keeping the newest), then this run's instructions.
- **Agents share one branch**, `workshop/task-<id>-<title>`, made from the default branch for the first run. Workshop pushes it after a run when it has commits ahead of the base, and, with `openPullRequest` on, opens or updates a pull request for it. The Code reviewer pushes nothing. The task's `branchUrl` links to the branch once it's been pushed. Closing a task keeps the branch: merge or delete it on GitHub.
- **The pull request** is opened, or its body updated, after a run that pushes new commits while `openPullRequest` is on. Its title is the task title; its body is the run's summary and tests, and a link back to the task when `WORKSHOP_PUBLIC_URL` is set. Turning the option on doesn't open one for commits already pushed: it opens after the next run that pushes commits. Workshop adds no labels, requests no reviews and never merges it; the ticket sync ignores it. If you close or merge it, the next push opens a new one. Closing the task leaves it open. If the pull request can't be opened (a permission error, for example), the run still succeeds and logs a warning.
- **Every run's outcome is kept** in its `result`: `outcome` (`done`, `needs_info` or `failed`), `summary` (the agent's report in Markdown, with the answer when the task asked a question), `questions`, `tests` and the Code reviewer's `findings`. A `failed` outcome pushes any commits, then ends the run `failed`. Task runs are kept past the retention period in Settings; only their logs are removed.
- **Ticket batches.** An agent planning tickets writes one JSON file per ticket to `.workshop-tickets/` at the root of its checkout: `{"id", "title", "body", "deps", "labels"}`. `id` defaults to the file name without `.json`, `deps` lists batch ids or existing issues (`#123`), `labels` is optional. When the run ends, Workshop reads the folder (only `.json` files directly in it; at most 200 files, 64 KB each, 4 MB in all), validates it and stores it, and never pushes the folder. The run's `batch` holds `tickets` (in load order when valid, otherwise in file-name order), `errors` (empty means valid) and `load` (state per ticket id: `number`, `url`, `linked`, `released`), `status` (`idle`, `loading`, `loaded` or `failed`), `error` (why the last load stopped) and `waitingUntil` (epoch ms, set while the load waits out GitHub's limits). A bad batch never fails the run; it is stored with its errors. `batch` is null when the agent left no folder.
- **Loading a batch** needs a write token: `curl -X POST -H "Authorization: Bearer $TOKEN" $WORKSHOP/api/tasks/12/runs/<runId>/tickets`. It returns 202 with the run and loads in the background, in the stored order. Per ticket, Workshop creates the issue with `workshop/skip` and its labels, adds a "blocked by" link for each dep (the new issue for a batch id, the issue itself for `#N`), then removes `workshop/skip`, so the sync never works on a ticket before its links exist. Every step is recorded: after a restart the load carries on where it stopped, and calling the route again after `failed` resumes it, without opening duplicates. Writes are held to about 450 an hour and 70 a minute, and GitHub's own 403 and 429 limits are waited out using `retry-after` or `x-ratelimit-reset`. Progress is published on the `tasks` topic. Refused: 404 for an unknown task or a run from another task, 409 while the run is still going, the batch is loading, or it is loaded, and 400 when the run left no batch or the batch has errors.
- **Tasks have no media store**, so screenshots an agent takes on a task are not kept.
- **The description and instructions are stored** and readable with read-only tokens. Don't put long-lived secrets in them. The agent already has a read-only token for this instance (see [Agents on tasks](#agents-on-tasks)), so there's no need to paste one.

Task runs also appear in `GET /api/runs` and under `running` in `/api/overview`; queued ones are under `queuedRuns` there, oldest first, with `status: "queued"` and a `queueReason` (null on other runs). On a task run's `RunView`, `ticketId`, `ticket`, `ticketTitle` and `ticketUrl` are null; `repo` names the repository, `task` holds the task's id and title, and `prompt`, `result` and `batch` hold the run's instructions, outcome and ticket batch. All three are null for ticket runs. `browser` says whether the run got the browser image (always `false` for ticket runs). `modelChoice` is the model chosen when the run was started (null: the agent's own, always so for ticket runs). `GET /api/models?usable=1` lists the models of connections that aren't paused, best first.
## Dependencies

`GET /api/dependencies` returns one graph per enabled repository, including repositories with no links. `edges` lists every "blocked by" link Workshop has seen whose waiting ticket is in that repository, open and closed: `blocker` must finish before `ticket`, both as node refs (`#12`, or `other/repo#5` for another repository). `nodes` has both ends of every edge. A node that is a Workshop ticket, in any enabled repository, carries its `ticket` view and current state; any other blocker has `ticket: null` and the state GitHub gave when Workshop last read the link. Links made before Workshop stored them fill in over a few syncs, and a link removed on GitHub may stay until its ticket is next read.

## Checking now

`POST /api/sync` syncs tickets from GitHub now, or right after the sync that's already running.

`POST /api/refresh` runs the checks Workshop's timer runs, without waiting for the next poll: it syncs tickets from GitHub, re-reads the usage of every Claude subscription that is over your limits or hasn't been checked in the last 10 minutes (even one whose last check failed), and starts agents in every free slot that a ready ticket fits. It waits for its sync, then up to about 2.5 minutes from the request for those usage checks, then starts or resumes what they made ready too. A usage limit Claude reported mid-run still waits for its reset time. A Refresh asked for while one is running joins it.

Both answer 202 at once with the sync progress record. Before #147 they answered `{ "ok": true }`; a script that checks `ok` needs updating. Follow the work with `GET /api/sync`, which returns the same record:

| Field | Meaning |
|---|---|
| `state` | `idle`; `requested` (received, about to start); `waiting` (queued behind the sync pass that's running); `running` |
| `kind` | `sync` (Sync now, or a settings change), `refresh`, or `scheduled` (the timer) |
| `phase` | `sync`, then for a refresh `usage` and `allocate` (starting work); `null` when idle |
| `repo` | The repository being synced |
| `done`, `total` | In `sync`: repositories synced and due. In `usage`: Claude usage checks finished and started |
| `requestedAt`, `lastFinishedAt` | Epoch milliseconds |
| `lastError` | Why repositories failed to sync in the last pass, or `null` |

The record lives in memory, so after a restart `lastFinishedAt` is `null` until the first sync. Every change publishes the `sync` topic on `GET /api/events`. A timer check with no repository due doesn't change it.

## Pausing a run

`POST /api/runs/:id/pause` asks a starting or running agent to stop at its next turn boundary, once every tool call it started has returned (or after 10 minutes, if one stays open). It then waits as `paused` with `pauseReason: "manual"`, and its host slot goes to the next ticket in the queue. Until it stops, the run shows `pauseRequested: true`. A manual pause never resumes by itself. On a run already paused for usage it makes the pause manual, so the run stays paused after the limit resets. It answers with the run; 409 for a run that is queued (cancel it instead), publishing or has ended.

`POST /api/runs/:id/resume` continues a run you paused, in the same Claude session and workspace. Like launching, it ignores the operation mode and hours, but it needs a free slot on the run's own host and, for subscription runs, enough Claude allowance; otherwise you get 409 with the reason, and can try again later. On a run that hasn't stopped yet, it cancels the pause. If the run's Claude subscription is paused, it moves to the next subscription that offers its model; with none, you get 409. A run moving off a paused subscription on its own shows `pauseReason: "connection"`. The first step after resuming re-reads the whole conversation (the prompt cache has expired by then), which costs roughly the size of the conversation once. Comments added to the ticket while it was paused aren't seen.

## Pushing a ticket

`POST /api/tickets/:id/push` with `{"scope": "stage"}` or `{"scope": "lifecycle"}` lets one ticket keep moving whatever the operation mode, so you can leave Workshop paused and still push chosen tickets. It answers with the ticket, whose `push` field shows the scope.

- **`stage`** runs the ticket's next step (classify, design, design review, implement, build, code review, or merge) and stops once the stage label changes.
- **`lifecycle`** keeps going, stage after stage.

Either push also ends where Workshop would wait for you anyway: your pull request review, a question (`workshop/needs-info`), `workshop/skip`, `workshop/failed`, or the ticket closing. A push only lifts the mode gate: dependencies, model settings, the Claude allowance, the API cap, free agent hosts and one agent per ticket still apply, and pushed tickets go to the front of the queue. An approved pull request is merged while Workshop is paused only if its ticket was pushed.

`DELETE /api/tickets/:id/push` cancels a push. It doesn't stop an agent that's already running (use `POST /api/runs/:id/stop` for that).

`PUT /api/tickets/:id/nominated` with `{"nominated": true}` or `false` adds or removes the `workshop/nominated` label on a ticket in a repository that only works on nominated tickets. It answers with the ticket; 409 if the repository works on its whole backlog.

Tickets carry `kind` (`issue`, or `pr` for a pull request from someone else that you approved), `headRepo` (the fork's full name; null for a branch in the same repository or an issue) and `approvedSha` (the commit you approved). `approvedBy` is the GitHub reviewer who approved it, and `approvedInWorkshop` is true when you approved it in Workshop instead. Workshop tracks `pr` tickets at the merge step but doesn't merge them yet. `pipelineShape` (`staged` or `build`) is how the ticket is built, fixed from its repository's **Pipeline shape** setting when the Classifier accepted it; a `build` ticket's stage is `build` (instead of `design`, `design-review` and `implement`) before `code-review`. Tickets classified before the setting existed read as `staged`, and it's null until classification.

`GET /api/repos/:id/pull-requests` lists the repository's open pull requests from other people (a fork, or a branch that isn't Workshop's own, `workshop/…`), read live from GitHub and newest first. Each has `number`, `title`, `url`, `author`, `headRepo` (null for a branch in the repository), `headRef`, `headSha`, `draft`, and, while its current head is approved, `ticketId`, `approvedInWorkshop` (true for a Workshop approval, false for a GitHub review; null when not approved) and `approvedBy`. Nothing is stored for the unapproved ones. 404 for an unknown repository, 502 when GitHub can't be read.

`POST /api/repos/:id/pull-requests/:number/approve` with `{"sha": "<head commit>"}` approves that pull request at the commit you saw: Workshop stores a `pr` ticket, adds `workshop/stage:merge` and answers with the ticket. **Session only:** an API token gets 403, because it must not approve code. 409 when the pull request is closed, merged or a draft, is Workshop's own, came from a deleted fork, the repository is off, or its head isn't `sha` any more; 400 for a missing `sha`; 404 for an unknown pull request. Approving the same commit again changes nothing. A push to the pull request ends the approval. Without GitHub approval the label edit may fail with 502; the approval is kept and the next sync adds the label.

`POST /api/repos/:id/pull-requests/:number/unapprove` withdraws an approval made in Workshop and takes Workshop's labels off the pull request; it answers `{"ok": true}`. 404 when Workshop isn't following it, 409 for an approval made on GitHub (request changes there) or while an agent works on it. A write token may call it, since it never merges code.

`PUT /api/tickets/:id/dismissed` with `{"dismissed": true}` or `false` hides a ticket from **Needs you** on the dashboard, or brings it back. `/api/overview` lists dismissed tickets under `dismissed`. Tasks that need you are under `needsYouTasks`: every open task whose latest agent has finished, however it ended. They can't be dismissed; start another agent on the task or close it. A dismissed ticket comes back by itself when the reason it needs you changes: a new question, a new failure stop or a new pull request to review (anything that starts a new run). It also comes back if cleanup removes the ticket's latest run after the retention period. Nothing changes on GitHub. It answers with the ticket; 400 if `dismissed` isn't a boolean, 409 when dismissing a ticket that isn't waiting on you.

`PUT /api/tickets/:id/prioritised` with `{"prioritised": true}` or `false` puts a ticket ahead of every ticket you haven't prioritised, for its whole lifecycle, or removes that. Unlike a push, it only changes the order: Workshop's mode and hours and every other gate still apply. It stays set through questions and your reviews, and is cleared when the ticket closes. Between prioritised tickets the usual order decides (repository priority, step, ticket order); pushed tickets still go first. `/api/overview` marks them with `prioritised` in `queue`. Open tickets a prioritised ticket depends on, directly or through others, go first too without being marked: each ticket's `dependsOn` lists what it waits for and `prioritisedFor` the prioritised tickets it goes first for (both `{ ref, ticketId }`, with `ticketId` null for tickets Workshop doesn't track), and queue items carry `prioritisedFor` as refs. It answers with the ticket; 400 if `prioritised` isn't a boolean, 404 for a ticket you couldn't push either, and 409 when prioritising a closed ticket or one that isn't nominated in a nominated-only repository. Removing priority always works.

`PUT /api/tickets/:id/bypass-limits` with `{"bypassLimits": true}` or `false` lets a ticket's agents start, run and resume past your 5-hour and weekly subscription limits for its whole lifecycle, or removes that. Limits Claude reports still apply, as do the need for a fresh usage reading, the API daily cap, Workshop's mode and hours and the queue order. It's cleared when the ticket closes. `/api/overview` marks these tickets with `bypassLimits` in `queue`. It answers with the ticket; 400 if `bypassLimits` isn't a boolean, 404 for a ticket you couldn't push either, and 409 when setting it on a closed ticket or one that isn't nominated in a nominated-only repository. Removing it always works.

A push is refused with 409 and the reason when the ticket is closed, failed, skipped, waiting on a question or waiting for your review, or (for `stage`) already has an agent working on that stage. A ticket that doesn't exist, belongs to a disabled repository or was opened by someone outside the author allowlist is 404, and a missing or invalid scope is 400.

## Run progress

`GET /api/runs/{id}` includes the limits the agent's session started with: `maxTurns` and `timeoutMin` (minutes), plus `stepStartedAt`, when the current step's container started. The time limit counts from `stepStartedAt`, and both limits start again when a paused run resumes. They're null for runs from before Workshop recorded them. `continuations` counts how many times the session was continued after reaching its turn or time limit (at most 2).

## Agent instructions

Each agent is listed once, with the pipeline shapes that run it in `shapes` (`staged`, `build`; empty for the Task agent). The Classifier, Code reviewer and Merge run in both and have a description and instructions for each: the staged ones in the agent's own fields (`description`, `prompt`, `defaultPrompt`, `customised`, `defaultBefore`, `defaultUnknown`) and the build ones in the same fields under `build`, which is null for every other agent. Model, effort, billing and limits apply to both. A ticket's runs use the instructions for the ticket's shape; the Classifier on a new ticket, a task and an outside pull request use the repository's.

To change or accept the build ones, send `"shape": "build"` with `PUT /api/agents/:name` or `POST /api/agents/:name/accept-default`; without `shape`, both act on the agent's own fields. A shape the agent doesn't run in is a 400. The `prompt-default` alert about build instructions has the ref `<name>:build`.

`GET /api/agents` marks customised instructions whose base has moved on: `defaultBefore` holds the default they were customised from when it differs from today's `defaultPrompt`, and `defaultUnknown` is true for instructions customised before Workshop recorded that. Changing the instructions through `PUT /api/agents/:name` records today's default as the new base. `POST /api/agents/:name/accept-default` records it without changing the instructions, which clears both; it answers with the agent, or 404 for an unknown one.

`GET /api/agents` also reports what each agent's instructions and limits were last reviewed for: `reviewedModel` and `reviewedClaudeCode` (null until the agent's first Claude run records them), `claudeCode` (the Claude Code version its latest run used, from the session's init event) and `drift`, which lists `model` and/or `claudeCode` when the configured model or that version differs from the reviewed one. The first Claude run records both values. When a later run uses a different model or version, Workshop raises one `agent-drift` warning (ref = the agent's name) per distinct drift. It clears when a run matches the reviewed values again or on review. Codex runs report no Claude Code version and are never checked. `POST /api/agents/:name/mark-reviewed` records the configured model and the latest run's Claude Code version as reviewed and acknowledges the alert; it answers with the agent, or 404 for an unknown one.

## Media

`GET /api/tickets/{id}` returns a ticket (open or closed), every agent run on it oldest first, and its media, which is what the ticket lifecycle page shows. Finished runs are removed after the retention period in Settings.

Each ticket has a temporary store of images: screenshots agents added, and images copied from the issue. `GET /api/tickets/{id}/media` lists them; `GET /api/tickets/{id}/media/{name}` returns one file with its own `Content-Type`. Both need a token or session. The store is deleted when the ticket finishes (merged, pull request closed, issue closed or declined) and after 30 days without changes.

## Errors

Errors are JSON, `{ "error": "readable message" }`, with the usual status: 400 for a bad request, 401 for a missing, wrong or revoked token, 403 for a read-only token, 404 for something that doesn't exist, 409 when Workshop can't do it right now.
