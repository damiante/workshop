# 193 — Time-based schedules on agent hosts (server: gating and API)

## Context

An agent host (a `connections` row of kind `environment`) is either switched on or off for new agents (`config.available`). Owners want a host to take new agents only at certain times, for example a desktop that's free overnight. This ticket adds an optional schedule per host and gates new launches on it, with an API to manage it. It is additive: the global Scheduled mode, the Settings hours and the client are unchanged (the UI is a later part of #187).

Outcome:

- A host may have a schedule `{ days, start, end, timezone }` with the same rules as the Settings hours. No schedule means always in window.
- The scheduler doesn't start new agents on a host outside its schedule. Running agents carry on, paused runs may still resume on their own host, and a switched-off host stays off whatever its schedule says.
- `HostView` reports the schedule and whether the host is in it now. The API can set, replace and remove the schedule. The `available` toggle stays as it is and is documented.

## Approach

1. **Store the schedule in the host's config**, beside `available`: `config.schedule`, absent when there is none. No migration. Write with `json_set(config, '$.schedule', json(?))` and remove with `json_remove(config, '$.schedule')`, like `PUT /hosts/:id` does for `available`, so `updated_at` and the cached Docker client stay. `updateConnection` merges config, so editing the connection keeps the schedule.
2. **Time zone.** Hosts have no time zone today, so the schedule carries an optional `timezone`. `null` means the instance time zone (`Settings.timezone`), read each time the schedule is checked, so it follows later changes to Settings.
3. **One pure gate in `gates.ts`**, reusing `withinHours`:
   ```ts
   /** A host with no schedule is always in it. A schedule without a time zone uses the instance's. */
   export function hostInSchedule(schedule: HostSchedule | null | undefined, timeZone: string, now: Date): boolean {
     return !schedule || withinHours({ ...schedule, timezone: schedule.timezone ?? timeZone }, now);
   }
   ```
   `HostLoad` gets `inSchedule: boolean`, and `place` uses only hosts that are `healthy && available && inSchedule`. Every new launch goes through `place` (in `buildQueue`), so the allocation loop, `launchNow` and pushes all respect it. This treats the schedule as a host gate, like `available`, not like the operation hours that `launchNow` and pushes skip. `resumePaused` and `resumeNow` don't use `place` or `available`, so they keep resuming paused runs on their own host: that's work already under way.
4. **Re-evaluating the window as time passes.** There's no extra timer. `hostLoads(now, timeZone)` works out `inSchedule` every time it runs, and `tick` runs `allocatePass` every 60 s (`TICK_MS`), so new agents start within a minute of a window opening. To refresh open browsers when a window opens or closes without any write, `ClockState` gets a `hosts` string (`JSON.stringify` of `[id, inSchedule]` pairs) and `clockTopics` publishes `connections` when it changes. The Dashboard and the status bar already refetch on `connections`.
5. **Queue reason.** When `place` finds nothing, `buildQueue` says `'Every agent host is busy or offline'` today. If there is at least one healthy, switched-on host and every one of them is outside its schedule, say `'Every agent host is outside its schedule'` instead. Otherwise keep the current messages, so the existing tests stand.
6. **Endpoints.** The schedule is its own small resource on the host: `PUT /api/hosts/:id/schedule` sets or replaces it (whole object), and `DELETE /api/hosts/:id/schedule` removes it. Both return the `HostView`. Reading is through `HostView`: in `GET /api/overview` as today, plus a new `GET /api/hosts` that returns `hostViews()`, so API users don't need the whole overview. `PUT /api/hosts/:id` keeps taking `{ available }` only. Separate endpoints keep that handler's validation simple and make "remove" explicit rather than a `null` field.

## Changes

- `server/src/api-types.ts`
  - Add `export interface HostSchedule { days: number[]; start: string; end: string; timezone: string | null }` with doc comments matching `Settings` (0 = Sunday; 'HH:MM'; start === end is all day; start > end spans midnight; `timezone` null = the instance's).
  - `HostView`: add `schedule: HostSchedule | null` and `inSchedule: boolean` ("Whether the schedule lets new agents start now; true with no schedule. Separate from `available`.").
- `server/src/scheduler/gates.ts`
  - Import type `HostSchedule`. Add `hostInSchedule` (above). Add `inSchedule: boolean` to `HostLoad` with a doc comment. In `place`, filter `h.healthy && h.available && h.inSchedule` and mention the schedule in its doc comment.
  - `ClockState`: add `hosts: string`. `clockTopics`: push `'connections'` when `prev.hosts !== next.hosts` (after the existing three).
- `server/src/scheduler/loop.ts`
  - `hostLoads(now = Date.now(), timeZone = getSettings().timezone)`: read `schedule?: HostSchedule` from the config cast, set `inSchedule: hostInSchedule(cfg.schedule, timeZone, new Date(now))` and return `schedule: cfg.schedule ?? null` alongside `name` and `specs` (widen the return type).
  - `buildQueue`: call `hostLoads(now, s.timezone)`. Add the reason from step 5 where `blockedBy` is set from `place`.
  - `hostViews()`: add `schedule` and `inSchedule`.
  - `allocateOnce`: add `hosts: JSON.stringify(hostLoads(now, s.timezone).map((h) => [h.id, h.inSchedule]))` to `nextClock`.
  - `resumePaused`, `resumeNow`: unchanged (defaults are fine; they ignore `inSchedule`).
- `server/src/http/api.ts`
  - Pull the checks in `PUT /settings` for days and times into two small helpers in this file, `days(value)` and `time(value)`, that throw through `check` with the existing messages, and use them in both places so the messages match.
  - Add a `hostId(req)` helper (or inline) that does what `PUT /hosts/:id` does now: parse the id, 404 `'Agent host not found.'` unless the connection is an `environment`. Reuse it in the three host handlers.
  - `GET /hosts`: `res.json(hostViews())`.
  - `PUT /hosts/:id/schedule`: body `{ days, start, end, timezone? }`.
    - `days`: required, same check as Settings (de-duplicated and sorted), and not empty: `'Choose at least one day. To stop new agents on this host, switch it off instead.'`
    - `start`, `end`: required, `'Times must be HH:MM, e.g. 22:00.'`
    - `timezone`: omitted or `null` stores `null`; otherwise `validTimeZone`, with the Settings message.
    - Store only those four keys (not the raw body), then `publish('connections')`, `kick()`, respond with the host's `HostView`.
  - `DELETE /hosts/:id/schedule`: `json_remove`, `publish('connections')`, `kick()`, respond with the `HostView`. Removing a schedule that isn't there is fine (200).
- `server/src/http/openapi.ts`
  - Schema `HostSchedule: object({ days: array(int), start: str, end: str, timezone: nullable(str) })` with descriptions like `Settings`'.
  - `HostView`: add `schedule: nullable(ref('HostSchedule'))` and `inSchedule: bool` (with a description).
  - Paths: `'/hosts'` `get` (`array(ref('HostView'))`). Keep `'/hosts/{id}'` `put` and say in its summary that `available` is the active/paused switch and is separate from the schedule. Add `'/hosts/{id}/schedule'` with `put` (body `ref('HostSchedule')`, ok `HostView`, errors `[400, 403, 404]`; summary says the whole schedule is replaced, `timezone` may be omitted for the instance's, and running agents carry on) and `delete` (ok `HostView`, errors `[403, 404]`).
- `server/src/providers/index.ts` (`environmentOf`): when the SSH host key is pinned it writes back the whole `cfg` it was cached with. Because the schedule and `available` writes leave `updated_at` alone, that copy can be older and would drop them. Write only the key instead: `run("UPDATE connections SET config = json_set(config, '$.hostKey', ?) WHERE id = ?", fingerprint, c.id)`.
- `server/AGENTS.md`: if its map or notes describe host availability, add one line on the schedule. No other docs change.

## Data and interfaces

- `connections.config` for an environment may hold `schedule: { days: number[], start: 'HH:MM', end: 'HH:MM', timezone: string | null }`. No migration.
- New: `GET /api/hosts`, `PUT /api/hosts/:id/schedule`, `DELETE /api/hosts/:id/schedule`. `HostView` gains `schedule` and `inSchedule`. Errors are `{ error }` with 400 or 404.
- `ClockState.hosts` drives a `connections` publish when a window opens or closes.

## Tests

- `server/test/gates.test.ts`
  - `hostInSchedule`: null schedule is true; a weekday window in and out (reuse `melb`); start === end all day on the chosen days only; a window over midnight belongs to the day it starts on; `timezone: null` uses the passed zone while a set `timezone` overrides it (same instant, different answer).
  - `place`: a host with `inSchedule: false` is skipped and another host is chosen; add `inSchedule: true` to the existing `host()` helper and the literal `HostLoad`s.
  - `clockTopics`: add `hosts` to `base`; a change in `hosts` gives `['connections']`; update the all-changed case.
- `server/test/pipeline.test.ts` (new `describe('host schedules')`, using the existing fixtures and `vi.setSystemTime` or an explicit `now` with `buildQueue`/`allocate`):
  - Outside the schedule nothing starts and the candidate reads `'Every agent host is outside its schedule'`; inside it, the agent starts on that host.
  - With two hosts, one outside its schedule, the agent goes to the other one.
  - A running run keeps going and still counts as busy when the window closes; a threshold-paused run on that host still resumes (`resumePaused`).
  - `available: false` with an open schedule starts nothing.
  - `launchNow` is refused outside the schedule (409 message from the reason).
  - `hostViews()` reports `schedule` and `inSchedule`.
- `server/test/api.test.ts` (extend `describe('agent host availability')` or add a sibling):
  - `PUT /hosts/:id/schedule` stores and returns the schedule (days de-duplicated and sorted, `timezone` null when omitted); `GET /hosts` and `/overview` show it with `inSchedule`; `DELETE` removes it (`schedule: null`, `inSchedule: true`); `available` survives both.
  - 400s with the readable messages: empty or bad days, bad time, unknown time zone, missing fields. 404 for an unknown id and for a non-environment connection. 401/403 without a session, matching the existing host test.
  - `GET /openapi.json` includes `/hosts/{id}/schedule`, if the file already checks paths.

Run: `npm run typecheck` and `npm test` (once each, at the end).

## Risks and open questions

- `launchNow` and pushes respect the schedule (it's a host gate like `available`), while they skip the global hours. If the owner wants "Start now" to override host schedules too, that's a small change in `place`'s caller; I chose the stricter reading of "must not start new agents on a host outside its schedule".
- A window opening is acted on at the next tick, up to 60 s late. That matches how the global hours behave.
- Other config writers: `updateConnection` merges (the edit form sends only provider fields, so `schedule` stays), and `environmentOf`'s full-config write is changed to `json_set` above. That bug already affects `available`; a pipeline or API test for it is optional, since it needs an SSH host-key pin.
