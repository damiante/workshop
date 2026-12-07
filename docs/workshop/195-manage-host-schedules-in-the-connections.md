# 195 — Manage host schedules in the Connections page

## Context

#193 added an optional schedule per agent host (`HostSchedule { days, start, end, timezone }`, `timezone: null` = the instance's), the endpoints `PUT`/`DELETE /api/hosts/:id/schedule` and `GET /api/hosts`, and `HostView.schedule` / `HostView.inSchedule`. There is no UI for it. This ticket adds, on each agent host in `client/src/pages/Connections.tsx`, a way to see, set, change and remove the schedule, and shows whether the host is inside or outside it right now. Client only; no server change.

## Approach

- **Data.** `Connections` adds `useApi<HostView[]>('/hosts', ['connections'])` and passes each host's `HostView` to its `ConnectionItem` as a new optional `host` prop. Use `host.schedule` and `host.inSchedule` from it rather than reading `c.config.schedule` and recomputing the window in the browser: the server is the one source for "in window", and #193 publishes `connections` when a window opens or closes (`ClockState.hosts`) and after every schedule write, so both `/connections` and `/hosts` refetch by themselves.
- **Display** (host items only, when `host` is given), placed under the "Switched off" line:
  - With a schedule: `<Status tone={inSchedule ? 'ok' : 'idle'}>` reading `Inside its schedule` / `Outside its schedule`, followed by a muted summary, e.g. `New agents start Mon, Tue, Wed, Thu, Fri, 22:00 to 06:00 (Australia/Melbourne).` Outside the window add `No new agents start here until it opens. Running agents carry on.`
  - Without one: `small muted` `No schedule: new agents can start any time.`
  - The schedule is independent of the switch: a switched-off host still shows its schedule state; the existing "Switched off" line already says nothing new starts.
- **Editing** inline in the item (not a modal: the item is already a stack and this keeps phones simple). A button in the existing button row next to `Switch off`/`Switch on`: `Set schedule` when there's none, `Edit schedule` when there is. It toggles a small form (`HostScheduleForm`, in `Connections.tsx`) below the item's text, reusing the Settings "Operating hours" markup:
  - Day checkboxes (`role="group" aria-label="Days"`), `Start` and `End` `type="time"` fields with the help `An end before the start runs overnight.`, and `Time zone` (input + datalist, **not required**; placeholder `Instance time zone`, help `Leave empty to use the time zone in Settings.`). Use a per-host datalist id (`zones-${c.id}`) so two open forms don't clash.
  - Draft starts from the current schedule, or `{ days: [1,2,3,4,5], start: '09:00', end: '17:00', timezone: '' }` for a new one.
  - Buttons: `Save schedule` (submit, `PUT /hosts/:id/schedule` with `{ days, start, end, timezone: trimmed || null }`), `Remove schedule` (only when one exists, `DELETE /hosts/:id/schedule`, no confirm: it's easy to set again), `Cancel`. Disable them while a request is in flight. On success close the form; the live refetch updates the item. On failure show the server's message with `ErrorNote` inside the form and keep it open (the server already validates and writes readable messages, e.g. empty days).
- **Shared bits.** Move `DAYS` and `ZONES` out of `Settings.tsx` into a new pure module `client/src/host-schedule.ts`, with `scheduleSummary(s: HostSchedule): string` and `scheduleBody(draft)`; `Settings.tsx` imports `DAYS`/`ZONES` from there. Keeps the summary testable without a DOM, like `repo-settings.ts`.

## Changes

- `client/src/host-schedule.ts` (new, pure, type-only import of `HostSchedule`):
  - `export const DAYS = ['Sun', …, 'Sat']`, `export const ZONES = …` (moved verbatim from Settings).
  - `export type ScheduleDraft = { days: number[]; start: string; end: string; timezone: string }` and `export const NEW_SCHEDULE: ScheduleDraft`.
  - `export const draftOf = (s: HostSchedule | null): ScheduleDraft` (`timezone ?? ''`).
  - `export const scheduleBody = (d: ScheduleDraft): HostSchedule` (days sorted, `timezone: d.timezone.trim() || null`).
  - `export function scheduleSummary(s: HostSchedule): string`: days joined `', '` in week order, then `start === end ? 'all day' : \`${start} to ${end}\``, then ` (zone)` or ` (instance time zone)`. Example: `Mon, Tue, Wed, Thu, Fri, 22:00 to 06:00 (Australia/Melbourne)`.
- `client/src/pages/Settings.tsx`: delete the local `DAYS`/`ZONES`, import them from `../host-schedule.ts`. No other change.
- `client/src/pages/Connections.tsx`:
  - Import `HostView` type and the helpers above.
  - `ConnectionItem` props: add `host?: HostView`. Add `const [editingSchedule, setEditingSchedule] = useState(false)`. Render the display lines and, when editing, `<HostScheduleForm host={host} onDone={() => setEditingSchedule(false)} />` just before `{extra}`. Add the `Set schedule`/`Edit schedule` button after the switch button, only when `isHost && host`.
  - New `HostScheduleForm({ host, onDone })`: local draft state, `busy`, `error`; `toggleDay` as in Settings; submit/remove/cancel as above. Wrap in `<form className="stack">` with `.fields` for the three inputs, matching Settings.
  - `Connections`: `const { data: hosts } = useApi<HostView[]>('/hosts', ['connections'])`; pass `host={hosts?.find((h) => h.id === c.id)}` for environment items. Don't block the page on `hosts` loading (items just omit the schedule until it arrives).
- `client/AGENTS.md`: add `src/host-schedule.ts` to the structure table ("Pure: host schedule drafts and the summary line. Tested in `test/`").

## Data and interfaces

None new. Uses `GET /api/hosts`, `PUT /api/hosts/:id/schedule` (body `HostSchedule`, `timezone` null for the instance's), `DELETE /api/hosts/:id/schedule`, all from #193.

## Tests

- `client/test/host-schedule.test.ts` (new): `scheduleSummary` for a weekday window, an overnight window, `start === end` ("all day"), `timezone: null` ("instance time zone"); `scheduleBody` trims the zone to `null` when blank and sorts days; `draftOf(null)` gives `NEW_SCHEDULE`.
- `client/test/connection-item.test.tsx` (extend, static markup with a `HostView` fixture): with `host.schedule` set and `inSchedule: true` shows `Inside its schedule` and the summary and an `Edit schedule` button; with `inSchedule: false` shows `Outside its schedule`; with `schedule: null` shows `No schedule` and `Set schedule`; no schedule UI for a host without `host` or for a model connection.
- Browser check (Playwright): run the server with an agent host connection, then on `/connections` set a schedule, see the item show inside/outside state, edit it (e.g. move the window so the state flips), clear it; also try saving with no days to see the server error inline. Check desktop and ~390px widths in both themes; save screenshots to `/work/media/`.
- Run once at the end: `npm run typecheck` and `npm test`.

## Risks and open questions

- The editor's state comes from `HostView`; if the `/hosts` fetch fails, the schedule controls simply don't appear for that load (the page still works). Acceptable.
- The inside/outside label can lag a window boundary by up to a minute (the server re-evaluates on its 60 s tick), same as scheduling itself.
- The form doesn't show the instance's actual zone name; the help text points to Settings. Fetching `/settings` for it isn't worth the extra request.
