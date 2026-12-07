# 167 — Give tasks skills: Workshop ships skills and a task can load them

## Context

A task agent can only follow procedures found in the target repository. The planner plan (`docs/plans/planner-in-workshop/PLAN.md`, SKILLS-01) needs Workshop to ship Claude Code skills itself, so that a task can name them and every run on it gets them. This ticket adds the generic part: a `skills/` folder in the image, a `skills` list on tasks, validation and listing in the API, writing the chosen skills into each run's `/work/.claude/skills/`, and a checkbox list on the New task form. Moving `feature-planner` into `skills/` is PLANNER-01's job, not this ticket's. Until then `skills/` holds no skill, and the form shows no checkboxes.

## Approach

1. **Skills folder.** `skills/<name>/SKILL.md` plus any files, at the repo root. The server reads it from `config.skillsDir` (env `WORKSHOP_SKILLS_DIR`, default `path.resolve(import.meta.dirname, '../../skills')`, which is `/app/skills` in the image and `<repo>/skills` in dev). `skills/README.md` explains the layout and keeps the folder in git so the Dockerfile `COPY` works. The listing reads directories only, so it ignores the README.
2. **`server/src/skills.ts`** (new, sync `node:fs`, no dependencies):
   - `listSkills(): SkillInfo[]`: every subdirectory that has a `SKILL.md`. The frontmatter (`---` … `---`) is parsed line by line for `name:` and `description:`. Values are one line each, with surrounding quotes stripped (no YAML package). A folder is skipped if its `name` is missing, doesn't match `/^[a-z0-9][a-z0-9-]{0,63}$/`, or differs from the folder name. Claude Code uses the folder name, so the two must agree. Sorted by name. It's cached after the first call, since the files ship with the image. Export `resetSkillsCache()` for tests.
   - `skillFiles(name): Record<string, Buffer>`: tar entries for one skill under `.claude/skills/<name>/`. Every directory gets an explicit entry (`.claude/`, `.claude/skills/`, `.claude/skills/<name>/`, plus subfolders, each ending in `/`). That way Docker doesn't create parent folders owned by root in `/work/.claude`, which is `CLAUDE_CONFIG_DIR` and must stay writable by uid 1000. Regular files are read as Buffers. Symlinks and other file types are skipped. Throws if an entry name is 100 bytes or longer, which is the tar limit. Files land with mode 0644, so skill scripts must run as `node scripts/x.mjs`, not `./x`. Say so in `skills/README.md`.
3. **Stored on the task.** Additive migration: `ALTER TABLE tasks ADD COLUMN skills TEXT NOT NULL DEFAULT '[]'`, a JSON list of names. Existing tasks get `[]` and behave as today. Skills are chosen when the task is created and can't be changed afterwards (no edit endpoint; the ticket doesn't ask for one).
4. **API.** `POST /api/tasks` takes an optional `skills: string[]`, validated before `newTask` opens its gate:
   - It must be an array of strings, at most 20, with duplicates removed and order kept. Otherwise: `skills must be a list of skill names.`
   - An unknown name gets a 400 with `Workshop has no skill called "x". Available skills: a, b.`, or `… Workshop has no skills to offer.` when the list is empty.

   `GET /api/tasks` adds `skills: SkillInfo[]`, and `TaskSummary` and `TaskView` add `skills: string[]`.
5. **Runs.** In `runSpec`'s task branch (`r.resumes === 0 && ctx.task`), `Object.assign(files, skillFiles(name))` for each of the task's skills. A resumed run already has them on its volume. If a stored name is no longer shipped (an image upgrade dropped it), skip it and call `warn(r.id, 'Workshop no longer ships the skill "x", so this run doesn't have it.')`. Ticket runs are untouched.
6. **Checking that Claude Code loads them.** `readClaudeLine` stores the init event's skill list in `ClaudeRun.skills`: `event.skills` if it's an array of strings, else the `slash_commands` array (skills show up there as commands). In `runAgent`, on the first init that has a list, warn once for each chosen skill missing from it: `Claude Code didn't load the skill "x".` Leave this to the run log; don't fail the run. Before relying on the field name, the Implementation agent confirms it once by hand (see Tests).

## Changes

- `skills/README.md` (new): what a skill folder is (`SKILL.md` frontmatter `name` and `description`, `name` equal to the folder name), how to run files (`node …`, no exec bit), and that tasks pick skills by name.
- `Dockerfile`: in the runtime stage, `COPY skills skills` (to `/app/skills`) next to `COPY server/src server/src`.
- `server/src/config.ts`: `skillsDir`.
- `server/src/skills.ts` (new): as in Approach 2.
- `server/src/db.ts`: a new `MIGRATIONS` entry at the end with the `ALTER TABLE`.
- `server/src/tasks.ts`: add `skills: string` to `TaskRow`. `createTask` takes `skills: string[]` and inserts `JSON.stringify(skills)`. `summary()` returns `skills: JSON.parse(t.skills)`. Export `taskSkills(t: TaskRow): string[]` for the runner.
- `server/src/scheduler/loop.ts`: `newTask` takes `skills: string[]` and passes it to `createTask`.
- `server/src/http/api.ts`: add a `skillList(value)` validator next to `browserFlag`, used by `POST /tasks`. `GET /tasks` adds `skills: listSkills()`.
- `server/src/scheduler/runner.ts`: Approach 5 in `runSpec`, and Approach 6 in `runAgent` where it handles parsed lines (use the existing `warn`).
- `server/src/providers/anthropic/index.ts`: `skills?: string[]` on `ClaudeRun`, set in the `system/init` case.
- `server/src/api-types.ts`: `SkillInfo { name: string; description: string }`, plus `skills: string[]` on `TaskSummary` and `skills: SkillInfo[]` on `TasksView`.
- `server/src/http/openapi.ts`: a `SkillInfo` schema. Add `skills: array(str)` to `TaskSummary` and `TaskView`, and `skills: array(ref('SkillInfo'))` to `TasksView`. Add `skills: array(str)` to the `POST /tasks` body, and mention unknown names and the 400 in its summary.
- `docs/api.md`: in the tasks bullets, `GET /api/tasks` lists `skills` (name and description), and `POST /api/tasks` takes `"skills": ["name"]`, with unknown names refused (400). Add `skills` to the curl example.
- `client/src/pages/Tasks.tsx`: state `skills: string[]`. When `data.skills.length > 0`, show a `fieldset` headed "Skills" with one checkbox per skill, styled like `BrowserBox` (the name, then the description in `small muted`). Send `skills` in the POST body.
- `client/src/pages/Task.tsx`: when `t.skills.length`, show `Skills: a, b` in the header's meta row next to the branch.
- `server/AGENTS.md`: add `src/skills.ts` to the map. In the Tasks bullet: "a task's `skills` are written to `/work/.claude/skills/<name>/` on each fresh run".
- `README.md`: one sentence in the tasks section: Workshop ships skills in `skills/`, and a task can load them.

## Data and interfaces

- DB: `tasks.skills TEXT NOT NULL DEFAULT '[]'`.
- `POST /api/tasks` body: `skills?: string[]`.
- `GET /api/tasks`: `skills: { name, description }[]`. `GET /api/tasks/:id` and the task summaries: `skills: string[]`.
- Config: `WORKSHOP_SKILLS_DIR` (optional, mainly for tests; not added to `.env.example`).

## Tests

- **Fixture:** `server/test/fixtures/skills/example/SKILL.md` (frontmatter `name: example`, a description) and `server/test/fixtures/skills/example/scripts/run.mjs`. Also add `server/test/fixtures/skills/mismatch/SKILL.md` whose `name` differs from its folder, so it's never listed. Set `WORKSHOP_SKILLS_DIR` to the fixture folder in `server/vitest.config.ts`.
- `server/test/pipeline.test.ts`, in `describe('tasks')`:
  - A task created with `skills: ['example']` has, in the `run` spec's `files`, `.claude/skills/example/SKILL.md`, `.claude/skills/example/scripts/run.mjs` and the directory entries (`.claude/`, `.claude/skills/`, `.claude/skills/example/`, `.claude/skills/example/scripts/`). The same holds for a follow-up run (`startTaskRun`).
  - A task with no skills has no `.claude/` key.
  - A stored unknown name (set with SQL) is skipped with a warning in the run log.
  - A fake stream whose init lists no skills logs `didn't load the skill`.
- `server/test/api.test.ts`, in `describe('tasks')`:
  - `GET /api/tasks` lists `example` with its description and not `mismatch`.
  - A POST with `skills: ['nope']` gets a 400 whose message names `example`, and creates no task row.
  - `skills: 'example'` and `skills: [1]` get a 400.
  - A POST with no `skills` gives a task with `skills: []`. With `['example', 'example']` the task view shows `['example']`.
- `server/test/claude-stream.test.ts`: an init line with `skills` and one with only `slash_commands` both set `ClaudeRun.skills`.
- `server/test/db.test.ts`: the existing column-survival check should still pass. Add an assertion that an old task row reads `skills = '[]'` after migrating.
- **Manual check that Claude Code loads the skills:** build `podman build --target base -t workshop-agent:dev agent`. Create a volume, put `.claude/skills/example/SKILL.md` and an empty `repo/` git checkout on it (see "Trying the agent image locally" in `server/AGENTS.md`), and run the `run` step with no credentials. The `system/init` line is printed before the credential failure. Confirm that `example` appears in it (`skills` or `slash_commands`), and adjust Approach 6's field if needed. Record the init line in the PR.
- **Screenshots:** with `WORKSHOP_SKILLS_DIR=server/test/fixtures/skills npm run dev:server` and `npm run dev:client`, capture the New task form with the skill checkbox and a task page showing its skills, at 390px and 1280px. Save them to `/work/media/`.
- Run `npm run typecheck` and `npm test`.

## Risks and open questions

- **Claude Code loading from `CLAUDE_CONFIG_DIR/skills`** is the premise, and PLAN.md states it. The manual check confirms it. If it fails, the fallback is `/work/repo/.claude/skills/`, but that puts files in the agent's checkout, and they would need excluding from the push (`.git/info/exclude` in `prepare`). Stop and report rather than build the fallback silently.
- The init event's field name for skills isn't in the server's documented stream shapes. That's why the runtime check only warns.
- The skills shipped are those of the server image, but runs use the agent image. They are separate images, and only the server reads `skills/`, so there's no version skew in the files themselves.
- Choosing skills on a running task, and showing skills for ticket runs, are out of scope.
