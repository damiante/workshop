# Workshop architecture

Workshop turns GitHub issues into reviewed pull requests while you're away from your desk, using your Claude subscription allowance. It polls the repositories you enable, runs a pipeline of Claude Code agents (`claude -p`) in Docker containers on hosts you enroll, and tracks each ticket's state with `workshop/*` labels on the issue. A web UI shows what's running, what's waiting on you, and lets you manage connections, agents and settings.

The original brief is [requirements.md](requirements.md), with the diagrams [workshop-architecture.drawio.svg](workshop-architecture.drawio.svg) and [ticket-state-transition.drawio.svg](ticket-state-transition.drawio.svg). The ticket lifecycle is described in [workflow.md](workflow.md).

## Components

```
 browser: React SPA ──REST + SSE──► Workshop server (Node 24, one container, SQLite in /data)
                                    API · sign-in · scheduler · run supervisor · providers
                                       │ GitHub REST/GraphQL           │ Docker Engine API (socket | SSH | mTLS)
                                       ▼                               ▼
                                   github.com ◄── git push ── agent host: workshop-agent containers
                                                                prepare → run (claude -p) → publish
                                                                run ──► Anthropic (subscription or API key)
```

- **Server** (`server/`): TypeScript run directly by Node 24 (type stripping, no build step), Express 5, `node:sqlite`. One in-process scheduler loop, one run supervisor, provider adapters.
- **Client** (`client/`): React 19 single-page app built with Vite and served by the server. Live updates arrive over Server-Sent Events.
- **Agent image** (`agent/`): Debian with Node 24, Python 3, a C toolchain, git and Claude Code (pinned), plus a browser variant (Playwright with headless Chromium) that Implementation uses when the ticket is labelled `workshop/needs:browser`. The browser image's `workshop.capabilities` label lists what it can do; the runner reads it per run and reports it to the agent in `system.md`. One entrypoint with four commands: `prepare`, `run`, `publish`, `usage-probe`.

Workshop never calls Anthropic with your subscription token. Only the official Claude Code CLI uses it, inside agent containers. The exception is API keys: Workshop lists models with them to validate them.

## Providers

Every external tool sits behind an interface in `server/src/providers/types.ts`:

| Interface | Job | First implementation |
|---|---|---|
| `TicketSource` | List changed tickets, read comments, edit labels, comment, close, create labels | GitHub Issues |
| `VcsHost` | List repos, create branches, mint short-lived git credentials, open/update/merge pull requests, read reviews | GitHub (via a GitHub App) |
| `Environment` | Run containers, stream logs, wait, inspect, kill, manage volumes | Docker Engine API (dockerode) |
| `ModelProvider` | Models, billing modes, credentials for the agent container | Claude (Claude Code) |

Each provider also publishes a `ProviderInfo` (fields, help text, which are secret). The UI's connection forms and the server's validation are both generated from it. Adding GitLab, Jira or another host type means adding a folder that implements the interface, plus its `ProviderInfo`.

## Decisions and why

These are the places where the build deliberately differs from, or adds to, the requirements.

### The agents act as a GitHub App bot, not as you

GitHub doesn't let you approve or request changes on a pull request you authored. If agents used your token, the "approved → merge" and "changes requested → re-classify" transitions couldn't happen, and GitHub wouldn't notify you about questions "you" asked. Workshop creates its own GitHub App through GitHub's App-manifest flow, which takes two clicks. You review its pull requests natively and get notified when it asks something. The App is public-installable because a private App can only be installed on the account that owns it, which rules out your organisations. Workshop only trusts installations that come back through its own Install link, or that you approve on the Connections page.

### Agents don't hold GitHub credentials or apply labels

Each run is three containers sharing one volume:

1. `prepare`: fetches the repository with a read-only token scoped to that one repository and valid for an hour. The token is never written to the volume. On a branch that already exists, it merges the base branch in, so fixes pushed to the base since the ticket started reach its later runs. The Code reviewer and Design adversary are left out, so they see the change as it was made. A conflicting merge is dropped and left for the Merge agent at merge time.
2. `run`: Claude Code, as a non-root user, with permission prompts skipped. It has **no git credentials**. (An agent on a [task](#tasks-are-virtual-tickets) gets a GitHub token that can't push.)
3. `publish`: copies the agent's commits into a fresh repository, commits anything left uncommitted there and pushes with a write token scoped to that one repository. Nothing the agent left in `.git` (hooks, filters, config) runs while the token is present.

The agent returns a result validated against a JSON schema (`--json-schema`). Workshop then applies every label, comment, branch, pull request and merge itself, through the provider interfaces. This keeps the state machine deterministic: no LLM can forget a label. It also limits what a prompt injection in issue text can do: the agent can't push anywhere or leak a GitHub token. And it keeps prompts provider-agnostic.

### Run state lives in Docker as well as the database

The requirements asked agents to report back when they finish. Workshop instead follows each container's log stream and waits on it. Containers carry the labels `workshop.run`, `workshop.ticket` (or `workshop.task`, `owner/repo task <id>`, for a task run), `workshop.agent`, `workshop.step` and `workshop.instance`. A run's status, step and container id are stored. If Workshop restarts or loses contact with a host, the agent keeps working; Workshop re-attaches later and skips the log lines it already has. Hosts never need to reach Workshop.

One agent per ticket, and per task, is enforced by unique indexes over active runs (`runs_one_active_per_ticket`, `runs_one_active_per_task`).

### Reading the 5-hour and weekly allowance

Claude Code reports both windows in every `rate_limit_event` of a headless run, as `rate_limit_info.unifiedWindows.{five_hour,seven_day}.utilization` (a fraction) and `resetsAt` (epoch seconds). This was verified with Claude Code 2.1.289 and 2.1.296 in October 2026.

- Every agent run refreshes the reading for free.
- When no reading is newer than 10 minutes and a launch is waiting, Workshop runs `usage-probe`. That's a one-turn `claude -p` with a replaced system prompt and no tools: about 700 input tokens on Haiku.
- If Claude reports `rejected` or paid overage during a run, launches on that connection stop until the reset time. **Check connection** ends that wait early, for launches and for the runs the limit paused, when its new reading reports the weekly window and is within your limits (with an automatic 5-hour start limit, the pause limit counts for the 5-hour window; launches are still held by the start limit): a usage reset you redeemed makes the old time wrong. The timer's checks and **Refresh** leave it alone.
- The 5-hour window has two limits (#250). Launches stop at `limits.fiveHour`; agents already running carry on until `limits.fiveHourStop`. The gap lets most of them finish, because a pause usually outlasts the prompt cache and the agent then re-reads its whole conversation. The weekly window has one limit for both.
- By default `limits.fiveHour` isn't a setting but `fiveHourStop` less what the agents running, and the next one, are expected to use (#257, `start-limit.ts`; the reasoning is in [its design](../workshop/257-feature-adjust-5-hour-start-limit-age-ba.md)). The count is read for each launch, so launches taper off as usage nears the pause limit. What an agent uses is learned from the stored readings and from how long recent runs took.
- With that automatic limit, the newest agents pause before the pause limit is reached (#260, [design](../workshop/260-feature-even-more-handling-for-5-hour-th.md)). An agent gives way (`pause_reason = 'throttle'`) once the older ones alone are expected to need the rest of the window, so the ones closest to done, and dearest to resume, get to finish. Paused ones resume oldest first, one for each agent that finishes, and one always works while usage is under the pause limit. While any waits, it counts as running and the start limit doesn't rise, so no new ticket takes the room.
- A subscription run that goes over its subscription's 5-hour pause limit or weekly limit is stopped at its next turn boundary, once every tool call it started has returned (or after 10 minutes, if a subagent keeps one open). It waits as `paused` and resumes in the same session when usage is back under the limits new agents start under: after the window resets, or as soon as you raise them. Resuming nearer the pause limit would soon pause it again. Runs paused for another reason (by you, or for a move) resume up to the pause limit.
- **Pause** on the run page does the same on demand: the agent stops at its next turn boundary and waits as `paused` (`pause_reason = 'manual'`), freeing its host slot for the queue. The request is stored (`runs.pause_requested_at`), so it survives a restart. A manual pause never resumes by itself; **Resume** continues the session on the same host if it has a free slot and the allowance allows. The first step after resuming re-reads the whole conversation, because the prompt cache has expired by then. A paused segment's cost isn't recorded (it prints no result), which undercounts API-billed runs you pause.
- If no reading is available, Workshop fails closed: nothing starts on the subscription and an alert explains why.
- Some accounts answer the probe without any `unifiedWindows`. Workshop then records the reading as unknown (both windows null), so launches go ahead and only a `rejected` limit stops them. The top bar shows "Usage unknown" with the tokens that connection's runs used in the last 5 hours and 7 days, taken from the spend ledger.
- Claude connections are kept in your order (`connections.position`, set with Move up and Move down on the Connections page). A subscription agent uses the first subscription in that order that nothing holds back. If that one is still being checked, it waits for the result, unless its last check failed, so a broken token doesn't stall the others. When every subscription is held back, the queue shows the first one's reason. An agent's settings name only a model and a billing, never a connection: a subscription agent runs on the first subscription in your order that offers its model and that nothing holds back, and an API-billed agent on the first connection in your order with an API key that offers it. Reorder the connections and the next launch follows the new order; remove one and its agents move to the next with nothing to repair. A paused run resumes on the subscription it started on, unless that subscription is paused.
- **Pause** on a Claude connection (`connections.paused`) keeps its settings but takes it out of that order. It manages subscriptions only: API-billed agents still use the connection's key.
  - A running subscription agent on it stops at its next turn boundary (`pause_reason = 'connection'`). The next tick moves it to the subscription the queue would pick for its model, and it resumes the same Claude session on the same host with that account's token. The session is a file on the run's volume and `--resume` sends the whole conversation again, so it doesn't depend on the account. Resuming the connection before then cancels the move.
  - Runs already paused (usage limit or thresholds) move on the tick too; a run you paused moves when you resume it. A subscription that's only over your limits still takes the run, which waits there.
  - With no other unpaused subscription offering the model, the run is cancelled without counting a failure or changing labels, so the queue starts the stage again once a subscription can run it. A run you paused stays paused, and Resume says why.
  - Safety net: until a moved session reaches its first turn boundary (`runs.switched_from`), a failure is treated the same way, cancelled and started again instead of failed.
- Every ledger row records the connection it was billed to (`spend.connection_id`, plus its name at the time so the row still makes sense if the connection is removed). Settings totals spend per connection and credential (subscription or API key), so you can check it against the account on Anthropic's side.

The plan originally used the status-line JSON from an interactive session driven in a pseudo-terminal, because headless output didn't report usage until recently. Setup tokens from `claude setup-token` can't read the `/api/oauth/usage` endpoint (it needs `user:profile`) and that endpoint is undocumented, so it isn't used. `unifiedWindows` isn't in the Agent SDK's published types yet. If it disappears, the status-line approach is the fallback, and it fits in `usage-probe` without changing the server.

### Finding out which models a connection offers

Each AI model connection keeps its own list (`connections.models`), because two subscriptions with one provider can be on different plans. `scheduler/models.ts` looks it up when a connection is added, edited or checked, and once a day for connections that aren't paused (an hour after a failure). Until the first look-up works, the built-in `KNOWN_MODELS` is assumed. A changed token or key clears the list.

- **API key:** Anthropic's model list. It is kept apart from the subscription's when a connection has both, so an API-billed agent and a subscription agent each see what they can use.
- **Claude subscription:** a step on an agent host tries each model with the usage check's one-word turn (about 700 input tokens each), Haiku first: if Haiku fails, the problem isn't the model and the old list stays. Asking Claude Code isn't enough. Its `initialize` answer lists models, but a token from `claude setup-token` can't read the account's profile, so that list is the one built into its version (checked with 2.1.296 in December 2026). The models tried are that list, `KNOWN_MODELS`, and those found last time.
- **Codex:** `model/list` from `codex app-server`, which answers for the signed-in account.

A model the plan only answers for as paid extra usage is left out. Trying it costs a fraction of a cent, so the daily look-up skips it and only **Check connection** tries it again. A model that is overloaded or over its own limit that moment keeps its place. Names come from the id (`modelLabel`), so a model reads the same whichever connection found it.

A brand-new model turns up once the agent image's Claude Code lists it (bump `CLAUDE_CODE_VERSION`), or once it is in `KNOWN_MODELS`. Before that, add it under **Extra model IDs**, which are offered without being tried.

### Merges usually need no LLM

An approved, cleanly mergeable pull request is squash-merged through the API, and the ticket is closed. If GitHub reports the branch behind the base, Workshop uses GitHub's "update branch" (also no LLM). Only real conflicts launch the Merge agent. A pull request known to conflict isn't checked again on each pass while it waits for the Merge agent (the review sync still notices it being merged or closed), and the review sync doesn't overwrite that status; the Merge agent clears it when it finishes, so the next pass checks again. No merge checks run while GitHub's rate limit is used up. If new commits dismiss your approval, the ticket goes back to waiting for your review.

### Tasks are virtual tickets

You sometimes want an agent for something that isn't a ticket, the way you'd use Claude Code in a terminal: say, an error in Workshop itself while you're away from your desk, or a question about how something works. A task is a row in `tasks` (repository, title, description, branch, closed time) that you work through by hand: you pick the agent for each run (a general Task agent, Design, Design adversary, Implementation, Build or the Code reviewer) and add instructions. Its runs are rows in `runs` with `task_id` instead of `ticket_id`, so host slots, the allowance, pause and resume, re-attaching after a restart, the run view and spend tracking all work unchanged. One agent works on a task at a time.

Every run is a fresh Claude session. Its prompt holds the task, then each earlier run's instructions and stored result (the report, questions, tests and findings), so a different agent can follow up on an answer. All runs share the task's branch, and the publish step pushes it only when it has commits. A task run never opens a pull request, edits labels, comments or counts failures, and the `run` container still gets no git credentials. Runs start at once or not at all (there's no queue). Task runs outlive the run cleanup, which only removes their logs, so a task's history stays.

Many tasks are about Workshop itself, so a task's agent can read the instance that started it. While it works it holds a read-only API token, made when its container starts and revoked when the run leaves `running`, so nobody has to issue one by hand and none is left over. The token follows the run rather than a clock, because a run can wait days on a pause. Ticket runs get none: they work through text other people may have written, and don't need it. See [the design](../workshop/253-feature-task-agents-have-access-to-the-w.md).

You also use tasks to look after the repository on GitHub: sort the backlog, or find out why a workflow fails and run it again. So every agent on a task gets a GitHub token for its own repository, with issues, pull requests and Actions to write and contents only to read. Workshop still does the pushing, and GitHub refuses a merge without write access to contents. The token lasts an hour and a task agent can work for longer, so Workshop writes it to a file in the container and replaces that file while the agent works. Ticket agents get none: Workshop makes every change they need, and tickets hold text other people may have written. See [the design](../workshop/259-feature-task-agents-get-github-access.md).

### Host capacity is slots, not LLM-chosen sizes

Resource use comes from a project's build and tests, not from the ticket's size, and Docker can't reliably report free capacity while other workloads share a host. Each host has a slot count (default 1) and per-agent CPU and memory limits. Enrollment reads the host's CPUs and memory and suggests how many agents fit. The scheduler picks the healthy host with the most free slots. An agent whose own pool is full on every host borrows a free slot in a larger pool (never a smaller one), unless a larger ready agent could use it, so a backlog of small work doesn't leave standard slots idle.

### Failures are bounded

Each stage gets two attempts. After that, the ticket gets `workshop/failed`, a comment with the last error, and an alert; removing the label retries. A run that hits the usage limit is paused, not failed. Its volume, and with it the Claude session (`CLAUDE_CONFIG_DIR` is on the volume), are kept. It resumes with `claude --resume` on the same host once the window resets.

### Host schedules use one explicit time zone

"Host environment time" is ambiguous with several hosts, so schedules are evaluated in one IANA time zone (default: the server's `TZ`) unless a host sets its own. The top bar has two modes. **Always on** lets agents start (subject to every host's schedule). **Paused** is a kill switch for new launches; Workshop starts paused. Hours live on each agent host as a schedule. Agents that are already running always finish.

### API billing has dollar caps

The allowance limits (set per subscription) only apply to subscription billing. Runs on an API key get `--max-budget-usd` (default $5), and Workshop stops starting API runs once the day's runs reach a daily cap (default $20).

### Sign-in is password plus TOTP

A shared password in an environment variable isn't enough for a service that holds a GitHub App key and root-equivalent access to Docker hosts, and is exposed to the internet. Workshop uses:
- the password (`WORKSHOP_PASSWORD`) plus a TOTP code, enrolled on first sign-in;
- server-side sessions with HttpOnly, SameSite=Lax cookies (Secure over HTTPS);
- a 15-minute lockout after 5 failures per IP;
- an Origin check on writes, and a Content-Security-Policy.

Lax rather than Strict is needed so the session survives GitHub redirecting back during App setup. Stored credentials are encrypted with AES-256-GCM under `WORKSHOP_SECRET_KEY` and never sent back to the browser.

### Only your tickets

Anyone can open issues on a public repository. Workshop only acts on issues opened by the ticket authors you list (default: the GitHub App's owner). A repository can add selected people or allow anyone, and the same rule then applies to comments. It leaves comments from anyone else out of what agents read.

## Data

SQLite at `DATA_DIR/workshop.db` (WAL mode). Migrations are an append-only list in `server/src/db.ts`. Tables:

| Table | Holds |
|---|---|
| `settings` | Operating settings (one JSON row), TOTP state, setup state |
| `sessions` | Hashed session tokens |
| `connections` | Every enrolled tool: kind, provider, config JSON, encrypted secrets, status |
| `agent_classes` | Model, billing, effort, prompt override, limits per agent; `build_prompt*` is the override in the build shape for the agents both shapes run |
| `repos` | Repositories from the code host; which are enabled; per-repo image |
| `tickets` | Cached ticket state (labels are the source of truth on GitHub), branch, PR, failure count |
| `runs` | One row per agent run: status, step, container, volume, result, usage; a run belongs to a ticket or a task, and a task run holds its instructions |
| `tasks` | Virtual tickets you work through by hand: repository, title, description, shared branch, closed time |
| `alerts` | Alerts and when they were acknowledged |
| `allowance_samples` | Usage readings and limit blocks |

Run logs are files: `DATA_DIR/runs/<run id>.jsonl`, one JSON object per line. Lines from the `run` step's stdout are Claude Code stream-json. Runs and logs are deleted after the retention period (30 days by default).

Labels on GitHub are the source of truth for ticket state. Losing the database loses history and configuration, but no ticket state.

## Risks

- `rate_limit_event.unifiedWindows` isn't documented. The agent image pins Claude Code so this only changes deliberately, and Workshop fails closed if the readings stop.
- Anthropic says `--bare` "will become the default for `-p`". Bare mode skips the repository's CLAUDE.md/AGENTS.md and subscription sign-in. The pin protects against this; check the flags when updating Claude Code.
- If "extra usage" is enabled on your Claude plan, a long run can continue into paid usage. Workshop stops new launches when Claude reports overage, but doesn't kill a running agent.
- Agent containers have unrestricted network access, so that package installs work.
- A Docker socket (local, SSH or TLS) is root-equivalent on its host.
