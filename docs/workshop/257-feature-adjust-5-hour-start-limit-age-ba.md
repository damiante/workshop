# Work out the 5-hour start limit from the agents running (#257)

## Problem

A subscription has two 5-hour limits (#250): no new agents start above the start limit, and running agents pause above the pause limit. The gap between them has to hold whatever the running agents still use. That depends on how many are running, so no fixed number is right: with 6 agents a 15-point gap is far too small, and with 1 it wastes allowance.

## Method

You set the pause limit. Workshop works out the start limit:

    start limit = pause limit − (agents running + 1) × points per agent
    points per agent = points an hour per agent × hours an agent has left

The 1 is the agent about to start. In words: start another agent only if everything running, plus that one, should finish before the pause limit. Launches taper off as usage nears it, and the limit rises again as agents finish.

Both factors are learned from the last 14 days, so there's nothing to tune per plan or model:

- **Points an hour per agent**, per subscription, from the usage readings Workshop already stores with the number of agents running: the rise in 5-hour usage ÷ the agent-hours it took, over consecutive readings with agents running at both ends. The rise is counted from the window's highest reading so far, because agents report out of order and a late, lower reading would otherwise be counted twice. Your own use during those hours is counted as the agents', which errs towards a lower limit.
- **Hours an agent has left**, from how long recent subscription runs took (time paused left out): `ΣT² ÷ 2ΣT`, the average time left for an agent seen running at a random moment. A plain mean would be dominated by the many short Classifier runs, though it's the long builds that are usually running.
- Until there's data, each starts from a typical figure (8 points an hour, half an hour left, so 4 points an agent) that weighs as much as 5 hours of readings.

Two adjustments:

- Hours left stop at the window's reset, since use after it doesn't count. The start limit therefore rises towards the pause limit just before a reset.
- Points per agent are capped at half the pause limit, so one agent can always start while usage is under half of it, however expensive agents look.

The limit can come out below 0: the agents running already need the whole window. It shows as 0% and nothing new starts, even at 0% usage.

"Running" means this subscription's runs that are starting or running. Paused, queued and publishing runs use no allowance. The count is read for each launch, so filling several slots in one pass lowers the limit each time.

## Behaviour

- **On by default**, per subscription, with a checkbox on the Connections page. Turning it off brings back the fixed start limit.
- **Existing subscriptions** switch to it, except those with a start limit of 0% (nothing starts) or 100% (no limit), which were set to mean exactly that. The old number is kept for turning it off.
- **Paused runs**: one paused at the pause limit resumes under the start limit, as now, counted as the next agent.
- **The API**: `limits.fiveHour` is the start limit in force, so readers need no change. The new `autoStart` explains it and is null with a fixed limit. `PUT /api/usage/limits/:id` takes `fiveHourAuto`. Sending `fiveHour` on its own sets a fixed limit and turns this off, so existing scripts keep their meaning.
- **The burndown, the 5-hour projection and the backlog estimate** use the pause limit while this is on. They need one number for the whole window, and the start limit moves by the minute.

## Data

- `connections.five_hour_auto` (default 1).
- `runs.paused_at` and `runs.paused_ms`, so a run's length leaves out its pauses. Runs that paused before this are skipped.

## Alternatives

- **A fixed percentage per running agent** (the ticket's naive scheme). Same shape, but the percentage depends on the plan, the models and how long agents run, so you'd be tuning it instead. It's what this amounts to before there's data.
- **Estimating each running agent separately** by agent, size and time so far. More precise in theory, but usage readings are per account, so per-agent rates would be guesses, and each kind would have few runs to learn from.
- **Cost per run converted to window points.** The conversion isn't published and changes with the model mix.
- **Lowering concurrency instead.** Host slots already do that. It would slow work early in a window, when there's plenty of room.
