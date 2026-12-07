# 194 — Remove the global Scheduled mode and move existing hours onto hosts

## Context

Since #193 each agent host can have its own schedule (`connections.config.schedule`, gated by `hostInSchedule` in `place`). The global operating hours (`Settings.days/start/end`, used only when the mode is `scheduled`) now overlap with host schedules. This ticket removes them: the mode becomes `paused | always`, the hours leave Settings, and a migration copies the old global hours onto the hosts so behaviour stays the same. The weekly burndown, which counted the global hours, counts host schedules instead.

Outcome:

- `Mode` is `'paused' | 'always'`. `Settings` has no `days`, `start` or `end`. `Overview` and `StatusSummary` lose `withinHours`.
- The top bar offers Paused and Always on only. The Settings page has no hours section. Its time zone field stays, because host schedules without a time zone, the API daily cap and usage charts use it.
- An instance in Scheduled mode becomes Always on, and every agent host without a schedule gets the old hours as its schedule (`timezone: null`, so it still follows the instance time zone).
- `allowedHours` counts the time when at least one host's schedule lets agents start.

## Approach

1. **Gates.** `modeBlock` only checks `paused`. `withinHours` stays, because `hostInSchedule` uses it, but its parameter type no longer comes from `Settings`. `ClockState.withinHours` goes away. Window changes are already announced by `ClockState.hosts` (`connections`).
2. **Burndown.** `allowedHours(from, to, schedules, timeZone)` takes one entry per agent host (`HostSchedule | null`). If there are no hosts, or any host has no schedule, every hour counts. Otherwise it counts 15-minute steps where *any* schedule is open (the union of the windows), using `hostInSchedule`. Paused mode and switched-off hosts still count as on, as before, because they're temporary. The union is right because the burndown asks "how long can Workshop run agents at all before the reset", not how much capacity there is. A capacity-weighted sum would change how the catch-up term behaves, which is beyond this ticket.
3. **Migration.** A new `MIGRATIONS` entry, following the earlier one that moved the usage limits (`fiveHourMax`) off global settings. If the stored mode is `scheduled`, write a schedule onto each environment connection that has none, then set the mode to `always`. After that, drop `days/start/end` from the stored settings in every case. A host that already has its own schedule (from #193) keeps it. The old behaviour was the intersection of the global and host windows, which one schedule can't always represent, and the owner chose that schedule more recently.
4. **API.** `PUT /settings` rejects `mode: 'scheduled'` as an unknown mode. It rejects `days`, `start` and `end` with a pointer to the new endpoint, as it already does for `fiveHourMax`. The `days()`/`time()` helpers stay for the host schedule handler. Changing a host's schedule now affects the burndown, so the schedule handlers call `forgetBurndown()`.

## Changes

- `server/src/api-types.ts`: `Mode = 'paused' | 'always'`. Remove `days`, `start`, `end` (and their comments) from `Settings`, and `withinHours` from `Overview` and `StatusSummary`.
- `server/src/settings.ts`: remove `days`, `start`, `end` from `DEFAULT_SETTINGS`.
- `server/src/scheduler/gates.ts`
  - `withinHours(s: Omit<HostSchedule, 'timezone'> & { timezone: string }, now)`.
  - `modeBlock(s: Pick<Settings, 'mode'>): string | null`, which returns `'Workshop is paused'` or `null`. Drop the `now` argument and update the two callers in `loop.ts` (`resumePaused`, `ticketCandidates`).
  - `ClockState`: remove `withinHours`. `clockTopics`: remove the `settings` line.
- `server/src/scheduler/loop.ts`: update the `modeBlock` calls. Remove `withinHours` from `nextClock` and from the import.
- `server/src/burndown.ts`
  - Drop the `withinHours` import and `HoursSettings`. Import `hostInSchedule` from `./scheduler/gates.ts` and `type HostSchedule`.
  - ```ts
    /** Hours between `from` and `to` when some agent host's schedule lets agents start, in 15-minute steps. A host without a schedule, or having no hosts, counts every hour; so do paused mode and switched-off hosts, which are temporary. */
    export function allowedHours(from: number, to: number, schedules: (HostSchedule | null)[], timeZone: string): number {
      if (to <= from) return 0;
      if (!schedules.length || schedules.some((h) => !h)) return (to - from) / HOUR;
      // ...15-minute loop: count t when schedules.some((h) => hostInSchedule(h, timeZone, new Date(t)))
    }
    ```
  - `burndownCeiling`: replace `settings: HoursSettings` with `schedules: (HostSchedule | null)[]; timeZone: string`, and pass them to `allowedHours`.
- `server/src/allowance.ts` (`burndownOf`): pass `schedules: listConnections('environment').map((c) => (c.config as { schedule?: HostSchedule }).schedule ?? null)` and `timeZone: getSettings().timezone`. Don't import from `scheduler/loop.ts` (it imports this file).
- `server/src/http/api.ts`
  - `/overview` and `/status`: drop `withinHours`. Remove the import if nothing else uses it.
  - `PUT /settings`: `check(['paused', 'always'].includes(b.mode), 'Unknown operation mode.')`. Replace the `days`/`start`/`end` handling with `check(b.days === undefined && b.start === undefined && b.end === undefined, 'Operating hours are set per agent host now: PUT /api/hosts/:id/schedule.')`. Change the `forgetBurndown()` comment to say the time zone shapes the burndown.
  - `PUT` and `DELETE /hosts/:id/schedule`: add `forgetBurndown()` (with a short comment that host schedules shape the burndown).
- `server/src/http/openapi.ts`: `Mode: enumOf('paused', 'always')`. Remove `days`, `start`, `end` from `Settings`, and `withinHours` from `Overview` and `StatusSummary`. Update the `/status` summary to drop "operating hours".
- `server/src/db.ts`: append to `MIGRATIONS`:
  ```sql
  -- The global Scheduled mode is gone (#194): its hours move onto every agent host without a schedule of its own,
  -- in the instance's time zone, and the instance runs Always on.
  UPDATE connections SET config = json_set(config, '$.schedule', json_object(
      'days', json(COALESCE((SELECT value -> '$.days' FROM settings WHERE key = 'settings'), '[0,1,2,3,4,5,6]')),
      'start', COALESCE((SELECT value ->> '$.start' FROM settings WHERE key = 'settings'), '00:00'),
      'end', COALESCE((SELECT value ->> '$.end' FROM settings WHERE key = 'settings'), '00:00'),
      'timezone', NULL))
    WHERE kind = 'environment' AND json_type(config, '$.schedule') IS NULL
      AND (SELECT value ->> '$.mode' FROM settings WHERE key = 'settings') = 'scheduled';
  UPDATE settings SET value = json_set(value, '$.mode', 'always') WHERE key = 'settings' AND value ->> '$.mode' = 'scheduled';
  UPDATE settings SET value = json_remove(value, '$.days', '$.start', '$.end') WHERE key = 'settings';
  ```
- `client/src/components/Layout.tsx`: remove the `scheduled` entry from `MODES`. `ModeSwitch` takes only `mode`, and `hint` is `mode === 'paused' ? 'No new agents start' : null`. Update the call site.
- `client/src/pages/Settings.tsx`: remove the Operating hours panel's text, day checkboxes, start/end fields, `toggleDay` and `DAYS`. Keep the time zone field (with the `zones` datalist) in a panel titled "Time zone", with the help text: "Used for agent host schedules that don't set their own, the API daily cap and usage charts." Keep `ZONES`.
- `client/src/pages/Dashboard.tsx`: "Workshop is paused. Switch it to Always on in the top bar when you’re ready."
- Docs (wording only):
  - `README.md`: lines 3, 44, 66, 142, 145 and the `TZ` row. Paused or Always on, and hours are set per agent host. Remove the "Operating hours… Scheduled" bullet, or turn it into a time zone bullet.
  - `docs/design/architecture.md` "Operating hours use one explicit time zone": two modes, and hours live on hosts as schedules.
  - `docs/design/prioritisation.md`: lines 12 and 48–49 become just "paused".
  - `docs/design/workflow.md`: lines 173 and 181 say "operation mode, host schedules" instead of "mode and hours".
  - `server/AGENTS.md`: lines 29 and 131 say host schedules instead of operating hours.

## Data and interfaces

- `Mode` loses `scheduled`. `Settings` loses `days`, `start`, `end`. `Overview` and `StatusSummary` lose `withinHours`. These change for both the API and the shared types.
- `PUT /api/settings` returns 400 for `mode: 'scheduled'` (`Unknown operation mode.`) and for `days`/`start`/`end` (`Operating hours are set per agent host now: PUT /api/hosts/:id/schedule.`).
- Migration: see `db.ts` above. No schema change, only JSON in `settings.value` and `connections.config`.

## Tests

- `server/test/gates.test.ts`: remove the `scheduled` `modeBlock` case and keep the paused one, with the new signature. Change the `withinHours` helper `s()` so it builds a schedule object rather than `Settings`, if `Settings` no longer fits. `clockTopics`: drop `withinHours` from `base`, remove the `settings` case, and make the all-changed case expect `['allowance', 'tickets', 'connections']`.
- `server/test/burndown.test.ts`
  - `line()` takes `schedules: (HostSchedule | null)[] = []` instead of settings, with `timeZone: 'Australia/Melbourne'`. The office-hours cases use `[{ days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', timezone: null }]`. The `days: []` case becomes a schedule with `days: []`.
  - `allowedHours`: no hosts → 10; `[null]` → 10; `[office, null]` → full; `[office]` over a week → 40; overnight `22:00–06:00` all days over 24 h → 8; union `[office, nights]` over a week → 96; DST Sunday `[{ days: [0], ... }]` → 23; a host `timezone: 'UTC'` overrides the passed zone.
- `server/test/api.test.ts`
  - "validates settings": `mode: 'scheduled'` → 400 `Unknown operation mode.`; `start: '22:00'` → 400 with the pointer message; `{ mode: 'always', authors: ['@Damiante'] }` succeeds; `GET /settings` has no `days`/`start`/`end`.
  - New "migrates the global hours onto every agent host", modelled on the limits migration test. Find the index with `MIGRATIONS.findIndex((m) => m.includes("'$.mode', 'always'"))`, run the earlier migrations, then insert two environment connections (one with `{"schedule": {...}}`) and one model connection. Cases:
    - scheduled `{days: [1,2], start: '22:00', end: '06:00'}`: the bare host gets `{days: [1,2], start: '22:00', end: '06:00', timezone: null}`, the other host keeps its schedule, the model connection is unchanged, and the settings become `{ mode: 'always' }`.
    - scheduled with no hours stored: all days, `00:00–00:00`.
    - `always` with stored hours: no host schedules, hours removed.
    - `paused`: stays paused.
    - no settings row: no change.
  - Host schedule PUT/DELETE: no new assertion needed beyond the existing tests still passing.
- `server/test/pipeline.test.ts`: fix whatever fails to compile or run from the removed fields. No new cases expected.
- Run once each at the end: `npm run typecheck` and `npm test`.

## Risks and open questions

- **Hosts that already have a schedule keep it** and don't get the global hours. Before, the two applied together (an intersection). If the owner prefers overwriting so the global hours always apply, change `json_type(...) IS NULL` to no condition. I chose to keep theirs because the owner set it explicitly and recently, and #193 shipped days ago.
- Until #195 adds the Connections UI, a migrated host schedule can only be seen and changed through `GET`/`PUT`/`DELETE /api/hosts/:id/schedule`. The client doesn't show `inSchedule` yet.
- Older clients that are still open send the whole Settings draft (including `days`/`start`/`end`) on save and will get the 400 pointer until they reload. That's acceptable. Workshop serves the client itself, so a reload fixes it.
- The burndown counts a switched-off host's schedule as allowed time, as it treats paused mode, so the catch-up term may be optimistic while a host stays off.
