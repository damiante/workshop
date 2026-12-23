# server/AGENTS.md

The Workshop server: TypeScript run directly by Node 24 (`node src/index.ts`), Express 5, SQLite through `node:sqlite`. One process holds the API, sign-in, the scheduler and the run supervisor.

## Map

| Path | What it does |
|---|---|
| `src/index.ts` | Boot: config, crypto key check, DB migrations, seeds agents, starts HTTP and the scheduler, exits cleanly on SIGTERM |
| `src/config.ts` | Environment variables (fails fast on missing or weak ones) |
| `src/db.ts` | `initDb()`, append-only `MIGRATIONS`, `one`/`all`/`run` helpers |
| `src/crypto.ts` | AES-256-GCM `seal`/`unseal` for stored secrets, TOTP, constant-time compare |
| `src/settings.ts` | Operating settings (one JSON row) plus a key/value store |
| `src/api-types.ts` | Types shared with the client. **No runtime imports.** |
| `src/events.ts` | Topic bus plus SSE helper. `publish('runs')` makes browsers refetch run views. An agent's activity text alone publishes `activity`, which only the views showing it listen to. SSE streams send a visible `ping` event every 15 s |
| `src/alerts.ts` | `raiseAlert` (de-duplicated by kind and ref), `updateAlert` (the same, but rewrites an open alert's message, for a problem that repeats) and `clearAlert` |
| `src/agents.ts` | Agent-class settings, instructions per pipeline shape, defaults, suggested models, the model and Claude Code drift check |
| `src/tickets.ts` | Ticket and repo rows, views, `editLabels` (remote first, then local mirror), and the outside pull request rows (`storeOutsidePull`, `dropOutsidePull`, shared by the sync and the approve routes) |
| `src/runs.ts` | Run rows and views, run log files (`DATA_DIR/runs/<id>.jsonl`), live activity |
| `src/skills.ts` | The skills Workshop ships (`skills/`): listing and the files to write into a run |
| `src/tasks.ts` | Task rows and views, create, close and reopen |
| `src/run-stats.ts` | Per-run figures worked out as it goes: turns over every session, and the ticket branch's diff against the default branch after the run's push |
| `src/ticket-totals.ts` | One line per ticket agents have worked on, finished ones included: what its runs added up to and its final diff (`GET /ticket-totals`) |
| `src/spend.ts` | Lifetime spend ledger: one row per claude invocation, kept past run cleanup. A session that ends without a result (killed at a limit, paused, out of memory) is recorded from the responses counted on the way: exact input, estimated output, cost at the model's average price (`estimateCost`). New dimensions are recorded in `recordSpend`, filled in `backfillSpend`, and grouped through `DIMENSIONS` |
| `src/projection.ts` | Pure projections for the Usage page: when a subscription window reaches a limit, when API spend reaches the daily limit, month-end totals |
| `src/backfill-spend.ts` | CLI: fill in spend ledger dimensions and missing rows, optionally from an old database copy |
| `src/allowance.ts` | Usage readings and limit blocks per Claude connection, API billing caps and spend per connection, the burndown per connection (cached), and closed weeks (`closeWeeks`, `burndown_weeks`) |
| `src/burndown.ts` | Pure weekly burndown (#142): learns rates from readings (`learnRates`), the ceiling (`burndownCeiling`), the weekly margin (`nextMargin`) and its constants |
| `src/start-limit.ts` | Pure automatic 5-hour start limit (#257): points per agent-hour from readings (`pointsPerAgentHour`), hours an agent has left (`hoursLeft`), the limit (`startLimit`) and its constants, and where the newest agents give way and resume (#260: `giveWayLimit`, `resumeLimit`) |
| `src/workflow/` | Pure logic: `labels.ts` (state machine `nextStep`), `transitions.ts` (`planTransition`, and the code review's routing `stageForRework` and formatters), `prompts.ts` (defaults, protocol, task prompt), `schemas.ts` (result schemas and validation) |
| `src/scheduler/gates.ts` | Pure launch gates: hours and time zone, allowance, API cap, host choice, priority |
| `src/scheduler/loop.ts` | Two serialised passes: allocation (re-attach, settle hand pushes, resume paused runs, the queue, fill every free slot, usage probe, clock topics) runs on every `kick()`; sync (GitHub sync, API merges, then allocation) runs on the 60-second tick, which also checks hosts and cleans up. Keeps the in-memory `sync` progress record (`syncProgress`) for scheduled syncs, Sync now and Refresh |
| `src/media.ts` | The per-ticket media store (`DATA_DIR/media/<ticket id>/` plus the `media` table): downloads issue images, copies agent screenshots back, delivers the folder to runs, deletes it on finish and in the 30-day sweep |
| `src/workflow/media.ts` | Pure media rules: allowed hosts, image sniffing, name and size checks, link rewriting, the PR's Screenshots line |
| `src/scheduler/runner.ts` | Run lifecycle (`launch`, `drive`, `resume`, `fail`, `stopRun`) |
| `src/scheduler/host-network.ts` | Whether each host's containers reach the network: a short `curl` container (agent image, entrypoint overridden) to GitHub and the Claude API, every 10 minutes or every 2 while failing, run in the background from the host check; `networkDown` marks a host unhealthy at once after a run failed there for want of the network |
| `src/scheduler/sync.ts` | Pull changed tickets; check pull requests waiting for review; import outside pull requests you approved |
| `src/scheduler/merge.ts` | API-first merging, closed and merged pull requests, pushing to the default branch |
| `src/scheduler/raise.ts` | Opening tickets agents ask for: duplicate checks, `storeCreated`, the raise-rate alert, and the code review's follow-ups after a push to the default branch |
| `src/providers/` | `types.ts` (interfaces), `index.ts` (connections, encrypted secrets, cached instances), and `github/`, `docker/`, `anthropic/` |
| `src/http/` | `auth.ts` (password + TOTP, sessions, API-token check, lockout, Origin check), `api.ts`, `connections.ts`, `util.ts` |
| `src/http/tokens.ts` | Create, list and revoke API tokens (session only; optional expiry; expired rows are swept after 24 hours), and the token each task run's agent gets (`issueRunToken`, `revokeRunToken`) |
| `src/http/openapi.ts` | Hand-written OpenAPI document served at `/api/openapi.json` |

## Run lifecycle

`runs.status`: a task run that can't start yet waits as `queued` (a free host slot or a resetting limit; `queue_reason`): `loop.startQueuedRuns`, at the top of `allocate`, starts queued runs oldest first ahead of tickets, through `taskGate` again. It counts as active for `runs_one_active_per_task` but isn't in `RUNNING_SQL`, so it holds no slot and `reattachRuns` ignores it. Otherwise `starting` (prepare container) → `running` (claude) → `publishing` (push and ticket updates) → `succeeded`. It can also end `failed`, `cancelled` or `lost`, or wait in `paused` for a usage limit to reset, for usage to drop under its subscription's limits, for older agents to finish, for you to resume it, or for a move off a paused subscription (`pause_reason`: `limit`, `threshold`, `throttle`, `manual`, `connection`; `loop.resumePaused` does the move, or cancels the run so the stage starts again when nothing can take it). `pause_requested_at` is a pending pause you asked for: `runAgent` stops at the next turn boundary, and a manual pause never resumes by itself (`resumeNow` does that).

- `status`, `step` and `container_id` are written before each container starts. `drive(runId)` can therefore pick up any active run after a restart or a lost host, and `loop.reattachRuns` does exactly that. Keep every step re-entrant:
  - `prepare` and `publish` may simply run again;
  - a vanished `run` container is a failure;
  - re-attaching skips log lines already stored for that container (`linesFrom`).
- Once the agent has printed a `result` and the latest `system` / `background_tasks_changed` event lists no tasks (or none was ever sent), `runAgent` stops the run container after `RESULT_GRACE_MS` (5 s) if it's still up: `claude -p` can linger after its result. The run carries on as finished (exit 137 with a result is not a failure). While a task is listed, nothing is stopped: the agent may still send a later result, and the latest one wins. The agent image also turns off background work (`agent/entrypoint.sh`), so a task should rarely be listed.
- The 5-hour window has two limits: launches stop at `limits.fiveHour`, running agents at `limits.fiveHourStop` (`stopLimits` in gates.ts). A `threshold` pause resumes only under the launch limits, so it can't pause again at once; other pauses resume up to the stop limits (`continueBlock`). Unless you set it, `allowanceOf` works out `limits.fiveHour` from the agents running (`autoStart`, `start-limit.ts`), so it moves with every launch: anything that needs one 5-hour figure for a whole window uses `fiveHourTarget`.
- With that automatic limit, a running agent also pauses (`throttle`) once the older ones on its subscription are expected to need the rest of the window: above `giveWayLimit(stop, agentsAhead(r), perAgent)`. `continueBlock` resumes these oldest first (`resumePaused`'s order matters) under `resumeLimit`: one takes the place of each agent that finishes, up to the pause limit when nothing else runs. While one waits it counts towards the start limit, which can't rise above `runs.held_start_limit`. Keep a resume below the level its agent would give way at, or it pauses again at once.
- With a subscription's weekly burndown on, launches stop at `min(weekly limit, ceiling)`, but work under way ignores the line: running agents pause, and paused runs resume, only on the limits you set and Claude's own (`continueBlock` in the loop). Pausing on the line would rebuild every agent's prompt cache each time the line caught up. The tick also reads every unpaused subscription at least hourly (`probeIdle`), since the burndown learns your own use from readings taken while no agent runs.
- A host may have `config.schedule` (days, start, end, optional time zone; `hostInSchedule` in gates.ts). `place` skips a host outside it, like one switched off; running and paused runs carry on. The 60-second tick re-checks it, and `ClockState.hosts` publishes `connections` when a window opens or closes.
- A run that frees its slot (it ends, fails, publishes, pauses, waits to publish again or is cancelled) calls `onRunSettled`, which `kick()`s the scheduler so the next job starts within a second instead of at the next 60 s tick. `kick()` runs only the allocation pass, so it never waits for a GitHub sync. A run that only lost contact with its host doesn't, so re-attaching can't loop. A host that comes back, or a connection that tests fine, kicks too.
- The unique index `runs_one_active_per_ticket` enforces one agent per ticket (paused runs included). `launch()` returns null on conflict.
- `publish` merges in commits that appeared on the remote branch and retries the push; on a conflict it saves the work on `<branch>-unmerged-<sha>` (exit 3). The run then succeeds and the ticket moves to `stage:reconcile`, with what was interrupted kept in `tickets.rescue`; the Merge agent merges the rescue branch and `planTransition` finishes the interrupted stage. A conflict during that reconcile run fails it.
- Side effects happen only in `publishRun`, from `planTransition`'s plan. Agents never apply labels.
- The Code reviewer never publishes (no `publish` container, so it's never rescued). Implementation's publish stores its result in `tickets.handoff`; the Code reviewer's run opens the pull request from it, and clears it last. `tickets.rework` holds the automatic rework count and the findings at or above the repository's threshold (`repos.rework_on`) for the current review round. It's written before the label edit and cleared only in the run's last update. It records the handoff's run id, and a rework only counts once a newer handoff exists: a review retried after a partial failure sends the ticket back again instead of using up the round, and one retried after the round is used opens the pull request.
- A temporary GitHub error in `publishRun` (`isTransient`: 5xx, 429, network) keeps the run `publishing` with `publish_retry_at` (after 1, 5, 15, then every 30 minutes), and `reattachRuns` re-drives it when due. Waiting runs don't hold a host slot. `publish_state` freezes the plan, the labels it was made from and the push report, and records finished steps, so a new side effect in `publishRun` must go inside a `step(...)` unless it's idempotent. After 6 hours of failures it goes through `fail()` with a `publish-failed` alert.
- **Tasks** (`src/tasks.ts`, the Tasks page, `/api/tasks`) are virtual tickets: rows in `tasks`, with runs pointing at them through `runs.task_id` (exactly one of `ticket_id` and `task_id` is set; `repo_id` is set on every run, and `prompt` holds a task run's instructions). The owner picks the agent per run from `TASK_AGENTS`, which starts through `loop.startTaskRun` (or `newTask` for the first; `taskGate` applies `agentGate`, the connection choice every ticket candidate goes through, plus GitHub's rate limit and the same `place()` host placement as Start now, and a queued run waits for what `taskGate` says is `queueable`). A task run may carry `model_choice`, which replaces the agent's model in `agentGate` (also when `startQueuedRuns` starts it). `runs_one_active_per_task` allows one active run per task. Each run's `prompt.md` comes from `taskRunPrompt`, with the task's earlier runs and their stored `result`s as history, and `system.md` uses `taskProtocolText`. They publish through `publishTask`, which pushes the task's shared branch only when it has commits (`SKIP_EMPTY`; the Code reviewer pushes nothing). They never touch labels, comments, tickets' pull requests or failure counts (a task with `open_pr` set gets one pull request for its branch from `publishTask`, opened or updated after a push with new commits, and Workshop does nothing else with it; the ticket sync skips `workshop/` heads), so anything in the runner that reads `ctx.ticket` must handle null. A task's `skills` (chosen at creation, shipped in `skills/`) are written to `/work/.claude/skills/<name>/` on each fresh run. Cleanup keeps task run rows past retention and removes only their logs.
- A `prepare` that fails with a network error in its output (`hostNetworkProblem`: DNS, route, connection) is the host's fault: the run fails with `countAttempt` false, so the ticket's failure count stays, and `networkDown` makes the host unhealthy (connection status `error`, a `host-network` alert) until its network check passes. The host check treats a host as healthy only when its engine answers **and** its latest network check passed.
- `fail()` increments `tickets.failures` (temporary publish errors never reach it). At `MAX_ATTEMPTS` (2) it adds `workshop/failed` plus a comment. Sync resets the count when you remove the label.

## Invariants: don't break these

- **Every state change a view shows must `publish` its topic.** Clock-driven state goes through `clockTopics` in the scheduler tick. The priority graph (`priorityGraph()`) is cached until the `tickets` or `repos` topic fires, so a write to a ticket's state, `blocked_by` or `prioritised`, or to a repo, that doesn't publish leaves queue order and the Dependencies page stale.
- **No git credentials in the `run` container.** Tokens go only to `prepare` (read) and `publish` (write), through env vars, never onto the volume. `pipeline.test.ts` checks this.
- **Only agents on tasks get a GitHub token, and it can't push.** `runSpec` asks `agentAccess` for one at every container start (`AGENT_PERMISSIONS`: contents stays read-only) and passes it through `privateFiles`, which lands outside the volume. App tokens last an hour, so `keepGitHubAccess` replaces the file while the agent works, and at once after a re-attach. With a personal access token, never hand over `token`, only `taskToken`.
- **A task agent's Workshop token is read-only and lives as long as its session.** `runSpec` issues one per container start (task runs only, and only with `WORKSHOP_PUBLIC_URL` set) and passes it in `WORKSHOP_TOKEN`, never in a file on the volume. `setRun` revokes it on any status but `running`, so change a run's status through `setRun`.
- **Secrets never reach the browser.** `toView()` masks them. Edits with an empty secret field keep the stored value.
- **Exactly one Claude credential per container** (`launchEnv`): with both set, Claude Code would bill the API key.
- **Fail closed on allowance.** No fresh reading means no subscription launch. The one exception is a usage check that keeps failing (`failingCheckBlock`): an idle Workshop only learns its usage from the check, so waiting for it would wait forever. Then one agent at a time may start, judged on the last reading (none at all still means no launch), and its own usage reports bring the readings back. The check (`readAllowance`) runs on hosts that are switched on and not failing their own check, healthy ones first, trying each in turn, and its alert says what it saw on each. Failures in a row keep one alert (`updateAlert` rewrites it in place) that counts them and gives the latest reason, and every failure is logged.
- **Validate at the boundary.** HTTP bodies go through `check`/`int`/`num`; connection forms through `splitValues` against the provider's `fields`; agent results through `parseResult`.
- **Keep the API schema current.** Add every new `apiRouter` route to `openapi.ts` (a test enforces it), and update the schemas it uses when a response gains or loses a field (nothing enforces this for most views). When a change exposes new functionality an API consumer could reasonably use (a script, home automation), put it on `apiRouter` and in the schema, and describe it in `docs/api.md`. API tokens never reach connections or tokens (`sessionOnly`): a setting that only matters in the web UI, or that needs those secrets, can stay there.
- **Untrusted text stays data.** Only issues by allowed authors (Settings, plus the repository's `authors` mode and selected people) are synced, and only their comments (plus Workshop's bot) reach prompts.

## Claude Code integration

- The agent image pins Claude Code (`agent/Dockerfile`, `CLAUDE_CODE_VERSION`). Re-check these flags and fields when bumping it:
  - `-p --output-format stream-json --verbose --json-schema … --dangerously-skip-permissions --permission-prompts none --session-id <run id>`;
  - `--resume` for paused runs; `--append-system-prompt-file`; `--max-turns`; `--max-budget-usd` (API billing).
  - Bumping the version raises an `agent-drift` alert on each agent's next run, until it's marked as reviewed on the Agents page (`checkDrift` in `agents.ts`).
- `CLAUDE_CONFIG_DIR=/work/.claude` keeps the session on the run's volume, so `--resume` works on the same host.
- `readClaudeLine` (in `providers/anthropic/index.ts`) reads:
  - `system/init` (session id, skills, `claude_code_version`);
  - `assistant` (activity text, `error` such as `authentication_failed`, and `tool_use` ids);
  - `user` (`tool_result.tool_use_id`): with the `tool_use` ids, this finds turn boundaries, where a run over its subscription's limits is stopped. Lines with a `parent_tool_use_id` are a subagent's and don't count;
  - `system/api_retry`;
  - `rate_limit_event`: `rate_limit_info.unifiedWindows.{five_hour,seven_day}.utilization` (a fraction) and `resetsAt` (epoch seconds), plus `status` and `isUsingOverage`;
  - `result`: `structured_output`, `is_error`, `subtype`, `usage`, `total_cost_usd`.

  `unifiedWindows` is not in the published SDK types. If it disappears, the allowance gate fails closed. The fallback is reading the documented status-line `rate_limits` from an interactive session in `usage-probe`.
- Don't use `--bare`: it skips the repository's CLAUDE.md/AGENTS.md and subscription sign-in.
- Claude Code refuses to bypass permissions as root, so the image runs as user `agent` (uid 1000).

- `providers/anthropic/claude-models.mjs` runs in the agent image to find a subscription's models (`scheduler/models.ts`). It reads `models[].resolvedModel` from the `initialize` control response, assistant `error` categories (`model_not_found` and others), and `rate_limit_info.{isUsingOverage,rateLimitType,errorCode}`. Re-check those too when bumping the version.

## Docker notes

- Logs are followed **without timestamps**. Docker splits lines over 16 KB and would prefix every fragment, corrupting long stream-json lines. `docker.integration.test.ts` checks a 50 KB line.
- Podman returns 409 when a volume already exists, where Docker reuses it; `createVolume` ignores 409.
- SSH hosts run `docker system dial-stdio` remotely (docker-modem), so they need the `docker` CLI. The host key is pinned on first connect (`config.hostKey`).
- Prompt files reach a created container through `putArchive`, with a small tar writer in `providers/docker/tar.ts`. Names must be under 100 bytes. Contents may be `Buffer`s, and `untar()` reads what `Environment.readArchive()` returns (media is copied back from a never-started container on the run's volume).
- `imageFor` (in `workflow/labels.ts`) picks the image per run: a repository's own image, else the browser image for Implementation and the Code reviewer on `workshop/needs:browser` tickets and for Design and Design adversary when the Classifier set `ui`, else the base image.
- `chooseImage` (in `scheduler/runner.ts`) runs once when a run starts, and its choice is stored in `runs.image`. With no hand-set image, a `.workshop/Dockerfile` on the default branch is built on top of `imageFor`'s choice (`WORKSHOP_BASE` build arg), tagged `workshop-repo-<id>:<hash of files + base image id>`. Any failure falls back to the standard image with a `repo-image` alert. Tickets Workshop's own App opens (Set up agent image) count as allowed authors.
- Image capabilities come from the `workshop.capabilities` label (`imageLabels`), read per run and described to the agent in `system.md`. The `workshop.environment` label's text is added there too.

## Trying the agent image locally

The git steps need no GitHub: a bare repository on the volume can stand in as the remote.

```sh
podman build --target base -t workshop-agent:dev agent
podman volume create wtest
podman run --rm -v wtest:/work --entrypoint bash workshop-agent:dev -c \
  'git init -q --bare -b main /work/remote.git && git clone -q /work/remote.git /tmp/s && cd /tmp/s &&
   git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init && git push -q origin HEAD:main'
podman run --rm -v wtest:/work -e REPO_URL=/work/remote.git -e CLEAN_URL=https://github.com/me/app.git \
  -e BRANCH=workshop/1-test -e BASE_BRANCH=main -e GIT_NAME=bot -e GIT_EMAIL=bot@example.com workshop-agent:dev prepare
podman run --rm -v wtest:/work -e PUSH_URL=/work/remote.git -e BRANCH=workshop/1-test workshop-agent:dev publish
```

`run` and `usage-probe` need `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY`. Without one, they show how a credential failure looks in stream-json.

## Adding a provider

1. Implement the interface from `providers/types.ts` in `providers/<name>/index.ts`, with a `ProviderInfo` describing its form fields. Mark secrets `secret: true`.
2. Register it in `providers/index.ts` (`PROVIDERS` and the matching `*Of()` factory).
3. Teach `describe()` in `http/connections.ts` how to check the connection.
4. Add tests with a fake, like `pipeline.test.ts` does for GitHub and Docker.

## Database

Add a schema change as a **new entry** at the end of `MIGRATIONS` in `db.ts`. Never edit an entry that has shipped. When you merge `main` and it has new entries, yours go after them: databases store only how many entries have run, so inserting one before a shipped entry stops existing installs from starting. `runs` was rebuilt in the tasks migration (#102) to make `ticket_id` nullable and add `task_id`, so a later rebuild must start from that definition (`test/db.test.ts` checks every column survives). Booleans are integers; JSON lives in text columns; times are epoch milliseconds, except `updated_at` and `synced_at`, which mirror GitHub's ISO strings.

## Testing

- `test/workflow.test.ts`, `test/gates.test.ts`: the state machine, transitions, prompts, host schedules (including time zones and DST), allowance.
- `test/pipeline.test.ts`: runner and sync end to end, with `vi.mock` replacing the provider factories (fake Docker host and GitHub).
- `test/models.test.ts`: the models each connection offers, looked up on a fake host.
- `test/api.test.ts`: sign-in, lockout, validation, cross-site refusal (supertest).
- `test/claude-stream.test.ts`: stream-json parsing, using shapes copied from real output.
- `test/docker.integration.test.ts`: real engine, opt-in through `WORKSHOP_TEST_DOCKER_SOCKET`.

`vitest.config.ts` sets the required environment variables, plus a temporary `DATA_DIR`.
