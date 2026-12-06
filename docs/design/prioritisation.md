# Ticket prioritisation

How Workshop decides which ticket gets an agent next. Everything here is worked out again on every allocation pass from what's stored: nothing about the order is saved. Code: `buildQueue()` and `allocate()` in `server/src/scheduler/loop.ts`, the pure rules in `server/src/scheduler/gates.ts`, the dependency graph in `priorityGraph()` in `server/src/tickets.ts`.

The config that feeds it:

| Setting | Where | Effect |
|---|---|---|
| Tickets to work on (`repos.selection`) | Repository settings | `all`, or only tickets labelled `workshop/nominated` |
| Repository priority (`repos.priority`) | Repository settings | Higher goes first, across repositories. Default 0 |
| Allowed authors | Settings and the repository | Tickets from anyone else are never queued |
| Operation mode and hours | Settings | `paused` or outside hours holds every ticket that isn't pushed |
| Ticket order (`ticketOrder`) | Settings | The last tie-breaker: least or most recently updated, oldest or newest |
| Push (`tickets.push`) | Ticket card | Goes first, and lifts the mode gate |
| Prioritise (`tickets.prioritised`) | Ticket card | Goes ahead of everything not pushed, and pulls up what it depends on |
| Ignore usage limits (`tickets.bypass_limits`) | Ticket card | Judged against subscriptions without your own limits |
| Blocked-by links (`tickets.blocked_by`) | GitHub, read on sync | Holds a ticket while a blocker is open; orders the ones blocking others |

## 1. Which tickets are candidates

```mermaid
flowchart TD
    A[Open ticket in an enabled repository] --> B{Author on the<br/>allowlist?}
    B -- no --> X[Not queued]
    B -- yes --> C{"In scope?<br/>repo selection = all,<br/>or labelled workshop/nominated"}
    C -- no --> X
    C -- yes --> D{Agent already<br/>running on it?}
    D -- yes --> X
    D -- no --> E{"nextStep() from labels"}
    E -- "needs-info, skip, failed,<br/>or stage:pr-review" --> X
    E -- "stage:merge, PR has<br/>no conflicts" --> M[Merged through the API<br/>by mergeApproved, no agent]
    E -- "an agent step" --> Q[Candidate]
```

## 2. What holds a candidate back

A candidate stays in the queue with the first reason that applies as `blockedBy`. Only candidates with no reason can start. Pushes lift only the mode gate; priority lifts none.

```mermaid
flowchart TD
    Q[Candidate] --> G1{Open blockers?}
    G1 -- yes --> H1["Depends on #2"]
    G1 -- no --> G2{Blockers still being<br/>read by this sync?}
    G2 -- yes --> H2[Checking what it depends on]
    G2 -- no --> G3{GitHub rate limit<br/>used up?}
    G3 -- yes --> H3[GitHub's rate limit is used up]
    G3 -- no --> G4{"Pushed?"}
    G4 -- no --> G4b{Paused, or outside<br/>operating hours?}
    G4b -- yes --> H4[Workshop is paused /<br/>Outside operating hours]
    G4b -- no --> G5
    G4 -- yes --> G5{"Merge agent step and the<br/>repo's merge lane is taken?"}
    G5 -- yes --> H5["Waits for #n to merge first"]
    G5 -- no --> G6{Agent has a model?}
    G6 -- no --> H6[Choose a model ...]
    G6 -- yes --> G7{Billing}
    G7 -- API --> G7b{"First connection in your order<br/>with an API key offering the model?"}
    G7b -- none --> H7[No connection with an API key offers ...]
    G7b -- found --> G8{Today's API spend<br/>under the daily cap?}
    G8 -- no --> H8[API spend reached the cap]
    G7 -- subscription --> G9{"First subscription in your order offering<br/>the model that isn't blocked (5-hour / weekly / burndown limits,<br/>reported limit, stale reading).<br/>Ignore usage limits skips your own limits"}
    G9 -- none free --> H9[That subscription's reason]
    G8 -- yes --> G10
    G9 -- picked --> G10{"A healthy, available host with a<br/>free slot for the agent's size?"}
    G10 -- no --> H10[Every agent host is busy or offline]
    G10 -- yes --> R[Ready]
```

Host placement uses the agent's own size pool first, then borrows a larger pool only if no larger ready candidate could use that slot (`place()` in `gates.ts`).

## 3. Dependency trees: implicit priority and "unblocks"

Blocked-by links form a graph across every enabled repository (keys are `owner/repo#n`). Two things are derived from it each pass:

- **Implicit priority** (`implicitPriority()`): every open ticket a prioritised ticket waits on, directly or through others, is *boosted* and sorts as if you'd prioritised it. Its card says "Prioritised for #B".
- **Unblocks count** (`waitingCounts()`): how many distinct open tickets wait on a ticket, directly or transitively. Among tickets at the same step, more goes first.

Cycles and shared blockers are handled by a visited set; blockers Workshop doesn't know are skipped.

```mermaid
flowchart BT
    T1["#1<br/>unblocks 2<br/>Prioritised for #4"] --> T2["#2<br/>unblocks 1<br/>Prioritised for #4"]
    T2 --> T4["#4 ★ prioritised<br/>held: Depends on #2, #3"]
    T3["#3<br/>unblocks 1<br/>Prioritised for #4"] --> T4
    T5["#5<br/>unblocks 1"] --> T6["#6<br/>held: Depends on #5"]
    T7["#7<br/>unblocks 0"]
```

Arrows point from a blocker to the ticket waiting on it. #4 is prioritised but can't start, so #1, #2 and #3 are boosted. #1 and #3 aren't held; at the same step, #1 goes first because more waits on it (2 against 1). #5 isn't boosted but still goes ahead of #7 when both are at the same step in the same repository, because something waits on it. Boosting lifts no gate: a dependency that isn't nominated in a nominated-only repository still isn't a candidate.

Sync keeps this graph fresh: tickets that are prioritised, pushed or prioritised-for are re-read every sync, then up to 100 other held tickets per repository, starting with those whose blocker has been seen to close (`syncBlockers()` in `sync.ts`).

## 4. Queue order

Candidates are first read in the `ticketOrder` setting (ties by id), then sorted stably by these keys. The first key that differs decides.

```mermaid
flowchart LR
    K1["1 · Pushed"] --> K2["2 · Boosted<br/>(prioritised, or<br/>prioritised-for)"]
    K2 --> K3["3 · Repository<br/>priority, higher first"]
    K3 --> K4["4 · Step:<br/>merge → implement,<br/>code review, reclassify →<br/>design review → design →<br/>classify"]
    K4 --> K5["5 · Unblocks count,<br/>more first"]
    K5 --> K6["6 · Ticket order setting<br/>(default: least recently<br/>updated first)"]
```

So across repositories, repository priority wins; within one, the ticket furthest along goes first, and the dependency graph breaks ties between tickets at the same step. Putting the step first finishes features sooner: otherwise every prerequisite that unblocks the same amount moves a stage before anything further along is picked up. Pushes and boosted tickets jump repository priority. A ticket that higher-priority repositories' tickets go ahead of shows "After me/api (higher priority)".

## 5. Allocation: order, not a hold

The order never holds a slot empty. Each pass starts the first *ready* candidate, rebuilds the queue (so host loads count the slot just taken), and repeats until none is ready. A blocked ticket at the top doesn't stop a ready one below it, and a slot a higher-priority ticket can't use (wrong size, no subscription) goes to the next ticket that fits.

```mermaid
sequenceDiagram
    participant T as tick / sync / kick
    participant A as allocate()
    participant Q as buildQueue()
    participant R as startCandidate()
    T->>A: allocatePass()
    loop until no ready candidate is left
        A->>Q: build with current hosts, allowance, settings
        Q-->>A: sorted candidates, each with blockedBy or null
        A->>A: first with no blockedBy, not yet tried this pass
        A->>R: start it (records the run, takes the slot)
    end
```

`tick()` runs allocation first, then syncs GitHub in the background and allocates again with what changed, so a slow sync never delays starting work.
