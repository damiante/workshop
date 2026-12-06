# Plan a feature from Workshop

## Goal

Let the owner plan a new project or major feature from Workshop's UI. A **Plan a feature** button starts a task agent
with the `feature-planner` skill (`docs/skill/feature-planner`). The owner and the agent go back and forth on the task
page until the plan is agreed. The agent then hands Workshop a ticket DAG, and the owner creates the tickets with one
click. Workshop loads them least dependent first, so it never starts a ticket before its prerequisites exist.

Everything here is built as **generic task features**: the planner is just one task that uses them.

## Principles (repeated in every ticket)

- **Generic, not bespoke.** Each piece is a task feature useful on its own (skills, ticket batches, pull requests, queueing,
  reply). Only the last ticket knows about the planner.
- **Agent containers never get GitHub write access.** Workshop's server does every GitHub write, using its own connection.
- **Follow AGENTS.md:** erasable TypeScript only, shared types in `server/src/api-types.ts`, readable `{ error }` messages,
  tests at the right layer, few dependencies, plain sentence-case UI copy.
- **Data safety:** migrations are additive. Nothing deletes or rewrites existing runs, tasks or tickets.

## Starting point

Tasks are being built in #102 (PR #103): virtual tickets in a `tasks` table, each run a fresh Claude session whose prompt
holds the task and every earlier run's report. A run's outcome is `done`, `needs_info` (questions the owner answers in the
next run's instructions) or `failed`. Task runs push the task's branch `workshop/task-<id>-<slug>` and nothing else. They
start immediately or are refused with 409. PR #103 is behind main and conflicts, so it gets a change request to bring it
up to date first. Every ticket here except the security fix waits for #102 to close.

## Findings

- `agent/entrypoint.sh`'s `publish` step runs `git status`, `git add`, `git commit` and `git push` in the repository the
  agent controlled, with the write token in `PUSH_URL`. Hooks, `core.fsmonitor`, clean filters, `url.*.insteadOf` and a
  `.git` file pointing elsewhere all let the agent run code or redirect the push and capture the token. Tasks make this
  reachable by anyone with a write API token. This predates tasks and is fixed on its own, first.
- Claude Code in the container loads skills from `/work/.claude/skills` (`CLAUDE_CONFIG_DIR`) and the repository's own
  `.claude/skills`. `runSpec` already writes files into `/work` before a run, so Workshop can ship skills and write the
  chosen ones there.
- Workshop can already create linked tickets (`createTicket`, `addBlocker`; split parts in `openParts`). `openParts`
  creates all parts before linking, so a ticket batch must instead hold each ticket with `workshop/skip` until its links
  exist. GitHub's secondary limit is about 500 writes an hour, so a batch loader must be rate limited and resumable.
- Tasks never open a pull request, so anything a task writes for others (a plan) stays on its branch.

## Architecture

1. **Skills for tasks.** Workshop ships a `skills/` folder in the server image. A task can name skills; every run on it
   gets them in `/work/.claude/skills/`.
2. **Ticket batches.** A task run can leave `tickets/*.json` (the format `docs/skill/feature-planner/scripts/publish.mjs`
   reads) in a known place in the repository. Workshop reads it from the run's volume when the run ends, validates the DAG,
   and stores it on the run. The owner reviews it on the task page and clicks **Create tickets**. Workshop then loads it on
   its own GitHub connection: in dependency order, each ticket created with `workshop/skip`, linked, then released,
   rate limited and resumable across restarts.
3. **Task pull requests.** A task can be set to open a pull request for its branch when a run pushes commits, so its
   output (a plan, a fix) can reach the default branch through review. Workshop doesn't drive that pull request.
4. **Queued task runs.** A task run that can't start only because no host or allowance is free can wait, and starts
   ahead of ticket work when one frees.
5. **Reply.** The task page gets a **Reply** box that starts the latest run's agent again with the owner's answer.
6. **Plan a feature.** A button that creates a task with the `feature-planner` skill and a pull request turned on. The
   skill gets a Workshop mode: questions through `needs_info`, the plan committed on the task branch, and tickets left as
   a batch instead of published by script.

## Tickets

| Wave | Ticket | Waits for |
| --- | --- | --- |
| 1 | SEC-01 Publish from a clean repository so agents can't capture the write token | |
| 1 | SKILLS-01 Give tasks skills | #102 |
| 1 | BATCH-01 Create tickets from a task run: server | #102 |
| 1 | PR-01 Open a pull request for a task's branch | #102 |
| 1 | QUEUE-01 Queue task runs until a host is free | #102 |
| 2 | BATCH-02 Review and create a task's tickets: UI | BATCH-01 |
| 2 | REPLY-01 Reply to a task's agent | QUEUE-01 |
| 3 | PLANNER-01 Plan a feature from Workshop | SKILLS-01, BATCH-02, PR-01 |

Plus a change request on PR #103: bring it up to date with main.

## Out of scope

- Talking to the agent mid-run. Questions come at the end of a run (`needs_info`), by design.
- Editing a batch's tickets in Workshop before creating them. The owner asks the agent for changes in a reply.
- Gate issues and batches over GitHub's 100-links-per-issue cap. A batch that needs them is refused with that reason.

## Definition of done

Each ticket: tests at the layer AGENTS.md names, `npm run typecheck` and `npm test` pass, `docs/api.md` and OpenAPI
updated for API changes, screenshots for UI changes.
