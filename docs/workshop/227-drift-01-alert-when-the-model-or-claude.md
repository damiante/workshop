# 227: Alert when the model or Claude Code version drifts from what each agent was reviewed for

## Context

Each agent's instructions, max turns and time limit are tuned for a model and a Claude Code version. Nothing records which ones, so a model change on the Agents page or a `CLAUDE_CODE_VERSION` bump in `agent/Dockerfile` (or a repository's own image) goes unnoticed.

Outcome: every agent class records the model and Claude Code version it was last reviewed for. The first run that reports both records them. A later run that differs raises one `agent-drift` warning per distinct drift. The Agents page shows the reviewed values, a drift note and **Mark as reviewed**, which works like `accept-default` for the `prompt-default` alert (#155).

## Approach

- **Version source: the `system/init` event, not the entrypoint.** Claude Code's init line already carries `claude_code_version` (the client's transcript shows it, `client/src/transcript.ts:119`), so `readClaudeLine` reads it. This also covers repository images that pin their own version. It needs no extra container and no `agent/entrypoint.sh` change. The ticket hints at the entrypoint or `usage-probe`, so the PR should say why it wasn't used: the probe runs one image per connection rather than per run, and it costs a turn.
- **Model compared: `runs.model`.** For Claude runs this is the agent's configured model at launch. `agentGate` copies `cls.model`, and only Codex pairs it to another model. The Codex adapter's init (`providers/openai/codex-run.mjs:185`) has no `claude_code_version`, so Codex runs never check drift. That's correct, since the reviewed values describe Claude.
- **Check once per session segment.** It runs when the init line first yields a version in `runAgent`. A resumed or re-attached segment checks again, which is harmless because the check is idempotent.
- **Alert once per drift**, like `prompt_alerted`. `drift_alerted` stores `"<model> <version>"` last raised, so acknowledging the alert without reviewing doesn't bring it back on every run. A new, different drift does alert. When a run matches again, or on Mark as reviewed, the alert is cleared (`clearAlert`) and `drift_alerted` is reset.
- **The view's drift is live.** It compares the configured model, and the latest version seen on this agent's runs, with the reviewed values. A model change on the page shows the note at once. The alert itself waits for a run, as the ticket says.

## Changes

### `server/src/db.ts`
Append one entry at the end of `MIGRATIONS` (after any entries `main` has added by then):
```sql
-- What each agent's instructions and limits were last reviewed for (#227); null until its first Claude run records them.
ALTER TABLE agent_classes ADD COLUMN reviewed_model TEXT;
ALTER TABLE agent_classes ADD COLUMN reviewed_cc_version TEXT;
ALTER TABLE agent_classes ADD COLUMN drift_alerted TEXT; -- "<model> <version>" last raised as an agent-drift alert
ALTER TABLE runs ADD COLUMN cc_version TEXT; -- Claude Code version from the session's init event; null for Codex and older runs
```

### `server/src/providers/anthropic/index.ts`
- `ClaudeRun` gains `/** Claude Code's version, from its init message. */ claudeCodeVersion?: string`.
- In the `init` branch of `readClaudeLine`: `if (typeof event.claude_code_version === 'string') run.claudeCodeVersion = event.claude_code_version;`.

### `server/src/runs.ts`
`RunRow` gains `cc_version: string | null`. Check that `setRun`'s patch type accepts it.

### `server/src/scheduler/runner.ts` (`runAgent`, in the line callback beside `hadSkills`)
```ts
const hadVersion = !!claude.claudeCodeVersion;
readClaudeLine(claude, text);
if (!hadVersion && claude.claudeCodeVersion) {
  setRun(r.id, { cc_version: claude.claudeCodeVersion });
  checkDrift(r.agent, r.model, claude.claudeCodeVersion);
}
```
Import `checkDrift` from `../agents.ts`.

### `server/src/agents.ts`
- `AgentRow` gains `reviewed_model`, `reviewed_cc_version`, `drift_alerted` (all `string | null`).
- Add a helper `latestVersions(): Map<AgentName, string>`. It holds the newest `cc_version` per agent and is built with one query: `SELECT agent, cc_version, MAX(started_at) FROM runs WHERE cc_version IS NOT NULL GROUP BY agent`, which relies on SQLite's bare-column-with-MAX rule.
- Add a pure helper `driftOf(row, version: string | null): ('model' | 'claudeCode')[]`:
  - `'model'` when `reviewed_model` and the compared model are both non-null and differ;
  - `'claudeCode'` likewise for `reviewed_cc_version` against `version`.
- `agentViews()` adds `reviewedModel`, `reviewedClaudeCode`, `claudeCode` (the latest version seen, or null) and `drift: driftOf(row with model = row.model, latest)`.
- Add `checkDrift(name: AgentName, model: string, version: string)`:
  1. Read the row. If `reviewed_model` or `reviewed_cc_version` is null, fill only the null ones with `COALESCE(reviewed_x, ?)` and re-read. This is the first run recording them.
  2. If the run's `model`/`version` equal the reviewed values: `clearAlert('agent-drift', name)` and set `drift_alerted = NULL`.
  3. Otherwise, when `drift_alerted !== \`${model} ${version}\``: raise the warning below, then store that key.
  4. Call `publish('agents')`, because the view's `claudeCode` may have changed.

  The warning is `raiseAlert('warning', 'agent-drift', msg, name)`, with `msg`:

  `` `${label} ran on ${model} with Claude Code ${version}, but its instructions and limits were last reviewed for ${reviewed_model} with Claude Code ${reviewed_cc_version}. Check them on the Agents page, then mark them as reviewed.` ``
- Add `markReviewed(name)`. It runs `UPDATE agent_classes SET reviewed_model = model, reviewed_cc_version = ?, drift_alerted = NULL WHERE name = ?`, with the agent's latest version from `latestVersions()` (null when it has never run on Claude, so the next run records it). Then it calls `clearAlert('agent-drift', name)` and `publish('agents')`.

### `server/src/http/api.ts`
Add `POST /agents/:name/mark-reviewed` beside `accept-default`, with the same shape: 404 `Unknown agent.`, then `markReviewed(name)`, then respond with the agent's view.

### `server/src/http/openapi.ts`
- `AgentClassView`: add `reviewedModel: nullable(str)`, `reviewedClaudeCode: nullable(str)`, `claudeCode: nullable(str)` and `drift: array(enumOf('model', 'claudeCode'))`, each with a short `description`.
- Route `'/agents/{name}/mark-reviewed'`: `post: { summary: "Records the agent's configured model and the Claude Code version its latest run used as reviewed, which clears the drift flag and its alert.", params: ['name'], ok: ref('AgentClassView'), errors: [403, 404] }`.

### `server/src/api-types.ts`
Add the four fields to `AgentClassView`, with doc comments. Keep the file free of runtime imports.

### `client/src/components/ReviewedFor.tsx` (new)
Kept out of `Agents.tsx` so it can be rendered in tests, like `DefaultChange`. Props: `{ agent: AgentClassView; onReview: () => void }`.
- Nothing recorded (`reviewedModel` and `reviewedClaudeCode` both null): `<span className="help">Workshop records the model and Claude Code version these settings were tuned for at this agent's next run.</span>`.
- Drift (`drift.length > 0`): a `<div className="notice row">` with:
  - the text "This agent now runs {model} with Claude Code {claudeCode}, but its instructions and limits were last reviewed for {reviewedModel} with Claude Code {reviewedClaudeCode}. Check them, then mark them as reviewed.";
  - a `button.link.small` labelled **Mark as reviewed**.

  Show a missing value as "an unknown version". Model ids are fine as they are.
- Otherwise: `<span className="small muted">Reviewed for {reviewedModel} with Claude Code {reviewedClaudeCode}.</span>`.

### `client/src/pages/Agents.tsx`
Render `<ReviewedFor agent={agent} onReview={review} />` right after the `fields` grid, above `DefaultChange`. `review` posts to `/agents/${agent.name}/mark-reviewed`, with errors going to `setError`, the same as `dismiss`. The `agents` topic refreshes the view.

### Docs
- `docs/api.md`, after the `accept-default` paragraph (line ~210): describe the four new fields and `POST /api/agents/:name/mark-reviewed`. Cover the first run recording the values, and the `agent-drift` alert (ref = agent name), raised once per distinct drift and cleared on review or a matching run.
- `server/AGENTS.md`:
  - add `claude_code_version` to the `system/init` bullet under "Claude Code integration";
  - add to the "Re-check these flags" paragraph that bumping `CLAUDE_CODE_VERSION` raises `agent-drift` on each agent's next run until it is marked as reviewed;
  - update the `src/agents.ts` map row to mention the drift check.
- `docs/design/architecture.md`: one sentence where agent settings and alerts are described, if there's a natural place. Otherwise skip it.

## Data and interfaces

- DB: `agent_classes.reviewed_model`, `.reviewed_cc_version`, `.drift_alerted`, and `runs.cc_version` (TEXT, nullable), all in one migration.
- `AgentClassView` gains:
  - `reviewedModel: string | null`;
  - `reviewedClaudeCode: string | null`;
  - `claudeCode: string | null` (the latest version on this agent's runs);
  - `drift: ('model' | 'claudeCode')[]`.
- New `POST /api/agents/:name/mark-reviewed` → `AgentClassView`; 404 for an unknown agent; 403 for read-only tokens (as with `accept-default`).
- Alert kind `agent-drift`, ref = agent name.
- `runs.cc_version` is not added to `RunView`; nothing needs it yet.

## Tests

Server:
- `server/test/claude-stream.test.ts`: an init line with `claude_code_version: '2.1.296'` sets `claudeCodeVersion`, and one without it leaves the field undefined.
- `server/test/pipeline.test.ts`, a new `describe('agent drift')`, using init lines with `claude_code_version` and the existing fakes:
  1. First run: `runs.cc_version` is stored, `reviewed_model`/`reviewed_cc_version` equal the run's model and version, and there's no `agent-drift` alert.
  2. Next run with another version: one open `agent-drift` alert with ref = the agent name. Acknowledge it, and a run with the same drift raises none.
  3. Change the agent's model (`updateAgent`), then run: a new alert.
  4. `markReviewed` acknowledges the open alert and sets the reviewed values. A run that matches again clears an open alert.
  5. A run whose init has no version (Codex-shaped) records nothing.
- `server/test/api.test.ts`, near the accept-default tests:
  - `/api/agents` has the four fields (nulls on a fresh agent);
  - with `reviewed_model` set (via `db.prepare`) and a different configured model, `drift` is `['model']`;
  - `POST /api/agents/:name/mark-reviewed` sets `reviewedModel` to the configured model and `reviewedClaudeCode` to the latest run's `cc_version` (insert a run row), returns `drift: []` and acknowledges an open `agent-drift` alert;
  - 404 for `nobody`.

  The existing openapi route test covers the new route's schema entry.
- `server/test/db.test.ts`: following the task-skills migration test, apply every migration but the last, insert an `agent_classes` row and a run, apply the last, and check that the new columns exist and are null.

Client:
- `client/test/reviewed-for.test.tsx`: `renderToStaticMarkup` for the three states (nothing recorded, matching, drift with the button).

Browser: start `npm run dev:server` and `npm run dev:client` (or the built client), sign in, and set one agent's `reviewed_model`/`reviewed_cc_version` in the DB so it drifts from its model and a run row's `cc_version`. Screenshot the Agents page to `/work/media/` in both themes, at desktop and phone widths.

Run: `npm run typecheck && npm test`.

## Risks and open questions

- Clearing happens on a matching run or on review, not when the owner switches the model back on the page. The view's note updates at once, and the alert clears on the next run.
- Mark as reviewed records the saved model, not an unsaved draft. The button sits outside the form's save flow on purpose.
- Repositories with their own image may run a different Claude Code version than the base image. Agents then alternate between versions and alert once per distinct pair. That's accurate, but the alerts may feel noisy. Acceptable for now.
- Deviation from the hints: no entrypoint or `usage-probe` change. The version comes from the run's init event, which the ticket allows as an alternative.
