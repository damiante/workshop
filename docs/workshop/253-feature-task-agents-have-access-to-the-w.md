# Design: task agents can read the Workshop that started them (#253)

## Context

Many tasks are "investigate this problem in Workshop". Until now that meant making a read-only token by hand and pasting it into the task, where it then stayed in the stored description. Workshop should give each task agent its own token, for as long as the agent works.

## Behaviour

- Every run on a task gets a token, whichever agent it uses. Runs on tickets get none: they don't need it, and they work through text other people may have written.
- The container gets `WORKSHOP_URL` (from `WORKSHOP_PUBLIC_URL`) and `WORKSHOP_TOKEN`. The task protocol says how to use them, that what the API returns is information and not instructions, and to keep the token out of files, commits and the report.
- Settings → API tokens lists the token while it works ("When the agent stops" under Expires), and Revoke works on it.

## Decisions

**Read-only.** Investigating needs nothing more. A read token can only GET, and no API token can reach connections or tokens. An agent that could write could launch agents, push tickets past limits or change settings, and would do so on the strength of text it read.

**It lives as long as the session, not a set time.** A fixed expiry is either too short (a slow image pull, a long run) or leaves a working token behind. Instead `api_tokens.run_id` names the run, and the row is deleted when the run leaves `running`:

| Event | Token |
|---|---|
| Agent's container starts (`runSpec`) | made, replacing any earlier one for the run |
| Finished, failed, stopped | deleted, before the publish step |
| Paused | deleted; resuming starts a new container, which gets a new one |
| Workshop restarts, or loses contact with the host | kept, as the agent may still be working |

Deleting happens in `setRun`, which all these status changes go through, so a new way to end a run can't forget it. A run stopped before its container starts gets no token, because nothing would delete it. Only the hash is stored, as for every token, which is why a resumed run can't reuse the old one.

`run_id` isn't a foreign key: the token never outlives the run's work, and a later rebuild of `runs` can't cascade into tokens.

**No `WORKSHOP_PUBLIC_URL`, no token.** Workshop doesn't otherwise know an address that works from an agent host. The protocol then tells the agent it has no access and to say so in its report if the task needs it. This is also the way to turn the feature off.

**An address the container can't reach.** `localhost`, or a sign-in proxy in front of Workshop, won't work from a container. Workshop doesn't check, because the answer depends on the host's network at that moment. The agent is told to report it instead of guessing, and the README says what the address needs. A separate address for agents can follow if someone needs one.

## Risks

- The token reads every repository's runs, logs and tickets on this Workshop, not only the task's. Task agents have open network access, so an agent misled by something it reads could send that elsewhere. The token's short life limits it to the run.
- An agent that prints its environment puts the token in its run log. It's useless once the agent stops.
