# #176 Move AI provider usage limits to the Connections page

## Context

Settings should hold Workshop's own settings only. The first pass on this branch (commit 69be4a0) moved each Claude subscription's 5-hour, weekly and burndown limits from Settings to that connection on the Connections page (`UsageLimits` in `client/src/pages/Connections.tsx`, saving through the existing `PUT /api/usage/limits/:id`). Keep that work.

Review feedback: the API billing limits must move too. Each AI connection shows the limit that applies to it: subscription limits for a subscription token, API billing limits for an API key. Today the API caps (`apiRunCapUsd`, `apiDailyCapUsd`) are global settings. They are read in `spend.ts`, `scheduler/gates.ts`, `scheduler/loop.ts` (through `apiCapBlock`), `scheduler/runner.ts`, `http/api.ts` and `http/openapi.ts`. They have to become per connection, and the daily spend has to be counted per connection.

## Approach

Follow the precedent of the earlier per-subscription limits change (migration 'Usage limits per Claude connection', the `PUT /settings` 400 pointer, the docs note in `docs/api.md`):

- Store the two caps as columns on `connections`. The migration copies the current global values into every connection and removes them from the settings JSON.
- **Launch gate.** An API-billed agent uses the first connection in your order that has an API key, offers the model, and has spent less today than its own daily cap. If every such connection is over its cap, the queue shows the first one's reason. This mirrors how subscriptions fall through to the next one in your order, and reuses `pickSubscription`, which is just "first unblocked, else the first one's reason". Without the fall-through, a capped first key would block API agents even when a second key has budget left.
- **Per-run budget.** It comes from the run's own connection.
- **Projections.** The Usage page forecast keeps its shape. `dailyCapUsd` becomes the sum of the daily caps of the connections with an API key, which is the most the queue can spend in a day.
- **Connections page.** A model connection with a subscription token shows "Subscription limits", which is the existing editor. One with an API key shows "API billing limits" (per run and per day, plus today's spend). A connection with both credentials shows both, because both billings can use it.

## Changes

**`server/src/db.ts`**: add a new entry at the end of `MIGRATIONS`:
```sql
-- API billing caps per Claude connection (were global settings).
ALTER TABLE connections ADD COLUMN api_run_cap_usd REAL NOT NULL DEFAULT 5;
ALTER TABLE connections ADD COLUMN api_daily_cap_usd REAL NOT NULL DEFAULT 20;
UPDATE connections SET
  api_run_cap_usd = COALESCE((SELECT json_extract(value, '$.apiRunCapUsd') FROM settings WHERE key = 'settings'), 5),
  api_daily_cap_usd = COALESCE((SELECT json_extract(value, '$.apiDailyCapUsd') FROM settings WHERE key = 'settings'), 20);
UPDATE settings SET value = json_remove(value, '$.apiRunCapUsd', '$.apiDailyCapUsd') WHERE key = 'settings';
```

**`server/src/api-types.ts`**
- Remove `apiRunCapUsd` and `apiDailyCapUsd` from `Settings`.
- Add `ApiCaps { perRunUsd: number; dailyUsd: number }` and `ApiCapView { connectionId: number; connectionName: string; caps: ApiCaps; spentTodayUsd: number }`.
- In `Usage`, replace `apiRunCapUsd` and `apiDailyCapUsd` with `apiCaps: ApiCapView[]`. Keep `apiSpendTodayUsd`, the total over all connections.

**`server/src/settings.ts`**: remove the two fields from `DEFAULT_SETTINGS`.

**`server/src/providers/index.ts`**
- `Row` gains `api_run_cap_usd` and `api_daily_cap_usd`. `Connection` gains `apiCaps: ApiCaps`, documented as "only connections with an API key use them", and `fromRow` maps it.
- Add `setApiCaps(id, caps)`, which runs the UPDATE and then `publish('allowance')` like `setLimits`.
- Add `hasApiKey = (c) => Boolean(c && c.kind === 'model' && c.secret.apiKey)` next to `hasSubscription`.

**`server/src/allowance.ts`**
- `apiSpendSince(since, connectionId?)`: with an id, add `AND model_connection_id = ?`.
- Add `apiCapViews(since): ApiCapView[]`. It lists `listConnections('model').filter(hasApiKey)` in your order, each with its caps and its own spend since `since`.

**`server/src/scheduler/gates.ts`**: `apiCapBlock(spentTodayUsd, dailyCapUsd, name)` returns `` `${name}'s API spend today $X reached its $Y daily limit` `` or null. It no longer takes `Settings`.

**`server/src/scheduler/loop.ts`**
- `apiConnectionFor(model, spentToday: (id) => number)`: take every connection that offers the model, as now, and map each to `{ id, block: apiCapBlock(spentToday(c.id), c.apiCaps.dailyUsd, c.name), failing: false }`. Pass the list to `pickSubscription`.
- In `buildQueue`, compute each connection's spend today once, before the loop, for example with a `GROUP BY model_connection_id` query or a small cache around `apiSpendSince`, instead of the single `spentToday`.
- The blocked text for "no connection offers the model" stays as it is. When the pick has a block, `blockedBy` is that block, and `modelConnectionId` is still set to the picked id, as it is today.

**`server/src/scheduler/runner.ts`**
- `runSpec`: set `MAX_BUDGET_USD` from `model.apiCaps.perRunUsd`.
- `describeError`: takes the run cap as a parameter. The caller looks it up from the run's connection, and uses "Reached the per-run API budget." if the connection was removed

**`server/src/spend.ts`** (around line 284): `dailyCapUsd` becomes the sum of `c.apiCaps.dailyUsd` over `listConnections('model').filter(hasApiKey)`.

**`server/src/http/api.ts`**
- `GET /usage`: return `apiCaps: apiCapViews(dayStart)` and drop the two cap fields.
- Add `PUT /usage/api-caps/:connectionId` on `apiRouter`:
  - `check(hasApiKey(c), "That isn't a Claude connection with an API key.", 404)`.
  - Body `{ perRunUsd?, dailyUsd? }`, validated with `num(…, 'Limit per run', 0, 1000)` and `num(…, 'Limit per day', 0, 10000)`. Fields left out keep their current value.
  - Calls `setApiCaps` and then `kick()`, and answers with that connection's `ApiCapView`.
- `PUT /settings`: replace the two cap lines with `check(b.apiRunCapUsd === undefined && b.apiDailyCapUsd === undefined, 'API billing limits are set per connection now: PUT /api/usage/api-caps/:connectionId.')`.

**`server/src/http/openapi.ts`**
- Remove the caps from the `Settings` and `Usage` schemas, and add `apiCaps: array(ref('ApiCapView'))` to `Usage`.
- Add `ApiCaps` and `ApiCapView` schemas, and the new path with errors `[400, 403, 404]`.
- Update the `/usage` summary: "…and today's API spend against each API key's limits."

**`server/src/providers/anthropic/index.ts`**: change the API key help text to "…Workshop limits spend per run and per day; set them under this connection."

**`client/src/pages/Connections.tsx`**
- Rename the `UsageLimits` heading to "Subscription limits".
- Add `ApiLimits({ caps }: { caps: ApiCapView })`, built like `UsageLimits`:
  - its own draft, Save button and saved/error state;
  - heading "API billing limits";
  - two number fields: "Limit per run (USD)" (step 0.5, max 1000) and "Limit per day (USD)" (step 1, max 10000, help "API-billed agents stop starting on this key once today's runs reach this. The next key in your order takes over."), and a muted "Spent today: $X." line (use `money` from `format.ts` if it fits);
  - "Save limits" PUTs `/usage/api-caps/:id`.
- Generalise `LimitField` to take `max` and `step` instead of the fixed 0–100, or add a second small field.
- In `Connections`, build `extra` for model connections as a fragment holding `UsageLimits` when the connection has an `allowance` entry and `ApiLimits` when it has an `apiCaps` entry. GitHub keeps `Installations`.

**`client/src/pages/Settings.tsx`**: remove the "API billing" panel, and `NumberField` if nothing else uses it any more.

**Docs**
- `docs/api.md`: add a curl example for `PUT /api/usage/api-caps/3`, update the `GET /api/usage` comment, and add a paragraph like the existing per-subscription note. It says that `PUT /api/settings` with `apiRunCapUsd` or `apiDailyCapUsd` returns 400, that `/api/usage` has `apiCaps` per connection instead of the two global fields, and that an API agent uses the first key in your order that's under its daily limit.
- `README.md:143`: say that API caps are per connection too.
- `server/AGENTS.md`: the `allowance.ts` row also covers API caps per connection.

## Data and interfaces

- **DB:** `connections.api_run_cap_usd` and `connections.api_daily_cap_usd` (REAL). The migration seeds them from the old settings.
- **API (breaking, documented):**
  - `Settings` loses `apiRunCapUsd` and `apiDailyCapUsd`. `PUT /api/settings` with either returns 400 with the pointer message.
  - `Usage` loses `apiRunCapUsd` and `apiDailyCapUsd` and gains `apiCaps: ApiCapView[]`.
  - New route `PUT /api/usage/api-caps/:connectionId` returns `ApiCapView`. It refuses read-only tokens like any other PUT on `apiRouter`.
- `UsageHistory.projection.api.dailyCapUsd` keeps its field, now holding the sum of the per-connection daily caps.

## Tests

Write each new test so that it fails first:
- `server/test/gates.test.ts`: `apiCapBlock` returns null under the cap, and the connection's name and cap at or over it.
- `server/test/pipeline.test.ts`, next to "picks the connection from the model alone…":
  - With two API connections, the first picks while it's under its daily cap.
  - Once runs on the first reach its `api_daily_cap_usd`, the queue picks the second. Insert `runs` rows with `billing='api'`, `cost_usd` and `model_connection_id`, or set the cap to 0.
  - With both over their caps, `blockedBy` is the first one's reason.
  - `runSpec` sets `MAX_BUDGET_USD` from the run's connection. Assert on the fake Docker env at line ~670, where the run is launched with `billing: 'api'`.
- `server/test/api.test.ts`:
  - `PUT /usage/api-caps/:id` saves the fields you send and keeps the rest, validates the ranges (400), returns 404 for a host, a subscription-only connection and an unknown id, and refuses a read-only token.
  - `GET /usage` lists `apiCaps` only for connections with a key.
  - `PUT /settings` with `apiRunCapUsd` or `apiDailyCapUsd` returns the pointer error.
  - Update "reports usage with the caps" (line ~506), which still reads the caps from `/settings`.
  - The migration test that opens an old database (near "points old scripts…") checks that caps saved in the old settings JSON land on connections and leave the settings.
- `server/test/spend.test.ts`: replace `saveSettings({ apiDailyCapUsd: 20 })` (lines 208 and 315) with a connection that has an API key and `setApiCaps`. Assert that `dailyCapUsd` is the sum over connections.
- Run `npm run typecheck` and `npm test`.
- In the browser (`npm run build`, then the server, then Playwright), check the Connections page with three connections: one subscription only, one API key only, and one with both. Each shows the right editor or editors and saves. Settings no longer has the API billing panel. Save a screenshot to `/work/media/` at desktop and phone widths.

## Risks and open questions

- **Breaking API change** for scripts that read or write the global caps. This is the same treatment as `fiveHourMax` and `weeklyMax`: a clear 400 and a note in `docs/api.md`.
- **Fall-through raises the total daily API spend.** Two keys with a $20 cap each can spend up to $40 a day, where the global cap allowed $20. The migration copies the old cap onto every connection, so users with several keys could spend more after upgrading. The docs note and the help text say so. If the owner wants a hard total as well, that would be a separate setting. I didn't add one, because the feedback asks for limits on each connection.
- A connection with both credentials shows two editors. That is still "whichever is relevant": both billings use it.
- Changing a key's per-run cap affects runs that start afterwards. A run under way keeps the budget it started with, because `--max-budget-usd` is fixed when the run starts.
