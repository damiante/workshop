# #231 [BUILD-01] Add the Build agent

## Context

The `build` pipeline shape (SHAPE-01) needs one agent that writes a design doc when the change warrants one, then implements, tests and commits. This ticket adds that agent: its definition, default prompt, settings row and task support. Tickets are not routed to it yet. That is BUILD-02, so `transitions.ts`, runner routing and the existing role prompts stay untouched. After this change the Build agent shows on the Agents page, can be edited there, and can be started on a task.

## Approach

Add `build` everywhere an agent is listed by name, following how the `task` agent was added (#102):

- the type;
- `AGENT_INFO`, `DEFAULT_PROMPTS`, `TASK_AGENTS`;
- the OpenAPI enums;
- the client label;
- an additive `INSERT OR IGNORE … SELECT` migration that copies Implementation's row.

**Seeding on fresh vs existing installs.** Migrations run before `seedAgents()` (`server/src/index.ts`). On an existing install, the new migration copies the `implement` row. On a fresh database `agent_classes` is empty when migrations run, so the `SELECT` inserts nothing. `seedAgents()` then inserts `build` with `AGENT_INFO` limits (300 / 180, the same as `implement`), and `suggestModels()` later gives it the same model as `implement` (`claude-sonnet-5-5`). Both paths therefore end with `build` matching `implement`.

**Budget.** The budget (BUDGET-01) is already added to every agent's system prompt by `protocolText(... budget)` in the runner and in `agentViews().protocol`. `build` gets it with no extra code because `publishes('build')` is true. The test asserts it.

**Left for BUILD-02** (routing and ticket behaviour):
- `STAGE_OF_AGENT`, `REWORK_AGENTS`, `BLOCKING_AGENTS`;
- `usesBrowser` / `agentSize` / `stepPriority`;
- `projection.ts` `PIPELINE`, `spend.ts` stage order.

None of these is reached until a ticket is routed to `build`. Task runs already use `imageFor('task', …)` / `agentSize('task', …)` whatever the agent, so the browser flag works for a Build task run unchanged.

## Changes

- `server/src/api-types.ts`: add `'build'` to `AgentName`, after `'implement'`.
- `server/src/workflow/prompts.ts`:
  - `AGENT_INFO`: add `build` right after `implement` (this sets `AGENT_NAMES` order and so the Agents page order):
    `build: { label: 'Build', description: 'Writes a design doc when the change warrants one, then implements and tests it; the Code reviewer checks it before Workshop opens the PR.', maxTurns: 300, timeoutMin: 180 }`.
  - `TASK_AGENTS`: `['task', 'design', 'design-review', 'implement', 'build', 'code-review']`.
  - `DEFAULT_PROMPTS.build` (new entry; don't edit the others):
    ```
    You are the Build agent. Make the change the ticket asks for in this repository, from design to tested commits.

    A design doc gives the Code reviewer and the owner the intent behind the change, so they can check the code against it and follow decisions they weren't part of. Write one when the change warrants it: when it involves a real choice between approaches, changes data, interfaces or behaviour that others rely on, or spans enough of the code that the reasoning would be hard to recover from the diff. Skip it when the change explains itself. This is a judgement, not a size rule. If you write one, put it in Markdown at the path given in the task, keep it short, commit it, and keep it in step with what you build.

    Then implement the change, following the repository's conventions, its AGENTS.md or CLAUDE.md, and the owner's answers in the ticket comments. Add or update tests for the behaviour you change, run them and fix failures until they pass. If a suite can't run in this environment, say so in your summary. Commit with clear messages. A Code reviewer checks your work next, then your summary becomes the pull request description: what changed, how it was tested, whether you wrote a design doc, and anything the reviewer should look at closely.
    ```
  - `taskLine` (ticket prompt): its `switch` must stay exhaustive for typecheck. Add `case 'build'`, modelled on `implement` but without the rework line, since `build` isn't in `REWORK_AGENTS` yet:
    ```ts
    case 'build':
      return [
        `Build this ticket on branch \`${c.branch}\`.`,
        `If you write a design doc, put it at \`${c.docPath}\`; if that file already exists, follow it and keep it up to date.`,
        reviewed ? 'Address all of the review feedback above.' : '',
        <the same screenshot sentence as implement>,
      ].filter(Boolean).join(' ');
    ```
    Move the screenshot sentence into a `const SCREENSHOTS = '…'` shared by both cases. The text stays the same, so the Implementation prompt doesn't change.
  - `defaultTaskLine` (task prompt): add `case 'build': return \`Do the task. If you write a design doc, put it at \`${c.docPath}\`; if that file already exists, follow it.\`;`
- `server/src/workflow/labels.ts`: `AGENT_TEXT` is `Record<AgentName, string>`, so add `build: 'Build'`.
- `server/src/agents.ts`: `SUGGESTED_MODELS.build = 'claude-sonnet-5-5'` (the same as `implement`).
- `server/src/db.ts`: **append** one migration at the end of `MIGRATIONS`:
  ```sql
  -- The Build agent (#231) starts with Implementation's model, effort, billing and limits. Existing rows are untouched.
  INSERT OR IGNORE INTO agent_classes (name, model, effort, billing, max_turns, timeout_min)
    SELECT 'build', model, effort, billing, max_turns, timeout_min FROM agent_classes WHERE name = 'implement';
  ```
  The migration doesn't copy `prompt` (Build has its own default), `model_connection_id` (the Task seed didn't either), or the `reviewed_*` / `drift_alerted` columns (Build hasn't been reviewed yet).
- `server/src/providers/openai/index.ts`: add `'build'` to `ROLES` after `'implement'`, so a Codex connection with default roles takes Build work.
- `server/src/http/openapi.ts`: add `'build'` to the `AgentName` enum (line 25) and the `TaskAgent` enum (line 278), in the same positions.
- `client/src/format.ts`: `AGENT_LABEL.build = 'Build'`. Fix any other client `Record<AgentName, …>` that `npm run typecheck` reports.
- Docs:
  - `docs/api.md` line 118: add `build` to the task agents list.
  - `docs/design/architecture.md` line 89: add Build to the agents you can pick on a task.
  - `docs/design/workflow.md`: after the pipeline shape paragraph (line 92), add one sentence. The Build agent exists and can be started on tasks. It writes a design doc at the ticket's doc path when the change warrants one, then implements and tests. Tickets aren't routed to it yet.
- Leave the Connections tooltip "For now every ticket is still built in stages." as it is, since it is still true. BUILD-02 removes it.

## Data and interfaces

- DB: new `agent_classes` row `build`. No schema change.
- API:
  - `AgentName` and `TaskAgent` gain `build`.
  - `GET /api/agents` lists it.
  - `PUT /api/agents/build` edits it.
  - `GET /api/tasks` lists it in `agents`.
  - `POST /api/tasks` and `POST /api/tasks/:id/runs` accept `agent: "build"`.
  - `TASK_AGENT_ERROR` picks the new label up automatically.

## Tests

- `server/test/db.test.ts`, new `describe('the Build agent migration (#231)')`:
  - **Existing database.** Use `before()` (it has an `implement` row with model, connection, effort, billing and limits). Apply every migration up to the new one, then set `implement` to customised values (e.g. `max_turns = 250, timeout_min = 90`) and a `prompt`, and snapshot all `agent_classes` rows. Run the new migration. Expect:
    - `build` has `{ model: 'claude-sonnet-5-5', effort: 'high', billing: 'api', max_turns: 250, timeout_min: 90, prompt: null, model_connection_id: null }`;
    - every pre-existing row is unchanged.
    Find the migration by content: `MIGRATIONS.findIndex((m) => m.includes("SELECT 'build'"))`.
  - **Already there.** With a `build` row present before the migration, it is left as it was (`INSERT OR IGNORE`).
  - **Fresh database.** `initDb(':memory:')`, then `seedAgents()` (import from `../src/agents.ts`). The `build` row equals the `implement` row apart from `name`. After `suggestModels()`, both have `claude-sonnet-5-5`. If `suggestModels`'s `publish` needs anything, check the existing callers in `api.test.ts`.
- `server/test/api.test.ts`:
  - In the agents tests:
    - `GET /api/agents` includes `build` with label `Build`, `maxTurns: 300`, `timeoutMin: 180`.
    - Its `protocol` contains `## Budget` and `300 turns`.
    - Its `defaultPrompt` mentions a design doc and "the path given in the task".
    - `PUT /api/agents/build` with `{ model: 'claude-opus-5-5', maxTurns: 250, prompt: 'Be brief.' }` returns 200 with those values, and they are persisted.
    - Restore the row afterwards.
  - In `describe('tasks')`:
    - Update the `agents` expectation to `['task', 'design', 'design-review', 'implement', 'build', 'code-review']`.
    - Add a test modelled on "queues a run when no host is free": give `build` a model and API billing, take every host offline, then `follow(fresh, { agent: 'build', prompt: 'Go.' })`. Expect 202 with `agent: 'build'` and `status: 'queued'`. Close the task and restore the hosts and the agent in `finally`.
- `server/test/workflow.test.ts`:
  - `taskRunPrompt(ctx({ agent: 'build' }))` contains `docs/workshop/task-3-x.md` under `## Your task`.
  - `taskPrompt({... agent: 'build', docPath: 'docs/workshop/3-x.md' })` contains the branch and the doc path.
  - `DEFAULT_PROMPTS.build` exists.
  - `protocolText({ ..., publishes: publishes('build'), budget: { maxTurns: 300, deadline: 'D' } })` contains `## Budget`.
- Run `npm run typecheck` and `npm test` once each when done.

## Risks and open questions

- Customised `implement` instructions are deliberately not copied: Build has its own default. An owner who customised Implementation should look at Build's instructions on the Agents page.
- Build appears on the Agents page and in Codex default roles before any ticket uses it. That's intended, so its model can be set ahead of BUILD-02.
- A Build run on a task can't return `blocked` with `raise_blockers`, because it isn't in `BLOCKING_AGENTS`. Tasks never use that anyway. BUILD-02 should add `build` to `BLOCKING_AGENTS`, `REWORK_AGENTS`, `STAGE_OF_AGENT`, `usesBrowser`/`agentSize` and `stepPriority` when it routes tickets.
- Deviation from the hint (mention it in the PR): `taskLine` and `AGENT_TEXT` get a `build` entry only because their types require it. No existing role prompt text changes.
