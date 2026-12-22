# Design: separate 5-hour limits for starting and pausing agents (#250)

## Context

One 5-hour limit did two jobs: above it no new agents started, and running agents paused. So an agent started just under the limit was soon paused. A pause usually outlasts the prompt cache, and the agent then pays to read its whole conversation again.

The ticket suggests a margin around the limit: with 80%, start nothing new above 75%, and stop running agents at 90%. Its goals are to let running tickets finish, keep part of the window for the owner's own use, and lose the cache less often. It also invites a better strategy if there is one.

## Assessment

The two lines are the right idea, and this change builds them. What differs is how they're set: **two limits you can see and change**, rather than one number with hidden offsets.

- With offsets, the number you type is neither of the lines that act.
- Offsets break near the ends: a 90% limit would pause agents at 100%, leaving nothing for the owner.
- The right gap depends on how many agents run at once and how long they take, so it has to be adjustable.

## Behaviour

Each Claude subscription has:

| Limit | Above it | New connections |
|---|---|---|
| 5-hour start limit (`limits.fiveHour`) | no new agents start; running ones carry on | 70% |
| 5-hour pause limit (`limits.fiveHourStop`) | running agents pause after their current step | 85% |
| Weekly limit (`limits.weekly`) | both, as before | 80% |

- **Resuming.** A run paused for usage resumes once usage is under the *start* limit, not just under the pause limit. Resumed at 89% with a 90% pause limit, it would pause again almost at once and rebuild its cache twice. Runs paused for another reason (by you, or because their connection was paused) resume up to the pause limit.
- **Weekly window.** It keeps one limit. It resets once a week, so a gap wouldn't help agents finish before a reset, and the burndown already holds launches without pausing running agents.
- **Estimates.** The burndown's duty cycle and the projections on the Usage page use the start limit. They're slightly cautious, because running agents can go past it.
- **Unchanged.** "Ignore usage limits" lifts both limits. Limits act when usage is *above* them, as before, so with 75% launches stop once usage passes 75% rather than on reaching it.

## Existing limits

A migration turns each limit T into the ticket's range: start `T − 5`, pause `T + 10`. The pause limit is capped at 95% so some of the window stays free, but is never lower than T.

| Before | Start | Pause |
|---|---|---|
| 70 | 65 | 80 |
| 80 | 75 | 90 |
| 90 | 85 | 95 |
| 97 | 92 | 97 |
| 0 or 100 | unchanged | same as start |

## API

`PUT /api/usage/limits/:id` accepts `fiveHourStop`, and still changes only what's sent. A pause limit below the start limit returns 400. `fiveHour` on its own now changes only launches, so a script that lowered it to stop running agents must send both.

## Alternatives not taken

- **One limit with a fixed or adjustable margin:** see Assessment.
- **Never pausing running agents:** nothing would be kept for the owner, and Claude would cut the agents off at 100% anyway.
- **Predicting whether an agent will finish before launching it:** usage per run varies too much for a prediction to be better than a gap the owner can widen.
