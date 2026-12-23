import type { AllowanceView, ApiCapView, AutoStart, Burndown, BurndownWeek, HostSchedule, Limits, UsageWindow } from './api-types.ts';
import { burndownCeiling, heldHours, learnRates, nextMargin, SAME_WINDOW_MS, WEEK_HOURS, type Rates, type Reading } from './burndown.ts';
import { all, one, run } from './db.ts';
import { publish } from './events.ts';
import { getConnection, hasApiKey, hasSubscription, listConnections, setBurndownMargin } from './providers/index.ts';
import type { RunRow } from './runs.ts';
import { getSettings } from './settings.ts';
import { hoursLeft, pointsPerAgentHour, startLimit, type AgentUse } from './start-limit.ts';

/** What a new connection starts with, and what a run judges by when its connection is gone. */
export const DEFAULT_LIMITS: Limits = { fiveHour: 70, fiveHourStop: 85, weekly: 80 };

interface SampleRow {
  ts: number;
  five_hour: number | null;
  five_hour_resets: number | null;
  seven_day: number | null;
  seven_day_resets: number | null;
  blocked_until: number | null;
}

const window = (pct: number | null, resetsAt: number | null): UsageWindow | null => (pct === null ? null : { pct, resetsAt });

export function allowanceOf(connectionId: number, name = ''): AllowanceView {
  const probe = one<SampleRow>("SELECT * FROM allowance_samples WHERE connection_id = ? AND source = 'probe' ORDER BY ts DESC, rowid DESC LIMIT 1", connectionId);
  const block = one<{ blocked_until: number }>(
    "SELECT blocked_until FROM allowance_samples WHERE connection_id = ? AND source = 'limit' ORDER BY ts DESC, rowid DESC LIMIT 1",
    connectionId,
  );
  const tokensSince = (ms: number) =>
    one<{ n: number | null }>('SELECT SUM(input_tokens + output_tokens) AS n FROM spend WHERE connection_id = ? AND ts >= ?', connectionId, Date.now() - ms)?.n ?? 0;
  const conn = getConnection(connectionId);
  const set = conn?.limits ?? DEFAULT_LIMITS;
  const fiveHour = probe ? window(probe.five_hour, probe.five_hour_resets) : null;
  const autoStart = conn?.fiveHourAuto ? autoStartOf(connectionId, set, fiveHour) : null;
  const limits = autoStart ? { ...set, fiveHour: Math.max(0, autoStart.limit) } : set;
  return {
    connectionId,
    connectionName: name,
    fiveHour,
    sevenDay: probe ? window(probe.seven_day, probe.seven_day_resets) : null,
    sampledAt: probe?.ts ?? null,
    blockedUntil: block && block.blocked_until > Date.now() ? block.blocked_until : null,
    unknown: Boolean(probe) && probe!.five_hour === null && probe!.seven_day === null,
    tokens: { fiveHour: tokensSince(5 * 3600_000), sevenDay: tokensSince(7 * 86400_000) },
    limits,
    autoStart,
    burndown: burndownOf(connectionId),
  };
}

/**
 * The 5-hour start limit for the agents under way. The count is live, so each launch lowers it for the next. Agents
 * paused to let older ones finish still count, and while any waits the limit stays at or below where it was when they
 * paused: otherwise each agent that finishes would make room for a new one ahead of them.
 */
function autoStartOf(connectionId: number, set: Limits, fiveHour: UsageWindow | null): AutoStart {
  const now = Date.now();
  const running = one<{ n: number }>("SELECT COUNT(*) AS n FROM runs WHERE model_connection_id = ? AND billing = 'subscription' AND status IN ('starting', 'running')", connectionId)!.n;
  const waiting = one<{ n: number; held: number | null }>(
    "SELECT COUNT(*) AS n, MIN(held_start_limit) AS held FROM runs WHERE model_connection_id = ? AND status = 'paused' AND pause_reason = 'throttle'",
    connectionId,
  )!;
  const { limit, perAgent } = startLimit({ stop: set.fiveHourStop, running: running + waiting.n, use: agentUseOf(connectionId, now), resetsAt: fiveHour?.resetsAt ?? null, now });
  return { limit: Math.min(limit, waiting.held ?? limit), running, throttled: waiting.n, perAgent, fixed: set.fiveHour };
}

/**
 * How many of its subscription's running agents finish before this one: those that started earlier, and those you let
 * past your limits, which never pause for them.
 */
export function agentsAhead(r: Pick<RunRow, 'id' | 'model_connection_id' | 'started_at'>): number {
  return one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM runs LEFT JOIN tickets ON tickets.id = runs.ticket_id LEFT JOIN tasks ON tasks.id = runs.task_id
     WHERE runs.model_connection_id = ? AND runs.billing = 'subscription' AND runs.status IN ('starting', 'running') AND runs.id != ?
       AND ((runs.started_at, runs.id) < (?, ?) OR COALESCE(tickets.bypass_limits, tasks.bypass_limits, 0) = 1)`,
    r.model_connection_id,
    r.id,
    r.started_at,
    r.id,
  )!.n;
}

const HOUR = 3600_000;
const WEEK = WEEK_HOURS * HOUR;
/** How far back the rates and closed weeks look. Readings are kept a day longer. */
const LEARN_MS = 14 * 86400_000;
export const SAMPLE_RETENTION_MS = 15 * 86400_000;
const RATES_TTL_MS = 10 * 60_000;
const BURNDOWN_TTL_MS = 60_000;

const ratesCache = new Map<number, { at: number; rates: Rates }>();
const useCache = new Map<number, { at: number; use: AgentUse }>();
const burndownCache = new Map<number, { at: number; fiveHourLimit: number; value: Burndown }>();

/** Clears the cached burndown of one connection, or of all; the rates stay cached. */
export function forgetBurndown(connectionId?: number) {
  if (connectionId === undefined) burndownCache.clear();
  else burndownCache.delete(connectionId);
}

/** Clears the cached rates as well: for tests that rewrite readings. */
export function forgetRates() {
  ratesCache.clear();
  useCache.clear();
  burndownCache.clear();
}

const fresh = (at: number, now: number, ttl: number) => at <= now && now - at < ttl;

function readings(connectionId: number, since: number): (Reading & { bound: string | null })[] {
  return all<Reading & { bound: string | null }>(
    `SELECT ts, five_hour AS five, five_hour_resets AS fiveResets, seven_day AS week, seven_day_resets AS weekResets, active, ceiling, burndown, bound
     FROM allowance_samples WHERE connection_id = ? AND source = 'probe' AND ts >= ? ORDER BY ts, rowid`,
    connectionId,
    since,
  );
}

function ratesOf(connectionId: number, now: number): Rates {
  const hit = ratesCache.get(connectionId);
  if (hit && fresh(hit.at, now, RATES_TTL_MS)) return hit.rates;
  const rates = learnRates(readings(connectionId, now - LEARN_MS));
  ratesCache.set(connectionId, { at: now, rates });
  return rates;
}

/** What this subscription's agents use, from its readings, and how long runs on any subscription last. */
function agentUseOf(connectionId: number, now: number): AgentUse {
  const hit = useCache.get(connectionId);
  if (hit && fresh(hit.at, now, RATES_TTL_MS)) return hit.use;
  // A run cancelled while paused ended when it paused. One that paused before paused_ms was recorded can't be timed.
  const lengths = all<{ ms: number }>(
    `SELECT COALESCE(paused_at, ended_at) - started_at - paused_ms AS ms FROM runs
     WHERE billing = 'subscription' AND ended_at >= ? AND NOT (resumes > continuations AND paused_ms = 0)`,
    now - LEARN_MS,
  );
  const use = { pointsPerHour: pointsPerAgentHour(readings(connectionId, now - LEARN_MS)), hoursLeft: hoursLeft(lengths.map((r) => Math.max(0, r.ms) / HOUR)) };
  useCache.set(connectionId, { at: now, use });
  return use;
}

/** The latest reading's weekly reset, or null without a weekly reading. */
const latestWeeklyReset = (connectionId: number) =>
  one<{ r: number | null; w: number | null }>(
    "SELECT seven_day_resets AS r, seven_day AS w FROM allowance_samples WHERE connection_id = ? AND source = 'probe' ORDER BY ts DESC, rowid DESC LIMIT 1",
    connectionId,
  );

/** A subscription's weekly burndown now. Cached for a minute: in that time the line moves less than 0.1 points. */
export function burndownOf(connectionId: number): Burndown {
  const now = Date.now();
  const conn = getConnection(connectionId);
  const set = conn?.limits ?? DEFAULT_LIMITS;
  const fiveHourLimit = conn?.fiveHourAuto ? set.fiveHourStop : set.fiveHour;
  const enabled = Boolean(conn?.burndown);
  const hit = burndownCache.get(connectionId);
  if (hit && hit.fiveHourLimit === fiveHourLimit && hit.value.enabled === enabled && fresh(hit.at, now, BURNDOWN_TTL_MS)) return hit.value;
  const rates = ratesOf(connectionId, now);
  const latest = latestWeeklyReset(connectionId);
  const line = burndownCeiling({
    now,
    resetsAt: latest?.w != null ? latest.r : null,
    margin: conn?.burndownMargin ?? 3,
    rates,
    fiveHourLimit,
    schedules: listConnections('environment').map((c) => (c.config as { schedule?: HostSchedule }).schedule ?? null),
    timeZone: getSettings().timezone,
  });
  const value: Burndown = {
    enabled,
    ceiling: line.ceiling === null ? null : Math.round(line.ceiling * 10) / 10,
    target: line.target,
    otherPerHour: rates.otherPerHour,
    workshopPerHour: rates.workshopPerHour,
    duty: line.duty,
    bound: line.bound,
    basis: { otherHours: rates.otherHours, workshopHours: rates.workshopHours },
  };
  burndownCache.set(connectionId, { at: now, fiveHourLimit, value });
  return value;
}

/** A connection's usage readings since `since`, oldest first. */
export function allowanceSamples(connectionId: number, since: number): { ts: number; fiveHour: number | null; sevenDay: number | null; ceiling: number | null; burndown: boolean | null }[] {
  return all<{ ts: number; fiveHour: number | null; sevenDay: number | null; ceiling: number | null; burndown: number | null }>(
    "SELECT ts, five_hour AS fiveHour, seven_day AS sevenDay, ceiling, burndown FROM allowance_samples WHERE connection_id = ? AND source = 'probe' AND ts >= ? ORDER BY ts, rowid",
    connectionId,
    since,
  ).map((r) => ({ ...r, burndown: r.burndown === null ? null : Boolean(r.burndown) }));
}

/**
 * Writes how each ended weekly window went, once, and moves the margin of a subscription whose burndown was on
 * for most of it. Only windows that ended in the last week: older ones may have lost readings. Returns whether a margin changed.
 */
export function closeWeeks(now: number): boolean {
  let changed = false;
  for (const c of listConnections('model').filter(hasSubscription)) {
    const weeks: Reading[][] = [];
    for (const r of readings(c.id, now - LEARN_MS)) {
      if (r.week === null || r.weekResets === null) continue;
      const last = weeks[weeks.length - 1];
      if (last && Math.abs(last[last.length - 1].weekResets! - r.weekResets) < SAME_WINDOW_MS) last.push(r);
      else weeks.push([r]);
    }
    let margin = c.burndownMargin;
    for (const week of weeks) {
      const resetsAt = week[week.length - 1].weekResets!;
      if (resetsAt > now || resetsAt <= now - WEEK) continue;
      if (one('SELECT 1 FROM burndown_weeks WHERE connection_id = ? AND resets_at > ? AND resets_at < ?', c.id, resetsAt - SAME_WINDOW_MS, resetsAt + SAME_WINDOW_MS)) continue;
      const on = week.filter((r) => r.burndown === 1).length;
      const result = {
        enabled: on * 2 > week.length,
        finalPct: Math.max(...week.map((r) => r.week!)),
        heldHours: heldHours(week),
        blocked: Boolean(
          one("SELECT 1 FROM allowance_samples WHERE connection_id = ? AND source = 'limit' AND blocked_until > ? AND blocked_until < ?", c.id, resetsAt - HOUR, resetsAt + HOUR),
        ),
      };
      const after = nextMargin(margin, result);
      const rates = ratesOf(c.id, now);
      run(
        `INSERT INTO burndown_weeks (connection_id, resets_at, enabled, final_pct, held_hours, blocked, margin_before, margin_after, other_per_hour, workshop_per_hour, five_per_hour)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        c.id,
        resetsAt,
        Number(result.enabled),
        result.finalPct,
        result.heldHours,
        Number(result.blocked),
        margin,
        after,
        rates.otherPerHour,
        rates.workshopPerHour,
        rates.fivePerHour,
      );
      margin = after;
    }
    if (margin !== c.burndownMargin) {
      setBurndownMargin(c.id, margin);
      forgetBurndown(c.id);
      changed = true;
    }
  }
  return changed;
}

/** A subscription's closed weeks, newest first. */
export function burndownWeeks(connectionId: number, n = 8): BurndownWeek[] {
  return all<{ resets_at: number; enabled: number; final_pct: number | null; held_hours: number; blocked: number; margin_before: number; margin_after: number }>(
    'SELECT * FROM burndown_weeks WHERE connection_id = ? ORDER BY resets_at DESC LIMIT ?',
    connectionId,
    n,
  ).map((w) => ({
    resetsAt: w.resets_at,
    enabled: Boolean(w.enabled),
    finalPct: w.final_pct,
    heldHours: w.held_hours,
    blocked: Boolean(w.blocked),
    marginBefore: w.margin_before,
    marginAfter: w.margin_after,
  }));
}

/** Allowance for every Claude connection that has a subscription token. */
export function allowanceViews(): AllowanceView[] {
  return listConnections('model')
    .filter(hasSubscription)
    .map((c) => allowanceOf(c.id, c.name));
}

/**
 * Stores a usage reading with what the burndown needs to learn from it later: how many of this subscription's
 * agents were running, and the line in force. The cached line is only re-made when the weekly reset moves.
 */
export function recordProbe(connectionId: number, fiveHour: UsageWindow | null, sevenDay: UsageWindow | null) {
  const before = latestWeeklyReset(connectionId);
  const active = one<{ n: number }>("SELECT COUNT(*) AS n FROM runs WHERE model_connection_id = ? AND status = 'running' AND step = 'run'", connectionId)!.n;
  const { lastInsertRowid } = run(
    "INSERT INTO allowance_samples (connection_id, ts, source, five_hour, five_hour_resets, seven_day, seven_day_resets, active) VALUES (?, ?, 'probe', ?, ?, ?, ?, ?)",
    connectionId,
    Date.now(),
    fiveHour?.pct ?? null,
    fiveHour?.resetsAt ?? null,
    sevenDay?.pct ?? null,
    sevenDay?.resetsAt ?? null,
    active,
  );
  if ((before?.w != null ? before.r : null) !== (sevenDay ? sevenDay.resetsAt : null)) forgetBurndown(connectionId);
  const b = burndownOf(connectionId);
  run('UPDATE allowance_samples SET ceiling = ?, burndown = ?, bound = ? WHERE rowid = ?', b.ceiling, Number(b.enabled), b.bound, lastInsertRowid);
  publish('allowance');
}

/** Claude reported a usage limit mid-run: hold launches on this connection until it resets. */
export function recordLimit(connectionId: number, resetsAt: number) {
  run("INSERT INTO allowance_samples (connection_id, ts, source, blocked_until) VALUES (?, ?, 'limit', ?)", connectionId, Date.now(), resetsAt);
  publish('allowance');
}

/**
 * Ends the limit Claude reported on this connection, and the wait of the runs it paused, because a newer reading has
 * room. A limit reported after `since` is newer than that reading, so it stays. Returns whether anything was waiting.
 * The old limit's row is kept: the burndown learns from it.
 */
export function releaseLimit(connectionId: number, since: number): boolean {
  if (one("SELECT 1 FROM allowance_samples WHERE connection_id = ? AND source = 'limit' AND ts > ?", connectionId, since)) return false;
  const blocked = allowanceOf(connectionId).blockedUntil !== null;
  if (blocked) recordLimit(connectionId, Date.now());
  // Runs from before pause_reason existed have none, and were paused by a limit.
  const { changes } = run(
    "UPDATE runs SET resets_at = NULL WHERE model_connection_id = ? AND status = 'paused' AND COALESCE(pause_reason, 'limit') = 'limit' AND resets_at > ?",
    connectionId,
    Date.now(),
  );
  if (changes) publish('runs');
  return blocked || Number(changes) > 0;
}

export function apiSpendSince(since: number, connectionId?: number): number {
  if (connectionId === undefined) return one<{ total: number | null }>("SELECT SUM(cost_usd) AS total FROM runs WHERE billing = 'api' AND started_at >= ?", since)?.total ?? 0;
  return one<{ total: number | null }>("SELECT SUM(cost_usd) AS total FROM runs WHERE billing = 'api' AND started_at >= ? AND model_connection_id = ?", since, connectionId)?.total ?? 0;
}

/** Every API key's limits in your order, with what its runs spent since `since`. */
export function apiCapViews(since: number): ApiCapView[] {
  return listConnections('model').filter(hasApiKey).map((c) => ({ connectionId: c.id, connectionName: c.name, caps: c.apiCaps, spentTodayUsd: apiSpendSince(since, c.id) }));
}

