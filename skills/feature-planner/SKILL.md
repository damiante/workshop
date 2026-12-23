---
name: feature-planner
description: Turn a new project idea or a major feature into a plan and a dependency graph of small GitHub issues that Workshop can work through on its own. Use when asked to plan a feature, project, epic or migration for Workshop, to break a description into tickets, or to bulk-create dependent GitHub issues. Produces, in order, (1) a plan grounded in the repo, (2) a validated ticket DAG, (3) a rate-limit-aware loading plan, then publishes on request, least dependent first, so no ticket starts before its prerequisites exist.
---

# Project/feature planner: description → plan → ticket DAG → GitHub, for Workshop

Workshop picks up open issues and works each one through design, implementation, review and a pull request. It reads
GitHub's native **"blocked by" links** and holds a ticket while any blocker is open; it draws the same links on its
Dependencies page (`GET /api/dependencies`) and, among tickets at the same stage, runs those that unblock the most work first. So the graph lives in
GitHub's links, not in ticket text, and the only danger is a ticket being visible to Workshop before its links exist.

Produce these, **in this order**, and get the user's go-ahead before publishing:

1. **Plan**: what to build, grounded in the description and what's already in the repo.
2. **DAG**: every ticket as a node with explicit dependencies, validated (acyclic, complete, every ticket small).
3. **Loading plan**: request count, time at GitHub's limits, and the Workshop settings checked.

Keep everything in the repo, in `docs/plans/<slug>/`: `STATE.md` (phase, decisions, the user's words, how to resume),
`PLAN.md`, `tickets/*.json`, and the publisher's `tickets/manifest.json`. Long loads outlive sessions.

**Scale: tickets in proportion to the work.** A ticket is one deliverable worth its own pull request, not a fixed slice of
the plan. A feature with five distinct deliverables gets about five tickets, plus one only where a deliverable really is
two independent pull requests (for example a server change and the UI on top of it). Don't split to fill out a graph:
every ticket costs a full design, review and pull request cycle. A project or migration can run to hundreds or thousands.
The extra machinery below (capability matchers, gate issues, a watcher) is for those; skip it when it isn't needed.

---

## Running inside Workshop

You are running inside Workshop if your prompt has a "Workshop protocol (fixed)" section and you work in `/work/repo` on a
`workshop/task-…` branch. Then this section overrides the rest of the skill wherever they disagree. Plan quality, ticket
sizing, the body template and `check` still apply.

- **Don't create tickets yourself.** Never run `publish.mjs publish` or `gates`, even when the protocol says you can work with
  GitHub: Workshop creates the tickets once the owner approves them. With GitHub access, use `gh` only to read issues, pull
  requests and labels; without it, use `git log`, `git grep` and the repository. If `$WORKSHOP_TOKEN` is set, you can read
  Workshop but not change it: `curl -H "Authorization: Bearer $WORKSHOP_TOKEN" "$WORKSHOP_URL/api/tickets"` lists the open
  tickets for `"#123"` deps, and `/api/settings` has the settings to check; ask the owner to make any changes. If it isn't
  set or Workshop doesn't answer, skip "Workshop settings to check". With neither, ask the owner which existing issues the
  plan builds on, and only use deps they give you.
- **Questions and approvals go through `needs_info`.** Nobody answers mid-run. Where the skill says to ask or to get the
  go-ahead (pinning the description, settling `PLAN.md`, approving the tickets), stop and return `needs_info` with the
  questions, and put what the owner should review in the summary. Their reply arrives as the next run's instructions.
- **Keep state on the task branch.** Write `docs/plans/<slug>/STATE.md`, `PLAN.md` and `tickets/*.json` and commit them
  every run: the next run starts from the same branch. Read `STATE.md` first when it exists. Don't write `manifest.json`.
- **The plan reaches the default branch through the task's pull request.** Workshop opens it when you push commits. Link
  the plan in ticket bodies by its repository path (`docs/plans/<slug>/PLAN.md`), which works once that pull request
  merges. Say in your final summary that the pull request should merge before the tickets are created.
- **Handing over tickets.** Run `node <skill>/scripts/publish.mjs check docs/plans/<slug>/tickets` and show the order and
  waves in your summary. When the owner approves, copy the ticket files (not `manifest.json`) into
  `/work/repo/.workshop-tickets/`, don't commit that folder, and return `done`. Workshop validates the batch, and the owner
  creates the tickets with **Create tickets** on the task page. Workshop links and releases them least dependent first, as
  `publish` would. If the owner asks for changes later, edit `tickets/`, commit, and write the folder again.
- **Batch limits.** Every ticket needs a non-empty `body`. At most 200 tickets of 64 KB each. No gate tickets (`"gate": true`
  isn't supported by Workshop's batch loader). A plan that needs gates or more than 200 tickets is out of reach here: say so
  and suggest running the skill from Claude Code outside Workshop.

---

## Phase 1: Plan

1. **Pin down the description with the user.** Ask only what changes the plan: the outcome, what's out of scope, and the
   non-negotiables (for example: production data is paramount, so migrations are additive only; UX must not change
   significantly; no extras on taste). Record them verbatim in `STATE.md`; every ticket repeats them.
2. **Survey the repo with subagents, in parallel.** Send `Explore` agents, each with a narrow brief, and have each return
   a conclusion, not file dumps:
   - architecture and conventions (AGENTS.md / CLAUDE.md, layout, test layers, how features are usually added);
   - each area the feature touches: what exists, what's reusable, what's duplicated or special-cased;
   - data and schema: can the current model and pipelines carry what the feature needs? Gaps become early tickets;
   - open issues and pull requests already covering parts of it (`gh issue list --state open`), so you link to them
     (`"#123"` in `deps`) instead of duplicating. If an open Workshop pull request needs changing first, that's a review on
     it, not a ticket: request changes on the PR (with the user's go-ahead) and Workshop reworks it.
   For a large source of truth (a spec, a dataset, an API schema), inventory it with a script into `analysis/*.json`, not by eye.
3. **Draft the architecture.** For anything non-trivial, give a `Plan` agent the description, the principles and the survey
   findings, and ask for the design and the build order. You own the result: check it against the code.
4. **Split foundation from feature work.** Foundation: shared mechanisms (schema, engines, APIs, components) built once.
   Feature work: the items that use them. Check coverage, not just order: for every feature item ask "can this be built on
   the foundation as designed?" A perfectly ordered graph still stalls when a ticket needs a mechanism no ticket builds.
   Large rocks: design the foundation from *all* items, or sample across every category until a fresh sample finds no new
   recurring gap; record each capability as a regex matcher over ticket text so every item needing it gets the edge.
5. **Write `PLAN.md`**: goal, principles, findings, architecture, milestones, out of scope and why, definition of done.
   Show it to the user and settle it before writing tickets.
6. **Commit the plan** (`docs/plans/<slug>/PLAN.md`) to the default branch before release, or ask the user to. Workshop
   agents read only the ticket and the repository, never an epic issue, so the plan must be in the repo for tickets to cite.

## Phase 2: The DAG

Write tickets **as data**, one JSON file per ticket in `tickets/` (generate them with a script for anything large):

```json
{ "id": "API-03", "title": "[API-03] Add the list endpoint for saved searches", "deps": ["DB-01"], "labels": [], "body": "..." }
```

`id` is stable and readable; `deps` are ids, or `"#123"` for an issue already on GitHub (an open issue the plan builds
on, such as one whose pull request is still in review: the ticket is linked to it and waits for it to close); `labels` are extra labels (add `workshop/nominated` if the repo only takes
nominated tickets); `"gate": true` marks a gate issue (below). Don't set `workshop/size:*` or `workshop/stage:*`: Workshop's
classifier sets them; put a size hint in the body.

**Each ticket is atomic for Workshop**
- One pull request, one coherent change, testable on its own, mergeable without breaking the default branch.
- Small: aim for `s`/`m`. An agent that runs out of turns marks the ticket `workshop/too-big` and the classifier splits it,
  and the split pieces don't inherit your dependency links, so split it yourself now.
- Acceptance criteria an agent can check, with tests at the layer the repo's AGENTS.md / CLAUDE.md asks for.

**Structure**
- Foundation first, then feature streams in parallel: data → structure (split big files so later tickets edit small ones) →
  shared mechanisms → features → integration and docs. Streams shouldn't depend on each other, so agents run side by side.
- An edge means "can't be done well before that merges", not "same area". Every extra edge serialises work.
- Similar items share one template ticket built after reading every member; the members build on it.
- Each ticket names the files it owns and the shared files it must not edit, so parallel agents don't collide.
- Rework, not rip-out: if something merged before its prerequisite, add `<ID>-R` "redo on the foundation", blocked by the
  foundation, keeping the early tests as guards. Don't link to closed issues; a closed blocker enforces nothing.

**Validate.** `node <skill>/scripts/publish.mjs check docs/plans/<slug>/tickets` fails on cycles, unknown or duplicate
ids, self links and more than 100 links on one issue, then prints the order (least dependent first), the waves and the
request budget. Also check yourself: every in-scope item is covered by exactly one ticket, and no ticket that needs a
foundation piece lacks the edge to it. For a plan over ~30 tickets, have a fresh subagent review the DAG and the bodies
against `PLAN.md` for missing nodes, missing edges and tickets too big for one run.

**Large rocks only**
- **Gates.** GitHub allows 100 "blocked by" links per issue, either direction. When one blocker has more dependents, or a
  ticket should wait for a whole foundation, add gate tickets (`"gate": true`, body: "Not a work ticket: a dependency gate
  that closes when its blockers close"). Gates stay on `workshop/skip` forever; `publish.mjs gates` closes each gate whose
  blockers are all closed. Run it on a loop while the work runs (for example with `/loop 10m`).
- Generators: never mutate a shared `deps` array (`t.deps = [...t.deps, x]`, not `push`). Keep ids and gate membership
  stable across rebuilds; published issues can't be renumbered.

## The ticket body (one template, for every ticket)

The body must stand alone:
- `## Goal`, `## Scope` (hints), the spec text **verbatim** where there is one, `## Acceptance criteria`;
- a link to `docs/plans/<slug>/PLAN.md` and the principles, repeated;
- **Hints are not rules**: the verbatim spec wins; if a hint contradicts it, follow the spec and say so in the PR;
- **Concurrency**: the files this ticket owns; the shared files it must not edit;
- **Missing capability**: *"Don't build shared mechanisms in this ticket. If an open ticket covers it, return `blocked`
  with its number in `blocked_by`; otherwise describe it under `raise_blockers` (named after the mechanism, not this item,
  with its own Goal, Scope and Acceptance). Implement this ticket in full once that merges; don't ship part of it."*
  This needs the repo setting "Agents open tickets for what they notice" (`raiseTickets`). Parallel agents told to "add it
  yourself" build the same thing several ways and collide.
- `### Dependencies`: what it waits for and why, for the reader (Workshop uses the links, not this text);
- definition of done per the repo's AGENTS.md / CLAUDE.md: tests, docs, changelog.

## Phase 3: Loading plan and publishing

**How loading keeps Workshop from starting too early.** GitHub can't add links when an issue is created, so for each
ticket, in topological order (least dependent first):

1. create it with `workshop/skip` (Workshop ignores skipped tickets); its blockers already exist, so
2. add a "blocked by" link to each blocker straight away, then
3. remove `workshop/skip`. Workshop now sees the open blockers and holds it until they close.

Foundation tickets are released first and start straight away; each later ticket appears already linked. If Workshop
is paused or the repo isn't enabled yet, the same order still applies when it starts. `scripts/publish.mjs` does all of
this: `node publish.mjs publish docs/plans/<slug>/tickets --repo owner/name`.

**GitHub limits**
- **Secondary rate limit on content creation: about 500 requests/hour and 80/minute.** Creating issues, links, label
  changes and comments all count. The publisher budgets 450/hour and 70/minute with a sliding window and waits out
  429/403 responses using `retry-after` / `x-ratelimit-reset`. If Workshop's GitHub connection uses the same account, it
  shares this budget; tell the user that agent comments may slow while loading.
- Budget: 1 create + 1 per link + 1 release per ticket. 60 tickets with 90 links ≈ 210 requests ≈ 30 minutes; 2,500
  tickets with 3,400 links ≈ 14 hours. Editing every body afterwards costs another request each, so get the text right first.
- Lists over 1,000 issues: use `gh api --paginate 'repos/O/R/issues?state=open&per_page=100'`, not `gh issue list --limit`.
- Pass bodies through files or `--body-file -`, never shell interpolation (backticks get eaten).

**The publisher is resumable.** `manifest.json` records each ticket's number, links made and release; re-running the
same command continues where it stopped, and an interrupted create is found by title rather than duplicated. For a
long load, run it in the background and watch its output. To change the plan mid-load: create `tickets/PAUSE`, wait for
it to stop, edit the tickets, `check`, delete `PAUSE`, re-run. A released ticket that gains a dependency is put back on
`workshop/skip` until the new link exists.

**Adding a blocker doesn't stop work in flight.** If a new dependency lands on a ticket whose agent already started, reset
it: `PUT /api/tickets/{id}/state {"stage": null}` (refused while an agent runs) and comment "start over from the default
branch".

**Workshop settings to check** (API docs: the repo's `docs/api.md`; ask the user for an API token, keep it in env only)
- `GET /api/settings`: `mode` (`paused` / `scheduled` / `always`). Queue order follows the stage first, then the dependency
  graph (tickets that unblock the most go first); `ticketOrder` only breaks ties, and `created-asc` matches the load order.
- Repo settings (`raiseTickets`, `selection`) can only be changed from the web UI, not with a token. If the
  `workshop/raised` label is missing on the repo, raising is probably off; ask the user to turn it on.
- `GET /api/overview`: hosts and pools. Tickets labelled `workshop/needs:browser` use the large pool; if it has one slot,
  browser-heavy plans run one at a time. Tell the user.
- To hurry one ticket: `PUT /api/tickets/{id}/prioritised {"prioritised": true}` (Workshop also boosts what it waits on),
  or `POST /api/tickets/{id}/push {"scope":"lifecycle"}` to run it even while paused.

**Workshop labels**
| Label | For this skill |
| --- | --- |
| `workshop/skip` | Hold while loading. Gates keep it forever. |
| `workshop/nominated` | Needed on every ticket when the repo only takes nominated tickets. |
| `workshop/needs-info` | An agent asked a question. Answer in a comment, then remove the label. |
| `workshop/raised` | An agent opened this, often a prerequisite via `raise_blockers`. It queues ahead automatically. |
| `workshop/too-big`, `workshop/split` | The classifier is splitting a ticket; check the pieces are linked correctly. |
| `workshop/size:*`, `workshop/stage:*`, `workshop/running`, `workshop/failed` | Workshop's own; read, don't set. |

## While Workshop runs

- Watch for `workshop/needs-info` and `workshop/raised` issues on GitHub, `workshop/too-big` splits, and the default
  branch's health after merges. A question that reveals a recurring gap means a missing foundation ticket: add it (and
  its matcher), PAUSE, re-run `check` and `publish`, then answer with the new issue number and remove `workshop/needs-info`.
- Report plainly what's loaded, what's held and why, and what needs the user (repo settings, host pools, tokens).

## Deliverables

- [ ] `STATE.md`, `PLAN.md` (committed), survey findings, `analysis/` for large sources
- [ ] `tickets/*.json`, passing `publish.mjs check`, with the order, waves and longest chain shown to the user
- [ ] the loading plan: requests, time at 450/hour, Workshop settings checked, anything the user must change
- [ ] on the user's go-ahead: `publish.mjs publish`, then `publish.mjs gates` on a loop if there are gates
