// The automatic 5-hour start limit (#257): the pause limit less what the running agents, and the next one, are
// expected to use, and where the newest agents give way so the older ones can finish (#260). Pure: no database, no clock.
// allowance.ts feeds it readings, run lengths and the count.
import type { AllowanceView, AutoStart } from './api-types.ts';
import { MAX_PAIR_GAP_MS, SAME_WINDOW_MS, type Reading } from './burndown.ts';

const HOUR = 3600_000;
/** 5-hour points an agent uses an hour, and the hours it has left, before Workshop has measured them, and how many hours of agents running they weigh as. */
export const PRIOR_POINTS_PER_HOUR = 8;
export const PRIOR_HOURS_LEFT = 0.5;
export const PRIOR_AGENT_HOURS = 5;

/** What an agent is expected to use, learned per subscription. */
export interface AgentUse {
  pointsPerHour: number;
  hoursLeft: number;
}

/**
 * 5-hour points per agent-hour, from consecutive readings (oldest first) with agents running at both ends.
 * The rise counts from the window's highest reading so far: agents report out of order, and measuring from a
 * late, lower reading would count the same use twice.
 */
export function pointsPerAgentHour(readings: Pick<Reading, 'ts' | 'five' | 'fiveResets' | 'active'>[]): number {
  let points = 0;
  let hours = 0;
  let high = 0;
  let last: { ts: number; resets: number; active: number | null } | null = null;
  for (const r of readings) {
    if (r.five === null || r.fiveResets === null) continue;
    if (last && Math.abs(r.fiveResets - last.resets) < SAME_WINDOW_MS) {
      const dt = r.ts - last.ts;
      if (dt > 0 && dt <= MAX_PAIR_GAP_MS && last.active && r.active) {
        points += Math.max(0, r.five - high);
        hours += (((last.active + r.active) / 2) * dt) / HOUR;
      }
      high = Math.max(high, r.five);
    } else high = r.five;
    last = { ts: r.ts, resets: r.fiveResets, active: r.active };
  }
  return (PRIOR_POINTS_PER_HOUR * PRIOR_AGENT_HOURS + points) / (PRIOR_AGENT_HOURS + hours);
}

/**
 * How much longer an agent seen running at a random moment runs, on average, from how long finished runs took (in
 * hours). A long run is more likely to be the one you see, so this is well over half the mean length.
 */
export function hoursLeft(lengths: number[]): number {
  let sum = 0;
  let squares = 0;
  for (const t of lengths) {
    sum += t;
    squares += t * t;
  }
  return (PRIOR_HOURS_LEFT * PRIOR_AGENT_HOURS + squares / 2) / (PRIOR_AGENT_HOURS + sum);
}

/** The start limit with `running` agents under way: room under the pause limit for each of them and one more. */
export function startLimit(o: { stop: number; running: number; use: AgentUse; resetsAt: number | null; now: number }): Pick<AutoStart, 'limit' | 'perAgent'> {
  // Use after the reset doesn't count against this window.
  const untilReset = o.resetsAt !== null && o.resetsAt > o.now ? (o.resetsAt - o.now) / HOUR : Infinity;
  // At most half, so one agent can always start while usage is low, however much agents seem to use.
  const perAgent = Math.min(o.stop / 2, o.use.pointsPerHour * Math.min(o.use.hoursLeft, untilReset));
  return { limit: Math.floor(o.stop - (o.running + 1) * perAgent), perAgent };
}

/**
 * The 5-hour limit a running agent pauses at, with `ahead` agents to finish before it: where those alone are expected
 * to use the rest. Nothing is ahead of the oldest, so it carries on to the pause limit. An agent starts one agent's
 * points below where it gives way, so one that has just started or resumed isn't paused at once.
 */
export const giveWayLimit = (stop: number, ahead: number, perAgent: number): number => Math.max(0, stop - ahead * perAgent);

/**
 * The 5-hour limit an agent paused for its usage resumes under: room for the `running` agents and for it. When it
 * takes the `place` of one that finished, it's enough that it wouldn't give way at once, so each agent that finishes
 * brings one back.
 */
export const resumeLimit = (stop: number, running: number, perAgent: number, place: boolean): number => (place ? giveWayLimit(stop, running, perAgent) : stop - (running + 1) * perAgent);

/** The 5-hour limit to size and project a whole window against: a fixed start limit, or the pause limit when the start limit moves with the agents running. */
export const fiveHourTarget = (a: Pick<AllowanceView, 'limits' | 'autoStart'>): number => (a.autoStart ? a.limits.fiveHourStop : a.limits.fiveHour);
