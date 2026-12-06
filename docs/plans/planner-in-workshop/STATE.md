# State: plan a feature from Workshop

**Phase:** plan and DAG done, `publish.mjs check` passes (8 tickets, 3 waves, 26 requests). Waiting for the owner's go-ahead to publish.

## Owner's words

- "add functionality to let you launch an agent with the skill through Workshop itself ... a 'Plan major feature' button in the UI that launches an agent with the project description and loads this skill"
- "the implementation is intended to be generic and not bespoke to this use case, rather I want it to be reused for this case"
- "talking to the agent about the feature doesn't necessarily have to be through the UI"
- "the number of tickets created should be proportional to the feature size ... for something like this I wouldn't expect there to be many more than the number of things I listed"

## Decisions

- PR #103 (tasks, #102) is brought up to date by a change request on the PR, not a ticket. Every ticket except SEC-01 waits on #102.
- SEC-01 (write-token leak) has no dependency: it's a fix on main and should land before tasks do.
- Creating tickets from a task is split in two (server, UI): they're independently reviewable pull requests.
- REPLY-01 waits on QUEUE-01 so a reply waits for a busy host instead of failing, and the two don't edit the task page at once.
- The repo is assumed to work on its whole backlog (no `workshop/nominated` label exists). `workshop/raised` doesn't exist either, so "Agents open tickets for what they notice" is probably off.

## Resume

1. Commit `docs/skill/`, `docs/plans/planner-in-workshop/` and the README line to main and push (tickets link to PLAN.md).
2. Request changes on PR #103 with the text in the conversation (bring it up to date with main).
3. `node docs/skill/feature-planner/scripts/publish.mjs publish docs/plans/planner-in-workshop/tickets --repo damiante/workshop` (re-run to resume).
