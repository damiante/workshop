# #254 Group agent profiles by pipeline shape

## Context

The Agents page lists every agent in one column, so it doesn't show which of them a repository's **Pipeline shape** uses. Agents that run in both shapes (Classifier, Code reviewer, Merge) have one description and one set of instructions, though the Classifier's sizing rules ("m: deserves a short design first") only mean something in the staged shape.

## Approach

**One agent, one name, a second profile.** A shared agent stays a single `AgentName` and a single `agent_classes` row. Only its description and instructions differ by shape. Tickets, runs, spend, labels, queue order and `switchShapes` (fbb4076) all key on the agent's name and need no change. Separate agents (`classifier-build`) were rejected: every one of those would have to treat two names as one.

- **Shared by both shapes:** model, effort, billing, turn and time limits, and the "reviewed for" record. The queue picks a connection from these before it matters which instructions run.
- **Per shape:** description, instructions, and the tracking of the default they were customised from.

**The size scale stays the same in both shapes.** A classified ticket can move to the other shape without being classified again, and split rules, container sizes and estimates read the size. The build Classifier's default says what the sizes are for there (whether the ticket is broken down, not which stages it goes through) and speaks of the Build agent. The staged default is unchanged, byte for byte, so nobody who customised it gets a "default changed" alert for it. The Code reviewer and Merge have the same default instructions in both shapes, and can be customised for each.

**Which profile a run uses** (`shapeOfRun` in `runner.ts`):

| Run | Shape |
|---|---|
| Classifier on a new ticket | the repository's (the one the ticket is about to get) |
| Any other run on a ticket | the ticket's own (`shapeOf`) |
| An outside pull request, or a task | the repository's; neither has a shape of its own |

An agent in only one shape has one set of instructions, whatever ticket it is started on.

## Data

New columns on `agent_classes`: `build_prompt`, `build_prompt_base`, `build_prompt_alerted`, mirroring `prompt*` and used only for the shared agents. The migration copies the shared agents' customised instructions into them, so an upgrade changes no agent the owner has customised. The build Classifier's default differs from the one a copy was based on, so that copy is flagged as out of date on the Agents page, with the difference shown, which is what the owner needs to see.

## API

- `AgentClassView` gains `shapes` (the shapes the agent runs in; empty for Task) and `build` (the shared agent's build profile: `description`, `prompt`, `defaultPrompt`, `customised`, `defaultBefore`, `defaultUnknown`; null for other agents). The existing top-level fields keep their meaning; for a shared agent they are the staged profile.
- `PUT /agents/:name` and `POST /agents/:name/accept-default` take an optional `shape`. Without one they act on the top-level profile, matching what a reader of those fields sees. A shape the agent doesn't run in is a 400.
- A `prompt-default` alert about a build profile has the ref `<name>:build`.

## Agents page

Tabs: **Staged**, **Build**, and **Tasks** for the Task agent, which is in neither pipeline. The tab is in the URL (`?shape=build`); without one, the page opens on Build when every repository that's on uses it, else on Staged. Each pipeline tab starts with its stages in order, when each one runs, and the repositories that use the shape. All tabs stay mounted, so unsaved edits survive switching.

## Repository settings

The **Design adversary** select shows only while the Pipeline shape select says Staged. A change to it that is hidden by switching to Build isn't sent. The stored setting is kept, so it's back when the shape is, and staged tickets already under way still follow it.

## Tests

- `api.test.ts`: per-shape view, save, reset, accept-default, validation, alerts.
- `pipeline.test.ts`: which instructions reach `system.md` for each row of the table above.
- `db.test.ts`: the migration copies only shared agents' customisations.
- `workflow.test.ts`: the two Classifier defaults.
- client: the pipeline helpers and `repoChanges`.
