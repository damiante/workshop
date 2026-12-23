import { AGENT_SIZES, type AgentSize, type AllowanceView, type HostSchedule, type Limits, type Topic, type Push, type RepoSelection, type Settings, type UsageWindow } from '../api-types.ts';
import { label, nextStep, parseLabels, type Step } from '../workflow/labels.ts';

/** Whether Workshop may work on a ticket: always for a whole-backlog repository, otherwise only when nominated. */
export function inScope(selection: RepoSelection, labels: string[]): boolean {
  return selection === 'all' || labels.includes(label.nominated);
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const formatters = new Map<string, Intl.DateTimeFormat>();

export function localTime(now: Date, timeZone: string): { day: number; minutes: number } {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(timeZone, format);
  }
  const parts = format.formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return { day: WEEKDAYS.indexOf(part('weekday')), minutes: Number(part('hour')) * 60 + Number(part('minute')) };
}

/** Local midnight today in the time zone, as epoch milliseconds. */
export function startOfDay(now: number, timeZone: string) {
  const { minutes } = localTime(new Date(now), timeZone);
  return now - minutes * 60_000 - (now % 60_000);
}

const toMinutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

/** start === end means all day; start > end spans midnight and belongs to the day it starts on. */
export function withinHours(s: Omit<HostSchedule, 'timezone'> & { timezone: string }, now: Date): boolean {
  const { day, minutes } = localTime(now, s.timezone);
  const start = toMinutes(s.start);
  const end = toMinutes(s.end);
  if (start === end) return s.days.includes(day);
  if (start < end) return s.days.includes(day) && minutes >= start && minutes < end;
  return (s.days.includes(day) && minutes >= start) || (s.days.includes((day + 6) % 7) && minutes < end);
}

/** A host with no schedule is always in it. A schedule without a time zone uses the instance's. */
export function hostInSchedule(schedule: HostSchedule | null | undefined, timeZone: string, now: Date): boolean {
  return !schedule || withinHours({ ...schedule, timezone: schedule.timezone ?? timeZone }, now);
}

export function modeBlock(s: Pick<Settings, 'mode'>): string | null {
  return s.mode === 'paused' ? 'Workshop is paused' : null;
}

export function formatTime(ms: number, timeZone: string, now = Date.now()): string {
  const sameDay = Math.abs(ms - now) < 20 * 3600_000;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    ...(sameDay ? {} : { weekday: 'short' }),
  }).format(ms);
}

const resets = (w: UsageWindow | null, s: Pick<Settings, 'timezone'>, now: number) => (w?.resetsAt ? `, resets ${formatTime(w.resetsAt, s.timezone, now)}` : '');

/** A window whose reset time has passed counts as empty. */
const used = (w: UsageWindow | null, now: number) => (!w || (w.resetsAt !== null && w.resetsAt <= now) ? 0 : w.pct);

export const ALLOWANCE_MAX_AGE_MS = 10 * 60_000;

/**
 * Why the subscription allowance blocks a launch right now, or null. With `ignoreLimits` (a ticket you let
 * past your limits) only a limit Claude reported and a missing or stale reading hold it.
 */
export function allowanceBlock(a: AllowanceView | undefined, s: Settings, now: number, ignoreLimits = false): string | null {
  if (a?.blockedUntil && a.blockedUntil > now) return `Claude reported you're at or near a usage limit; resumes ${formatTime(a.blockedUntil, s.timezone, now)}`;
  if (!a?.sampledAt || now - a.sampledAt > ALLOWANCE_MAX_AGE_MS) return 'Checking allowance';
  if (ignoreLimits) return null;
  // Just after the weekly reset the reading is from last week: it reads 0% and the line is near 0, so without a
  // new reading every free slot would start at once.
  if (a.burndown?.enabled && a.sevenDay?.resetsAt != null && a.sevenDay.resetsAt <= now) return 'Checking allowance';
  return launchBlock(a, s, now);
}

/** Which of a subscription's limits holds a launch. An automatic start limit below 0 holds it even in an empty window. */
function launchBlock(a: AllowanceView, s: Settings, now: number): string | null {
  const burndown = a.burndown?.enabled ? a.burndown.ceiling : null;
  const over = thresholdBlock(a, a.limits, s, now, burndown)?.reason ?? null;
  const auto = a.autoStart;
  if (!auto || !a.fiveHour || used(a.fiveHour, now) <= auto.limit) return over;
  const n = auto.running + auto.throttled;
  const agents = `${n} ${n === 1 ? 'agent' : 'agents'} ${auto.throttled ? 'under way' : 'running'}`;
  const why = auto.limit < 0 ? `and the ${agents} may need the rest` : `over the ${a.limits.fiveHour}% start limit with ${agents}`;
  return `5-hour allowance at ${Math.round(used(a.fiveHour, now))}%, ${why}${resets(a.fiveHour, s, now)}`;
}

/**
 * The limits work under way stops at. Between the 5-hour start and pause limits, new agents wait while running
 * ones get the chance to finish: a pause outlasts the prompt cache, so the agent then pays to read its whole conversation again.
 */
export const stopLimits = (limits: Limits): Limits => ({ ...limits, fiveHour: limits.fiveHourStop });

/**
 * Which usage window is over these limits, or null: a subscription's own for a launch, its `stopLimits` for a running agent.
 * With a `burndown` line, the weekly window stops at the lower of it and the set limit.
 */
export function thresholdBlock(
  w: { fiveHour: UsageWindow | null; sevenDay: UsageWindow | null },
  limits: Pick<Limits, 'fiveHour' | 'weekly'>,
  s: Pick<Settings, 'timezone'>,
  now: number,
  burndown: number | null = null,
): { reason: string; resetsAt: number | null } | null {
  const five = used(w.fiveHour, now);
  if (five > limits.fiveHour) return { reason: `5-hour allowance at ${Math.round(five)}%${resets(w.fiveHour, s, now)}`, resetsAt: w.fiveHour?.resetsAt ?? null };
  const week = used(w.sevenDay, now);
  const resetsAt = w.sevenDay?.resetsAt ?? null;
  if (burndown !== null && burndown < limits.weekly && week > burndown) {
    return { reason: `Weekly allowance at ${Math.round(week)}%, over the burndown ceiling of ${Math.round(burndown)}%${resets(w.sevenDay, s, now)}`, resetsAt };
  }
  if (week > limits.weekly) return { reason: `Weekly allowance at ${Math.round(week)}%${resets(w.sevenDay, s, now)}`, resetsAt };
  return null;
}

/**
 * Whether a fresh reading shows room, so a limit Claude reported before it is out of date (you used a usage reset, or
 * changed plan). It must report the weekly window, or a weekly limit could be lifted on no evidence.
 */
export function hasRoom(w: { fiveHour: UsageWindow | null; sevenDay: UsageWindow | null }, limits: Limits, s: Pick<Settings, 'timezone'>, now: number): boolean {
  return w.sevenDay !== null && used(w.sevenDay, now) < 100 && used(w.fiveHour, now) < 100 && !thresholdBlock(w, limits, s, now);
}

/** Why a subscription waits while its usage check is failing and an agent already runs on it. */
export const ONE_AT_A_TIME = 'The usage check is failing, so one agent runs at a time until a reading comes in';

/**
 * Why a subscription blocks a launch while its usage check keeps failing, or null. Waiting for a fresh reading
 * would wait forever: an idle Workshop learns its usage only from the check, and a running agent reports it
 * itself. So one agent at a time may start, judged on the last reading (a window that has since reset counts as
 * empty). With no reading at all there is nothing to judge by, and it still waits.
 */
export function failingCheckBlock(a: AllowanceView | undefined, s: Settings, now: number, unfinished: number, ignoreLimits = false): string | null {
  if (!a?.sampledAt) return 'Checking allowance';
  if (a.blockedUntil && a.blockedUntil > now) return allowanceBlock(a, s, now, ignoreLimits);
  if (unfinished > 0) return ONE_AT_A_TIME;
  return ignoreLimits ? null : launchBlock(a, s, now);
}

/**
 * Which subscription a launch uses: the first in your order that isn't blocked. One that's still being checked is waited
 * for, unless its last check failed, so a broken token doesn't hold up the rest. With none free, the first one's reason stands.
 */
export function pickSubscription(pool: { id: number; block: string | null; failing: boolean }[]): { id: number; block: string | null } | null {
  for (const c of pool) {
    if (!c.block) return { id: c.id, block: null };
    if (c.block === 'Checking allowance' && !c.failing) return { id: c.id, block: c.block };
  }
  return pool[0] ? { id: pool[0].id, block: pool[0].block } : null;
}

export function apiCapBlock(spentTodayUsd: number, dailyCapUsd: number, name: string): string | null {
  return spentTodayUsd >= dailyCapUsd ? `${name}'s API spend today $${spentTodayUsd.toFixed(2)} reached its $${dailyCapUsd} daily limit` : null;
}

export interface HostLoad {
  id: number;
  healthy: boolean;
  /** Switched on for new agents. Off keeps the host connected and its running agents going. */
  available: boolean;
  /** Inside the host's schedule, so it may take new agents now; true with no schedule. Separate from `available`. */
  inSchedule: boolean;
  /** Slots and running agents by size. Small and large are present only when the host keeps slots for them. */
  pools: Partial<Record<AgentSize, Pool>> & { standard: Pool };
}

export interface Pool {
  slots: number;
  busy: number;
  /** Runs of a smaller size holding slots here because they borrowed them. */
  borrowed: number;
}

/** The pool an agent of this size runs in on a host: its own when the host keeps one, otherwise the standard one. */
export const poolFor = (h: Pick<HostLoad, 'pools'>, size: AgentSize): Pool => h.pools[size] ?? h.pools.standard;

/**
 * The pools an agent of this size may use on a host, its own first: its size's when the host keeps
 * one (standard otherwise), then the larger pools the host keeps. Never a smaller one.
 */
export function slotsFor(h: Pick<HostLoad, 'pools'>, size: AgentSize): AgentSize[] {
  const own = h.pools[size] ? size : 'standard';
  return [own, ...AGENT_SIZES.filter((k) => AGENT_SIZES.indexOf(k) > AGENT_SIZES.indexOf(own) && h.pools[k])];
}

const rank = (size: AgentSize) => AGENT_SIZES.indexOf(size);

const free = (h: Pick<HostLoad, 'pools'>, slot: AgentSize) => h.pools[slot]!.slots - h.pools[slot]!.busy;

/** The first pool with a free slot for an agent of this size on a host, its own first, or null. */
export function freeSlot(h: Pick<HostLoad, 'pools'>, size: AgentSize): AgentSize | null {
  return slotsFor(h, size).find((slot) => free(h, slot) > 0) ?? null;
}

/**
 * Where an agent of this size starts: a healthy, available host that is inside its schedule and the pool it holds there. Its own
 * pool on any host comes first (the host with the most free, then the lowest id). Only when every one
 * is full does it borrow the next larger pool, then the one after. A borrower skips a pool that a
 * larger ready candidate (a size in `waiting`) could use on that host, as its own or by borrowing,
 * so the larger job gets a contested slot first. Same-size and smaller candidates don't hold it back.
 */
export function place(hosts: HostLoad[], size: AgentSize = 'standard', waiting: AgentSize[] = []): { hostId: number; slot: AgentSize } | null {
  const usable = hosts.filter((h) => h.healthy && h.available && h.inSchedule);
  for (let round = 0; round < AGENT_SIZES.length; round++) {
    const options = usable.flatMap((h) => {
      const slot = slotsFor(h, size)[round];
      if (!slot || free(h, slot) <= 0) return [];
      if (round > 0 && waiting.some((w) => rank(w) > rank(size) && slotsFor(h, w).includes(slot))) return [];
      return [{ hostId: h.id, slot, free: free(h, slot) }];
    });
    options.sort((a, b) => b.free - a.free || a.hostId - b.hostId);
    if (options[0]) return { hostId: options[0].hostId, slot: options[0].slot };
  }
  return null;
}

/** "#2", "#2 and #5", "#2, #5 and #7". */
export function joinRefs(refs: string[]): string {
  return refs.length < 2 ? refs.join('') : `${refs.slice(0, -1).join(', ')} and ${refs[refs.length - 1]}`;
}

/** Why open blocking tickets hold a ticket back, or null. */
export function dependencyBlock(refs: string[]): string | null {
  return refs.length ? `Depends on ${joinRefs(refs)}` : null;
}

/** For each ticket, the explicitly prioritised tickets that wait on it, directly or through others (sorted). Keys are `owner/repo#n`, lower case. */
export function implicitPriority(nodes: { key: string; prioritised: boolean; blockers: string[] }[]): Map<string, string[]> {
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const found = new Map<string, Set<string>>();
  for (const root of nodes) {
    if (!root.prioritised) continue;
    // Iterative DFS with its own visited set, so cycles and shared blockers end.
    const seen = new Set([root.key]);
    const stack = [...root.blockers];
    while (stack.length) {
      const key = stack.pop()!;
      const node = byKey.get(key);
      if (!node || seen.has(key)) continue;
      seen.add(key);
      if (!found.has(key)) found.set(key, new Set());
      found.get(key)!.add(root.key);
      stack.push(...node.blockers);
    }
  }
  return new Map([...found].map(([k, v]) => [k, [...v].sort()]));
}

/**
 * The higher-priority repos whose queued tickets go ahead of one in a repo of this priority. It only
 * orders the queue: a ticket that fits a free slot nothing ahead of it can use still starts.
 */
export function priorityAhead(priority: number, queued: { repo: string; priority: number }[]): string[] {
  return [...new Set(queued.filter((q) => q.priority > priority).map((q) => q.repo))];
}

/**
 * How many distinct open tickets wait on each ticket, directly or through others. Keys and blockers
 * are `refKey`s; blockers Workshop doesn't know are skipped, and in a cycle no ticket counts itself.
 * Only tickets something waits on are in the result.
 */
export function waitingCounts(nodes: { key: string; blockers: string[] }[]): Map<string, number> {
  const known = new Set(nodes.map((n) => n.key));
  const dependents = new Map<string, string[]>();
  for (const n of nodes) {
    for (const b of new Set(n.blockers)) {
      if (!known.has(b) || b === n.key) continue;
      if (!dependents.has(b)) dependents.set(b, []);
      dependents.get(b)!.push(n.key);
    }
  }
  const counts = new Map<string, number>();
  for (const root of dependents.keys()) {
    // Iterative DFS over the reverse edges, with its own visited set, so cycles and diamonds end.
    const seen = new Set([root]);
    const stack = [...dependents.get(root)!];
    while (stack.length) {
      const key = stack.pop()!;
      if (seen.has(key)) continue;
      seen.add(key);
      stack.push(...(dependents.get(key) ?? []));
    }
    counts.set(root, seen.size - 1);
  }
  return counts;
}

/** Finish work in flight before starting new work. */
export function stepPriority(step: Step): number {
  if (step.kind === 'merge') return 0;
  if (step.agent === 'merge') return 0;
  if (step.agent === 'implement' || step.agent === 'code-review' || step.mode === 'delta') return 1;
  if (step.agent === 'design-review') return 2;
  if (step.agent === 'design' || step.agent === 'build') return 3;
  return 4;
}

/**
 * Whether a hand push is finished. Both kinds end where Workshop would wait for you anyway
 * (review, a question, skip, failed, closed); a stage push also ends once the stage changes.
 */
export function pushEnded(push: Push, pushStage: string | null, labels: string[], open: boolean): boolean {
  const state = parseLabels(labels);
  if (!nextStep(state, open)) return true;
  return push === 'stage' && (state.stage ?? 'new') !== pushStage;
}

/** Why a push can't start on this ticket, or null. */
export function pushRefusal(t: { labels: string[]; open: boolean; running: boolean }, scope: Push): string | null {
  const state = parseLabels(t.labels);
  if (!t.open) return 'This ticket is closed.';
  if (state.failed) return 'Remove the workshop/failed label first, then push it again.';
  if (state.skip) return 'Workshop skipped this ticket. Remove the workshop/skip label first.';
  if (state.needsInfo) return 'An agent asked a question. Answer it and remove the workshop/needs-info label first.';
  if (state.stage === 'pr-review') return 'This is waiting for your review. Approve the pull request or request changes on GitHub first.';
  if (scope === 'stage' && t.running) return 'An agent is already working on this stage.';
  return null;
}

/** What changes with the clock alone, as fingerprints: compared between ticks to know what to announce. */
export interface ClockState {
  blocks: string;
  queue: string;
  hosts: string;
}

/** Topics whose views changed since the previous tick without any write announcing it. */
export function clockTopics(prev: ClockState | null, next: ClockState): Topic[] {
  if (!prev) return [];
  const out: Topic[] = [];
  if (prev.blocks !== next.blocks) out.push('allowance');
  if (prev.queue !== next.queue) out.push('tickets');
  if (prev.hosts !== next.hosts) out.push('connections');
  return out;
}

/** Output lines that mean a container couldn't reach the network (git and curl wording), as opposed to a refusal or a missing repository. */
const NETWORK_PROBLEM = /could not resolve host|temporary failure in name resolution|name or service not known|network is unreachable|no route to host|connection timed out|failed to connect to|could not connect to server|connection reset by peer/i;

/** The first line that shows a container had no network (DNS, route or connection), cleaned up, or null. */
export function hostNetworkProblem(lines: string[]): string | null {
  const line = lines.find((l) => NETWORK_PROBLEM.test(l));
  return line ? line.replace(/^(?:fatal:|error:|curl: \(\d+\))\s*/i, '').trim() : null;
}

/** Minutes between publish retries: 1, 5, 15, then every 30. */
const PUBLISH_RETRY_MIN = [1, 5, 15, 30];
export const publishRetryMinutes = (retries: number) => PUBLISH_RETRY_MIN[Math.min(retries, PUBLISH_RETRY_MIN.length - 1)];
/** How long publishing may keep failing on temporary errors before the run fails. */
export const PUBLISH_GIVE_UP_MS = 6 * 3600_000;
const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT']);

/** GitHub refused for its rate limit: a 429, or a 403 that says the quota is used up or to retry later. */
export function isRateLimited(err: unknown): boolean {
  const e = err as { status?: unknown; response?: { headers?: Record<string, unknown> } } | null;
  if (e?.status === 429) return true;
  const h = e?.response?.headers ?? {};
  return e?.status === 403 && (String(h['x-ratelimit-remaining']) === '0' || h['retry-after'] !== undefined);
}

/** A GitHub 5xx or rate limit, or a network error: worth retrying later rather than failing the run. */
export function isTransient(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { status?: unknown; code?: unknown; name?: unknown; cause?: unknown };
  if (typeof e.status === 'number') return e.status >= 500 || isRateLimited(err);
  const cause = typeof e.cause === 'object' && e.cause !== null ? (e.cause as { code?: unknown }).code : undefined;
  return NETWORK_CODES.has(String(e.code)) || NETWORK_CODES.has(String(cause)) || e.name === 'TimeoutError';
}
