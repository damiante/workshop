# Plan a feature from Workshop (PLANNER-01, #173)

## Context

The last ticket of `docs/plans/planner-in-workshop/PLAN.md`. Everything generic is already on main: shipped skills (`skills/`, `server/src/skills.ts`, `skills` on `POST /api/tasks`), the task pull request option (`openPullRequest`), ticket batches read from `/work/repo/.workshop-tickets/` (`server/src/workflow/batch.ts`, described to agents in `taskProtocolText`, `server/src/workflow/prompts.ts:147`), the task page's **Create tickets** (`client/src/components/TicketBatch.tsx`) and **Reply**.

What's missing is the planner itself: the `feature-planner` skill still lives in `docs/skill/feature-planner`, where Workshop doesn't ship it, it only knows how to publish with a token, and nothing in the UI starts it. Outcome: a **Plan a feature** button on the Tasks page starts a Task agent with the skill and the pull request option on; the agent asks questions with `needs_info`, commits `PLAN.md` on the task branch (which reaches the default branch through the task's pull request) and, once the owner approves, leaves the tickets in `.workshop-tickets/` for **Create tickets**.

## Approach

1. **Move the skill** with `git mv docs/skill/feature-planner skills/feature-planner`. `listSkills()` then offers it (its frontmatter `name` already equals the folder name) and the Dockerfile already copies `skills/`. `publish.mjs` has no path assumptions, so it keeps working from Claude Code outside Workshop.
2. **A "Running inside Workshop" section in `SKILL.md`**, placed right after the intro (before Phase 1) so the agent reads it before following the phases. It overrides the phases where they conflict; the rest of the skill (plan quality, ticket sizing, body template, `check`) still applies.
3. **The form is a modal on the Tasks page**, opened by a **Plan a feature** button in the New task panel's header (`Panel`'s `action` slot). It reuses `Modal` from `components/ui.tsx`. The request body is built by a pure function in a new `client/src/plan.ts`, like `reply.ts`, so it can be unit tested without a DOM (client tests use `renderToStaticMarkup`, no jsdom). The button only shows when `data.skills` includes `feature-planner`, so a server without it (another `WORKSHOP_SKILLS_DIR`) doesn't offer a form that would get a 400.
4. **The merge-first note** goes in `TicketBatch`, shown while the batch can still be created (`view` is `ready` or `failed`) and the task has a pull request. Workshop doesn't track whether a task's pull request is still open (`tasks` has only `pr_number`/`pr_url`), so rather than add server state and a GitHub poll for one sentence, the note is worded to be right either way: it links the pull request and says to merge it first if it isn't merged yet. It is generic (any task whose tickets may cite files on its branch), not planner-specific. Alternative considered: a `pullRequestState` on `TaskView` refreshed by sync. More exact, but it touches the server, OpenAPI and sync for little gain; leave it for later if owners ask.

## Changes

### `skills/feature-planner/` (moved from `docs/skill/feature-planner/`)

- `scripts/publish.test.mjs`: fix the first-line comment to `// node --test skills/feature-planner/scripts/`. Add one test, "accepts a batch written the Workshop way": write two or three ticket files shaped as the Workshop section prescribes (`id`, `title`, non-empty `body`, `deps` incl. one `"#123"`, `labels`) into a `mkdtempSync` folder, run `loadTickets(dir)` + `plan()`, expect no errors and the order. That covers the acceptance criterion "`publish.mjs check` still passes on a sample batch".
- `SKILL.md`: add the section below. Keep the frontmatter unchanged (one-line `name` and `description`, which `listSkills` needs). In the "Phase 1" step 6 and "Phase 3" intro, nothing changes: the Workshop section says what replaces them.

Content of `## Running inside Workshop` (write it in the skill's voice; these are the points it must make):

- **How to tell:** your prompt has a "Workshop protocol (fixed)" section and you work in `/work/repo` on a `workshop/task-…` branch. Then this section overrides the rest of the skill where they disagree.
- **No token, no GitHub:** you have no Workshop API token and no GitHub access. Skip "Workshop settings to check" and never run `publish.mjs publish` or `gates`. Use `git log`, `git grep` and the repository instead of `gh`; you can't list open issues, so ask the owner which existing issues the plan builds on, and only use `"#123"` deps they give you.
- **Questions and approvals go through `needs_info`:** nobody answers mid-run. Where the skill says to ask or to get the go-ahead (pinning the description, settling `PLAN.md`, approving the tickets), stop and return `needs_info` with the questions, and put what you need them to review in the summary. The owner's reply arrives as the next run's instructions.
- **Keep state on the task branch:** write `docs/plans/<slug>/STATE.md`, `PLAN.md` and `tickets/*.json` and commit them every run; the next run starts from the same branch. Read `STATE.md` first when it exists. Don't write `manifest.json`.
- **The plan reaches the default branch through the task's pull request:** Workshop opens it when you push commits. Ticket bodies link the plan by its repository path (`docs/plans/<slug>/PLAN.md`), which is valid once that pull request merges. Say in your final summary that the pull request should merge before the tickets are created.
- **Handing over tickets:** run `node <skill>/scripts/publish.mjs check docs/plans/<slug>/tickets` and show the order and waves in your summary. When the owner approves, copy the ticket files (not `manifest.json`) into `/work/repo/.workshop-tickets/`, don't commit that folder, and return `done`. Workshop validates the batch and the owner creates the tickets with **Create tickets** on the task page; Workshop links and releases them least dependent first, as `publish` would. If the owner asks for changes later, edit `tickets/`, commit, and write the folder again.
- **Batch limits:** every ticket needs a non-empty `body`; at most 200 tickets of 64 KB each; no gate tickets (`"gate": true` isn't supported by Workshop's batch loader), so a plan that needs gates or more than 200 tickets is out of reach here: say so and suggest running the skill from Claude Code outside Workshop.

### `README.md`

Line 153: point at `skills/feature-planner`, and mention the in-app route, e.g. "**Load a big feature or a new project:** click **Plan a feature** on the Tasks page, or copy [skills/feature-planner](skills/feature-planner) into `~/.claude/skills/` (or a repo's `.claude/skills/`) and ask Claude Code to plan the feature. …" Keep the rest of the sentence. Also `grep -rn "docs/skill" --exclude-dir=node_modules .` and fix any other live reference (`docs/workshop/*` and `docs/plans/*` are history; leave them).

### `client/src/plan.ts` (new, pure)

```ts
export const PLANNER_SKILL = 'feature-planner';
/** The task title for a plan: "Plan: " and the description's first line, at most 80 characters. */
export function planTitle(description: string): string
/** The POST /api/tasks body Plan a feature sends: the Task agent with the planner skill and a pull request. */
export function planTaskBody(repoId: number, description: string): {
  repoId: number; title: string; body: string; agent: 'task'; browser: false; openPullRequest: true; skills: string[];
}
```

`body` is `Use the feature-planner skill to plan this with me, then leave the tickets for Workshop.\n\n${description.trim()}` (the skill being loaded doesn't guarantee Claude uses it; the first line makes it explicit). `title` is set explicitly, otherwise the server would take that instruction line as the title: `Plan: ` + the description's first non-empty line, cut to 80 characters with `…` like `taskTitle` in `server/src/tasks.ts` (copy the few lines; the client can't import server code).

### `client/src/pages/Tasks.tsx`

- New `PlanFeature({ repos, initialRepoId, onClose })` component in this file: `Modal title="Plan a feature"` with a form holding **Repository** (same `<select>` as New task, starting at the current `repoId`, saving to `REPO_KEY` on submit) and **Describe the project or feature** (`textarea`, rows 8, `maxLength` 20 000, required). One muted line under the fields saying what happens: it starts a Task agent with the feature-planner skill, which asks its questions on the task page, commits the plan to the task's branch, and opens a pull request for it; the tickets are created from the task page once you approve them. Buttons: **Start planning** (primary, `Starting…` while busy, disabled while the description is empty) and **Cancel**. On submit: `api<TaskView>('/tasks', { body: planTaskBody(Number(repoId), text) })`, then `navigate(`/tasks/${task.id}`)`; errors in `ErrorNote`.
- In `Tasks`: `const [planning, setPlanning] = useState(false)`; pass `action={canPlan && <button onClick={() => setPlanning(true)}>Plan a feature</button>}` to the New task `Panel`, where `canPlan = data.repos.length > 0 && data.skills.some((s) => s.name === PLANNER_SKILL)`. Render `{planning && <PlanFeature … onClose={() => setPlanning(false)} />}`.
- Check the modal at 390px: the textarea must not overflow (`.field` inputs are full width already; check `.modal` has a max width that fits phones).

### `client/src/components/TicketBatch.tsx` and `client/src/pages/Task.tsx`

- `TicketBatch` gets an optional `pullRequestUrl?: string | null` prop. When it's set and `view` is `ready` or `failed`, show above the button row: `<span className="small">This task has a <a href={pullRequestUrl}>pull request</a>. If it isn't merged yet, merge it first: the tickets may point at files it adds, such as the plan.</span>` (opens in a new tab like the other links).
- `RunBlock` in `Task.tsx` passes `t.pullRequestUrl` through (add a `pullRequestUrl` prop to `RunBlock`).

### `client/AGENTS.md`

Add `src/plan.ts` to the structure table ("Pure: the Plan a feature request. Tested in `test/`") and mention the Plan a feature dialog in the Tasks page entry.

## Data and interfaces

None. No schema, API, OpenAPI or `api-types.ts` change: the form uses the existing `POST /api/tasks` fields (`repoId`, `title`, `body`, `agent`, `browser`, `openPullRequest`, `skills`). `docs/api.md` needs no change.

## Tests

- `client/test/plan.test.ts`: `planTaskBody(3, '  Saved searches\nUsers keep…  ')` equals `{ repoId: 3, title: 'Plan: Saved searches', body: <instruction line + "\n\n" + trimmed description>, agent: 'task', browser: false, openPullRequest: true, skills: ['feature-planner'] }`; `planTitle` cuts a long first line to 80 characters ending in `…` and skips leading blank lines.
- `client/test/ticket-batch.test.tsx`: extend `render` to take a `pullRequestUrl`; the note and the link show for a ready batch with a URL, not without one, and not when `status: 'loaded'`.
- `node --test skills/feature-planner/scripts/` (includes the new sample-batch test). Also run `node skills/feature-planner/scripts/publish.mjs check <tmp dir>` once on a small hand-written sample and quote the output in the PR.
- `npm run typecheck` and `npm test`.
- Screenshots (acceptance criterion), saved to `/work/media/`: the Plan a feature dialog at 390px and 1280px wide, dark and light themes (4 images), plus one of the task page note. Run `npm run build` and the server with a scratch `DATA_DIR`, or stub the API in Playwright with `page.route('**/api/**', …)` returning a `TasksView` with one repo and `skills: [{ name: 'feature-planner', … }]`; for the theme set `localStorage`/`data-theme` the way `ThemeToggle` does. An API-stubbed Playwright check that clicking **Start planning** posts the expected body is a good extra but the unit test covers the criterion.

## Risks and open questions

- **Whether the agent actually follows the skill** depends on Claude Code loading it from `/work/.claude/skills`; the explicit first line in the task body is the hedge. Not verifiable in CI.
- **`taskProtocolText` still says "It doesn't open a pull request"** (`server/src/workflow/prompts.ts:137`), which is stale for tasks with `openPullRequest` on and may confuse the planner. Fixing it is prompt plumbing outside this ticket's files; the skill's Workshop section states that a pull request opens, which the agent will read too. Worth a `noticed` follow-up.
- **The merge-first note can't tell an open pull request from a merged one** (see Approach 4). Acceptable for now; it is worded conditionally.
- The skill's long `description` shows under the New task form's Skills checkboxes; it's one line of muted text, so fine, but check it wraps at 390px.
