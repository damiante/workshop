# #224 Model selection for tasks

## Context

A task run always uses its agent class's model from the Agents page (`agentGate` in `server/src/scheduler/loop.ts` reads `getAgent(agent).model`). The owner wants to choose the model whenever they start a task agent. The choice is a dropdown listing every model offered by the model connections that are in use, and it defaults to the highest-quality one.

Outcome:

- The New task form, the Plan a feature dialog and the task page's Start another agent form each get a Model dropdown.
- `POST /api/tasks` and `POST /api/tasks/:id/runs` accept an optional `model`. When it's left out, the run uses the agent's own model, as it does today.
- A run that is queued keeps the chosen model when it starts later.
- A reply to a run starts the same agent on the same model choice.

Ticket runs don't change.

## Approach

**Override only the model.** The chosen model replaces `cls.model` in `agentGate`. Everything else stays as it is: the agent's billing, the connection order, Codex pairing (a Codex connection that takes the agent's role still stands in with its model of the same class), allowance, caps and hosts. So choosing a model doesn't introduce a new way of picking a connection. If the agent bills to a subscription and only an API key offers the chosen model, the existing gate message says so (409).

**Where the list comes from.** Use `GET /api/models` with a new `?usable=1` query. It returns the same `ModelOption[]` as now, but:

- it skips paused connections;
- it sorts the list best first.

Without the flag the endpoint behaves exactly as it does today, so the Agents page doesn't change. The client defaults to `options[0]`. This avoids a new "default" field and a second endpoint. Like the existing endpoint, it leaves out connections that pair models (Codex), because their models aren't chosen directly.

**Quality order** is a pure function, `byQuality(ids)`, next to `KNOWN_MODELS` in `server/src/providers/anthropic/index.ts`:

- It sorts first by class, using `classOf` from `providers/openai/index.ts`: large, then standard, then small.
- Within a class, known models come in reverse `KNOWN_MODELS` position, newest first. That list is ordered oldest/smallest to newest/largest, so `claude-fable-5-2` comes first today.
- Unknown (custom) ids follow the known ones of their class, in their original order.

**Persisting the choice.** Add a nullable column `runs.model_choice`, which holds the model you chose (null means the agent's own). It isn't the same as `runs.model`: for a Codex-paired run `runs.model` stores the paired Codex id. `startQueuedRuns` passes `r.model_choice` back into `taskGate`. `RunView` exposes it as `modelChoice`, so a reply can send it again.

## Changes

**`server/src/db.ts`**: append one migration at the end of `MIGRATIONS`:
`ALTER TABLE runs ADD COLUMN model_choice TEXT; -- a task run's model chosen at launch (#224); null uses the agent's own`.

**`server/src/runs.ts`**:
- Add `model_choice: string | null` to `RunRow`.
- Map it in the run view as `modelChoice: r.model_choice`.

**`server/src/scheduler/loop.ts`**:
- `agentGate(agent, subs, spentToday, chosen: string | null = null)`: set `const want = chosen ?? cls.model` and use `want` everywhere `cls.model` is used now. That covers the "Choose a model" check, `apiConnectionFor`, `offering`, `pair?.(…)` and the messages.
- `taskGate(agent, repo, browser, model: string | null)` passes it to `agentGate`. `openTaskGate` takes and forwards it the same way.
- `startTaskRun` gets `p.model: string | null` and passes it to `openTaskGate`, then to `queueRun` and `launch` as `modelChoice`.
- `newTask` gets `model: string | null` and forwards it to `openTaskGate` and `startTaskRun`.
- `startQueuedRuns` calls `taskGate(r.agent, repo, Boolean(r.browser), r.model_choice)`.
- Ticket callers (`ticketCandidates`) don't change.

**`server/src/scheduler/runner.ts`**: `launch` and `queueRun` take an optional `modelChoice?: string | null` and insert it into `model_choice`. Ticket launches leave it null.

**`server/src/providers/anthropic/index.ts`**: export `byQuality(ids: string[]): string[]`, as described under Approach.

**`server/src/http/api.ts`**:
- `GET /models`: when `req.query.usable === '1'`, skip `c.paused` connections in the loop. This also covers API-key connections: the user asked for "active" connections. Then return the options ordered by `byQuality`. Keep the pairing lookup unchanged.
- Add a helper `taskModel(value)`:
  - `undefined` or `null` → `null`.
  - Otherwise it must be a string that some non-pairing model connection's `models()` includes. If not, refuse with 400: `No connection offers the model "<id>". Choose one from the list.`
- `POST /tasks` and `POST /tasks/:id/runs` pass `model: taskModel(b.model)` to `newTask` and `startTaskRun`.

**`server/src/api-types.ts`**: add `modelChoice: string | null` to `RunView`, with a doc comment ("A task run's model you chose at launch; null when it uses the agent's own.").

**`server/src/http/openapi.ts`**:
- Add `model: nullable(str)` to both task POST bodies, and mention it in their summaries ("optional model from GET /models?usable=1; defaults to the agent's own").
- Add the `usable` query to `/models`.
- Add `modelChoice` to the `RunView` schema.

**`docs/api.md`**: document `model` on both task POSTs, `GET /api/models?usable=1` (best first), and `modelChoice`.

**Client**

- `client/src/pages/Tasks.tsx`: add an exported `ModelSelect({ models, value, onChange })` next to `AgentSelect`.
  - It's a `<label className="field"><span>Model</span><select>`, with one option per `ModelOption` showing `label`.
  - With no options, show `<p className="small muted">No model connection is active. Add or resume one on the <Link to="/connections">Connections</Link> page.</p>`, and the form sends no `model`.
  - Each form calls `useApi<ModelOption[]>('/models?usable=1', ['connections'])`. State is `string | null` (null = not chosen yet). The value sent is `chosen ?? models[0]?.id`.
  - If the chosen id is no longer in the list (for example after a connection is paused), fall back to `models[0]`.
  - New task form: render `ModelSelect` under `AgentSelect` and add `model` to the body.
  - Change the help text "with that agent's model and limits" to "with the model you choose and that agent's limits".
- `PlanFeature` (same file) and `client/src/plan.ts`: `planTaskBody(repoId, description, model?: string)` adds `model` when given. The dialog shows `ModelSelect`.
- `client/src/pages/Task.tsx` (`StartAgent`): render `ModelSelect` under `AgentSelect` and send `model`.
- `client/src/reply.ts`: `replyBody(run: Pick<RunView, 'agent' | 'browser' | 'modelChoice'>, text)` adds `model: run.modelChoice` when it isn't null. A reply then keeps the earlier choice, and an old run without one keeps the agent's own model.
- `server/AGENTS.md`, Tasks bullet: add one clause saying a task run may carry `model_choice`, which overrides the agent's model in `agentGate`, including when a queued run starts.

## Data and interfaces

- DB: `runs.model_choice TEXT NULL` (new migration, appended).
- API:
  - `GET /api/models?usable=1` returns `ModelOption[]`: non-paused, non-pairing connections only, best first.
  - `POST /api/tasks` and `POST /api/tasks/:id/runs` take `model?: string | null`. An unknown id gets 400.
  - `RunView.modelChoice: string | null`.
- No settings changes.

## Tests

`server/test/pipeline.test.ts`, in `describe('tasks')`:
- Starting a task with `model: 'claude-fable-5-2'` launches with `runs.model = 'claude-fable-5-2'` and `model_choice` set, while the agent class model stays something else.
- Without `model`, the run uses the class model and `model_choice` is null.
- The queued case: make the host busy (the `hang()` pattern used by "counts a queued run as active"), start a run with a chosen model, free the host, run allocation, and check that the started run's `model` is the chosen one. This reproduces the risk of the queue dropping the choice.
- A chosen model on a billing that no connection offers is refused with 409 and the gate's message.

`server/test/api.test.ts`:
- `POST /api/tasks/:id/runs` with an unknown `model` gets 400 with the message above.
- `GET /api/models?usable=1` leaves out a paused connection's custom model and returns the list best first. Without the flag, the paused connection's model is still listed.

`server/test/gates.test.ts` (or `workflow.test.ts`, whichever has provider helpers; gates is fine): `byQuality`:
- `claude-fable-5-2` comes before `claude-opus-5-5`, which comes before `claude-sonnet-5-5`, which comes before `claude-haiku-5-5`.
- A custom `my-opus-x` comes after the known large models and before Sonnet.

`client/test/`: `replyBody` includes `model` when `modelChoice` is set and leaves it out when it's null. Extend the `planTaskBody` test with a model.

Run `npm run typecheck` and `npm test`. Then check the UI with Playwright (`npm run build && npm start`, or the dev servers):
- The New task form, Plan a feature and the task page show the Model dropdown, defaulting to the best model.
- Check desktop and 390px widths, in both themes.
- Save screenshots to `/work/media/`.

## Risks and open questions

- **The default changes behaviour.** A task started from the UI now defaults to the best model, not the agent's configured one, as the ticket asks. Through the API, leaving out `model` keeps the old behaviour.
- **Billing mismatch.** The list merges subscription and API-key connections. A choice the agent's billing can't use is refused by the existing gate message instead of being hidden. That's acceptable for M. Filtering by the selected agent's billing could come later.
- Paused subscriptions are hidden from the list, but an API key on a paused connection still works for API-billed agents. "Usable" deliberately follows the owner's "active connections" wording.
- `byQuality` depends on `KNOWN_MODELS` order (oldest/smallest first). Add a comment there saying the order now matters.
