# Pause the newest agents first as the 5-hour window fills up (#260)

## Problem

The automatic start limit (#257) stops new agents early enough for the running ones to finish, on average. When they use more than expected, they all reach the pause limit together, half done. After the reset each one reads its whole conversation again, which costs most for the long Build runs. It's better to spend what's left of the window on the oldest agents, which are the likeliest to finish and the dearest to resume.

## Method

Everything uses the numbers the start limit already has: `S`, the pause limit, and `p`, the points an agent is expected to use before it finishes. Order a subscription's running agents by when they started. Then agent number `r` (1 is the oldest):

| | 5-hour usage |
|---|---|
| starts at or below (as in #257) | `S − r × p` |
| pauses above | `S − (r − 1) × p` |

In words: an agent gives way once the older ones alone are expected to need all the room left. The further usage gets, the fewer agents work. The oldest has nobody to give way to, so it carries on to the pause limit.

With `S` = 85% and `p` = 4, three agents hold new launches above 69%. The third pauses above 77%, the second above 81%, and the oldest above 85%.

**Why not pause as soon as usage passes the start limit?** The start limit leaves room for one more agent than is running, so there the running ones still fit. Pausing there would also stop an agent that had just started at its limit. The gap of `p` between starting and pausing keeps agents from pausing and resuming in turn, which would cost the very tokens this is meant to save.

**Resuming.** Paused agents resume oldest first. When an agent finishes, the others move up a place, so the oldest paused one takes the last place as long as usage is within that place's pause level (`S − running × p`). Each agent that finishes therefore brings one back, and with none left running that level is the pause limit itself, so there's always one working. If nothing has finished since it paused, an agent waits until the running agents and it all have room (`S − (running + 1) × p`, the rule a new agent starts under), so small changes in `p` don't pause and resume it in turn. The exception to both is once the pause limit itself has stopped an agent: the window is then used up, and everything waits for real room, normally the reset.

**The start limit is held.** Agents paused this way still count as running, and while any waits, the start limit can't rise above where it was when they paused (`runs.held_start_limit`). So an agent finishing makes room for a paused one, never for a new ticket. The hold ends when none waits; the normal limit then counts the agents running.

## Behaviour

- Only with the automatic start limit. A fixed one gives no estimate of what an agent needs, and works as before.
- Agents pause at a turn boundary, like every other pause, and free their host slot. `pauseReason` is the new `throttle`; the Dashboard and the run page say the run waits for older agents.
- An agent on a ticket or task that ignores your limits never pauses for this. It goes ahead of all the others, whenever it started.
- An agent paused for another reason (by you, by a limit Claude reported, or moving subscriptions) resumes unless it would give way at once. **Resume** then says why.
- Near the window's reset `p` shrinks towards 0, so paused agents resume by themselves.
- The allowance's `autoStart` gains `throttled`, how many agents wait this way.

## Alternatives

- **Hold launches completely while an agent waits**, instead of holding the limit. Nearly the same, but the limit shown would be wrong, and it would keep holding after a reset if the agent's host were offline.
- **Order by progress** (turns or tokens) rather than start time. Turns say little about what's left, and the ticket asks for newest first.
- **Wait for the full room of a new start before replacing an agent that finished.** It would save some repeat pauses, but the ticket asks for one to resume whenever one finishes below the pause limit.
