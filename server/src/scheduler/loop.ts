import { getAgent } from '../agents.ts';
import { resumeLoads } from '../batches.ts';
import { clearAlert, raiseAlert, updateAlert } from '../alerts.ts';
import { agentsAhead, releaseLimit, allowanceOf, allowanceViews, apiSpendSince, closeWeeks, recordProbe, SAMPLE_RETENTION_MS } from '../allowance.ts';
import { AGENT_SIZES, type AgentName, type AgentSize, type Billing, type HostSchedule, type HostView, type Limits, type QueueItem, type Settings, type SyncProgress, type TicketOrder } from '../api-types.ts';
import { config } from '../config.ts';
import { all, one, run } from '../db.ts';
import { sweepMedia } from '../media.ts';
import { publish } from '../events.ts';
import { readClaudeLine, type ClaudeRun } from '../providers/anthropic/index.ts';
import { slotsBySize, type DockerConfig } from '../providers/docker/index.ts';
import { environmentOf, getConnection, hasSubscription, listConnections, modelsOf, setConnectionStatus, type Connection } from '../providers/index.ts';
import { appendLog, deleteLog, getRun, OOM_ERROR, RUNNING_SQL, type RunRow } from '../runs.ts';
import { check, HttpError } from '../http/util.ts';
import { sweepExpiredTokens } from '../http/tokens.ts';
import { getSettings } from '../settings.ts';
import { giveWayLimit, resumeLimit } from '../start-limit.ts';
import { activeTaskRunId, createTask, deleteTask, getTask, type TaskRow } from '../tasks.ts';
import { activeRunId, activeRunIds, blockersOf, vcsFor, getRepo, getTicket, isAllowedTicket, labelsOf, lazy, openTicketsSql, pendingShapeSwitch, priorityGraph, workedTickets, setBypassLimits, setPrioritised, setPush, ticketInScope, type RepoRow, type TicketRow } from '../tickets.ts';
import { agentSize, nextStep, parseLabels } from '../workflow/labels.ts';
import { AGENT_INFO, TASK_AGENTS } from '../workflow/prompts.ts';
import { hasRoom, allowanceBlock, apiCapBlock, failingCheckBlock, formatTime, pickSubscription, clockTopics, dependencyBlock, freeSlot, inScope, localTime, modeBlock, hostInSchedule, place, poolFor, priorityAhead, pushEnded, startOfDay, stepPriority, stopLimits, type ClockState, type HostLoad } from './gates.ts';
import { advanceMerge } from './merge.ts';
import { abortRun, cancelPause, checkRaiseRate, drive, isDriving, launch, onRunSettled, queueRun, resume, startQueued, switchConnection } from './runner.ts';
import { checkingBlockers, syncRepo } from './sync.ts';
import { pingedStatus, refreshNetwork } from './host-network.ts';
import { forgetModels, refreshDueModels } from './models.ts';
import { probeHosts, TimedOut, withTimeout } from './probe.ts';
import { narrate } from './narrate.ts';

const TICK_MS = 60_000;
/** How long Refresh waits for its allowance checks: a check gives up after 120 s of output, plus time to start it. */
const REFRESH_PROBE_WAIT_MS = 150_000;
const HOST_FAILURES_BEFORE_ALERT = 3;
/** Every subscription gets a reading at least this often, agents or not: the burndown learns your own use from them. */
export const IDLE_SAMPLE_MS = 60 * 60_000;
/** Close to a weekly reset readings are kept fresher, so the week's last reading is close to how it ended. */
const RESET_SAMPLE_MS = 15 * 60_000;
const RESET_WINDOW_MS = 30 * 60_000;

let lastCleanup = 0;
let clock: ClockState | null = null;
const lastSync = new Map<number, number>();
const hostFailures = new Map<number, number>();
const probing = new Map<number, ReturnType<typeof readAllowance>>();
const probeFailedAt = new Map<number, number>();
/** Failed usage checks in a row per connection, since the first: one alert counts them instead of one alert each. */
const probeStreak = new Map<number, { since: number; count: number }>();

/**
 * Runs `pass` one call at a time. A call made while it runs queues exactly one more run (however many
 * calls arrive), and every caller's promise resolves once the queue is drained.
 */
function serial(pass: () => Promise<void> | void): () => Promise<void> {
  let running: Promise<void> | null = null;
  let again = false;
  return () => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          try {
            await pass();
          } catch (err) {
            console.error('[scheduler]', err);
          }
        } while (again);
      } finally {
        running = null;
      }
    })();
    return running;
  };
}

export function startScheduler() {
  onRunSettled(kick);
  resumeLoads();
  setInterval(() => void tick(), TICK_MS);
  void tick();
}

/** Runs an allocation pass soon, e.g. after a run ends or a setting changes. It never waits for a GitHub sync. */
export function kick() {
  const timer = setTimeout(() => {
    kicks.delete(timer);
    void allocatePass();
  }, 500);
  kicks.add(timer);
}
const kicks = new Set<NodeJS.Timeout>();

/** For tests: drop pending kicks, so one test's allocation pass can't run in the next. */
export function cancelKicks() {
  for (const timer of kicks) clearTimeout(timer);
  kicks.clear();
}

const IDLE: SyncProgress = { state: 'idle', kind: 'scheduled', phase: null, repo: null, done: 0, total: 0, requestedAt: null, lastFinishedAt: null, lastError: null };
let progress: SyncProgress = { ...IDLE };
/** A Sync now or Refresh that no sync pass has picked up yet. */
let requested: 'sync' | 'refresh' | null = null;
/** The Refresh in flight: it owns the progress record until it ends. */
let refreshing: Promise<void> | null = null;
/** The Refresh in flight is waiting for its sync, so sync passes report to it. */
let refreshSyncing = false;

function setProgress(patch: Partial<SyncProgress>) {
  progress = { ...progress, ...patch };
  publish('sync');
}

/** What the sync is doing now (scheduled, Sync now or Refresh), and when it last finished. In memory only. */
export const syncProgress = (): SyncProgress => ({ ...progress });

/** For tests: forget the record and any pending request. */
export function resetSyncProgress() {
  progress = { ...IDLE };
  requested = null;
}

/** Records a click: waiting behind the pass that's running, or requested when none is. */
function markRequested(kind: 'sync' | 'refresh') {
  const now = Date.now();
  if (progress.state === 'running') setProgress({ state: 'waiting', kind, requestedAt: now });
  else setProgress({ state: 'requested', kind, requestedAt: now, phase: null, repo: null, done: 0, total: 0 });
  if (requested !== 'refresh') requested = kind;
}

/**
 * Fills free slots now, then syncs every repository (or right after the sync that's running) and allocates again.
 * Marks the progress record requested first; during a Refresh it joins that Refresh instead.
 */
export function syncSoon() {
  if (!refreshing) markRequested('sync');
  lastSync.clear();
  void allocatePass();
  return syncPass();
}

/**
 * Runs the checks the timer runs, now: syncs every repository, re-reads the usage of subscriptions
 * that are over their limits or unchecked (even one whose last check just failed), and allocates. A usage limit
 * Claude reported keeps its reset time. The checks start at once, and so does an allocation pass with what's
 * already startable. Waits for the sync, then (up to REFRESH_PROBE_WAIT_MS from the start) for the allowance
 * checks, then runs another allocation pass with the new readings, and resolves after it. The progress record
 * goes through the phases sync, usage and allocate. A Refresh made while one runs joins it.
 */
export function refreshNow(): Promise<void> {
  if (refreshing) return refreshing;
  refreshing = refreshOnce().finally(() => (refreshing = null));
  return refreshing;
}

async function refreshOnce() {
  markRequested('refresh');
  try {
    lastSync.clear();
    probeFailedAt.clear();
    const s = getSettings();
    const now = Date.now();
    let checked = 0;
    let counting = false;
    const checks = allowanceViews()
      .filter((a) => !a.blockedUntil && allowanceBlock(a, s, now))
      .map((a) =>
        probeAllowance(a.connectionId, true)
          .catch(() => {})
          .finally(() => {
            checked++;
            if (counting) setProgress({ done: checked });
          }),
      );
    const probed = withTimeout(Promise.all(checks), REFRESH_PROBE_WAIT_MS).catch(() => {});
    // Fill slots with what's already startable while the sync and the checks run.
    void allocatePass();
    refreshSyncing = true;
    try {
      await syncPass();
    } finally {
      refreshSyncing = false;
    }
    if (checks.length) {
      counting = true;
      setProgress({ state: 'running', phase: 'usage', repo: null, done: checked, total: checks.length });
      await probed;
      counting = false;
    }
    setProgress({ state: 'running', phase: 'allocate', repo: null, done: 0, total: 0 });
    await allocatePass(); // allocate again with the new readings (a running pass re-runs instead)
  } finally {
    setProgress({ state: 'idle', phase: null, repo: null, done: 0, total: 0, lastFinishedAt: Date.now() });
  }
}

/** Starts queued task runs, oldest first and ahead of tickets, and keeps the reason of those still waiting current. */
function startQueuedRuns() {
  for (const r of all<RunRow>("SELECT * FROM runs WHERE status = 'queued' ORDER BY started_at, rowid")) {
    const gate = taskGate(r.agent, getRepo(r.repo_id)!, Boolean(r.browser), Boolean(getTask(r.task_id!)?.bypass_limits), r.model_choice);
    if (!gate.blockedBy) {
      startQueued(r.id, { environmentId: gate.hostId!, size: gate.size, slot: gate.slot!, modelConnectionId: gate.modelConnectionId!, model: gate.model!, billing: gate.billing });
      continue;
    }
    if (gate.blockedBy === 'Checking allowance' && gate.modelConnectionId) void probeAllowance(gate.modelConnectionId).catch(() => {});
    if (gate.blockedBy !== r.queue_reason) {
      run('UPDATE runs SET queue_reason = ? WHERE id = ?', gate.blockedBy, r.id);
      publish('runs');
    }
  }
}

/** Starts the best ready candidate again and again, until no ready one fits a free slot. Returns the last queue built. */
export function allocate(s: Settings, now: number): Candidate[] {
  startQueuedRuns();
  const tried = new Set<number>();
  for (;;) {
    // Rebuilt after every start: launch() records the run at once, so host loads count the slot just taken.
    const queue = buildQueue(s, now);
    const next = queue.find((c) => !c.blockedBy && !tried.has(c.ticket.id));
    if (!next) return queue;
    tried.add(next.ticket.id);
    startCandidate(next);
  }
}

/** Local work only, no GitHub calls: re-attach, hand pushes, paused runs, filling free slots, clock topics. */
async function allocateOnce() {
  reattachRuns();
  settleManual();
  const s = getSettings();
  const now = Date.now();
  resumePaused(s, now);
  const queue = allocate(s, now);
  probeStale(queue);
  const nextClock: ClockState = {
    // The burndown's whole points, the start limit and what it counts: the meters move with them.
    blocks: JSON.stringify(allowanceViews().map((a) => [a.connectionId, a.blockedUntil, a.burndown.ceiling === null ? null : Math.floor(a.burndown.ceiling), a.limits.fiveHour, a.autoStart?.running, a.autoStart?.throttled])),
    queue: JSON.stringify(queue.map((c) => [c.ticket.id, c.blockedBy])),
    hosts: JSON.stringify(hostLoads(now, s.timezone).map((h) => [h.id, h.inSchedule])),
  };
  for (const topic of clockTopics(clock, nextClock)) publish(topic);
  clock = nextClock;
}

/** Fills free slots from the local queue. Passes never overlap; calls during one share its single re-run. */
export const allocatePass = serial(allocateOnce);

/**
 * Syncs the repositories that are due, merges approved pull requests, then allocates with what changed.
 * Reports to the progress record when it reads a repository or answers a click. A timer pass with nothing
 * due leaves it alone, and so does a pass during a Refresh that has finished its own sync.
 */
async function syncOnce() {
  const due = dueRepos();
  const tracked = refreshing ? refreshSyncing : due.length > 0 || requested !== null;
  if (tracked) {
    const kind = refreshing ? 'refresh' : (requested ?? 'scheduled');
    requested = null;
    setProgress({ state: 'running', kind, phase: 'sync', repo: null, done: 0, total: due.length, lastError: null });
  }
  try {
    const failures = await syncRepos(due, tracked);
    if (tracked) setProgress({ repo: null, lastError: failures.join(' ') || null });
    await mergeApproved(getSettings().mode === 'paused');
    await allocatePass();
  } finally {
    // A Refresh carries on with its own phases. A click during this pass is picked up by serial's re-run.
    if (tracked && !refreshing) {
      if (requested) setProgress({ state: 'waiting' });
      else setProgress({ state: 'idle', phase: null, repo: null, done: 0, total: 0, lastFinishedAt: Date.now() });
    }
  }
}

const syncPass = serial(syncOnce);

export async function tick() {
  try {
    await checkHosts();
    if (closeWeeks(Date.now())) kick(); // a new margin moves the line, so paused runs are reconsidered
    await allocatePass();
    void syncPass(); // GitHub runs on its own: a long sync never holds allocation back
    probeIdle(Date.now());
    void refreshDueModels(Date.now());
    void narrate();
    // Every repository, so the alert clears once the hour has passed, even after raising was turned off.
    for (const repo of all<RepoRow>('SELECT * FROM repos')) checkRaiseRate(repo);
    const now = Date.now();
    if (now - lastCleanup > 24 * 3600_000) {
      lastCleanup = now;
      await cleanup(getSettings());
    }
  } catch (err) {
    console.error('[scheduler]', err);
  }
}

/**
 * Reads every unpaused subscription whose latest reading is over an hour old, or over 15 minutes old in the half hour
 * before its weekly reset. Runs while Workshop is paused too: these are the readings your own use is learned from.
 */
export function probeIdle(now: number) {
  for (const a of allowanceViews()) {
    if (getConnection(a.connectionId)?.paused) continue;
    const age = a.sampledAt === null ? Infinity : now - a.sampledAt;
    const resetsAt = a.sevenDay?.resetsAt ?? null;
    const nearReset = resetsAt !== null && resetsAt > now && resetsAt - now <= RESET_WINDOW_MS;
    if (age > IDLE_SAMPLE_MS || (nearReset && age > RESET_SAMPLE_MS)) void probeAllowance(a.connectionId).catch(() => {});
  }
}

/** Re-reads the allowance of subscriptions that hold a launch back for want of a recent reading. */
function probeStale(queue: Candidate[]) {
  for (const c of queue) if (c.blockedBy === 'Checking allowance' && c.modelConnectionId) void probeAllowance(c.modelConnectionId).catch(() => {});
}

export function hostLoads(now = Date.now(), timeZone = getSettings().timezone): (HostLoad & { name: string; specs: string | null; schedule: HostSchedule | null })[] {
  const running = all<{ environment_id: number; size: AgentSize | null; slot: AgentSize | null; n: number }>(
    `SELECT environment_id, size, slot, COUNT(*) AS n FROM runs WHERE ${RUNNING_SQL} AND publish_retry_at IS NULL GROUP BY environment_id, size, slot`,
  );
  return listConnections('environment').map((c) => {
    const cfg = c.config as Partial<DockerConfig> & { specs?: string; available?: boolean; schedule?: HostSchedule };
    const slots = slotsBySize(cfg);
    const pools: HostLoad['pools'] = { standard: { slots: slots.standard, busy: 0, borrowed: 0 } };
    if (slots.small) pools.small = { slots: slots.small, busy: 0, borrowed: 0 };
    if (slots.large) pools.large = { slots: slots.large, busy: 0, borrowed: 0 };
    const host = { id: c.id, name: c.name, healthy: c.status === 'ok', available: cfg.available !== false, inSchedule: hostInSchedule(cfg.schedule, timeZone, new Date(now)), schedule: cfg.schedule ?? null, pools, specs: cfg.specs ?? null };
    // A run holds the pool it started in (its size's own when slot is null). A pool the host no
    // longer keeps counts as standard.
    for (const r of running) {
      if (r.environment_id !== c.id) continue;
      const pool = poolFor(host, r.slot ?? r.size ?? 'standard');
      pool.busy += r.n;
      if (pool !== poolFor(host, r.size ?? 'standard')) pool.borrowed += r.n;
    }
    return host;
  });
}

export function hostViews(): HostView[] {
  const status = new Map(listConnections('environment').map((c) => [c.id, c.status]));
  return hostLoads().map((h) => {
    const pools = AGENT_SIZES.flatMap((size) => (h.pools[size] ? [{ size, ...h.pools[size] }] : []));
    return {
      id: h.id,
      name: h.name,
      status: status.get(h.id)!,
      available: h.available,
      schedule: h.schedule,
      inSchedule: h.inSchedule,
      slots: pools.reduce((n, p) => n + p.slots, 0),
      busy: pools.reduce((n, p) => n + p.busy, 0),
      pools: pools.length > 1 ? pools : null,
      specs: h.specs,
    };
  });
}

async function checkHosts() {
  for (const c of listConnections('environment')) {
    try {
      await withTimeout(environmentOf(c).ping(), 15_000);
      hostFailures.delete(c.id);
      // The engine answering isn't enough: its containers must reach the network too (checked in the background).
      const { status, error } = pingedStatus(c.id);
      setConnectionStatus(c.id, status, error);
      if (status === 'ok' && c.status !== 'ok') kick(); // a host that's back has free slots again
      clearAlert('host-offline', `host:${c.id}`);
      void refreshNetwork(c, kick).catch((err) => console.warn(`[scheduler] network check on ${c.name}:`, err));
    } catch (err) {
      const failures = (hostFailures.get(c.id) ?? 0) + 1;
      hostFailures.set(c.id, failures);
      setConnectionStatus(c.id, 'error', (err as Error).message);
      if (failures === HOST_FAILURES_BEFORE_ALERT) {
        const runs = all(`SELECT id FROM runs WHERE environment_id = ? AND ${RUNNING_SQL}`, c.id).length;
        const note = runs ? ` ${runs} agent run(s) there will be checked again when it's back.` : '';
        raiseAlert('error', 'host-offline', `Can't reach agent host ${c.name}: ${(err as Error).message}.${note}`, `host:${c.id}`);
      }
    }
  }
}

/** After a restart or a host outage, picks up runs that nothing is following any more. */
export function reattachRuns() {
  // A run waiting to publish again after a GitHub failure is picked up once it's due.
  for (const r of all<RunRow>(`SELECT * FROM runs WHERE ${RUNNING_SQL} AND (publish_retry_at IS NULL OR publish_retry_at <= ?)`, Date.now())) {
    if (!isDriving(r.id) && getConnection(r.environment_id)?.status === 'ok') void drive(r.id);
  }
}

/** The enabled repositories whose last sync is older than the poll interval. */
function dueRepos() {
  const s = getSettings();
  return all<RepoRow>('SELECT * FROM repos WHERE enabled = 1').filter((repo) => Date.now() - (lastSync.get(repo.id) ?? 0) >= s.pollMinutes * 60_000);
}

/** Syncs each repository in turn, counting them in the progress record when `track` is set. Returns the failures. */
async function syncRepos(due: RepoRow[], track: boolean) {
  const failures: string[] = [];
  for (const [i, repo] of due.entries()) {
    lastSync.set(repo.id, Date.now());
    if (track) setProgress({ repo: repo.full_name });
    try {
      await syncRepo(repo);
      clearAlert('sync-failed', `repo:${repo.id}`);
    } catch (err) {
      const message = `Couldn't sync ${repo.full_name}: ${(err as Error).message}`;
      raiseAlert('warning', 'sync-failed', message, `repo:${repo.id}`);
      failures.push(message);
    }
    if (track) setProgress({ done: i + 1 });
  }
  return failures;
}

/** Clears hand pushes that are finished or no longer eligible, and priority and limit bypasses on closed tickets. */
export function settleManual() {
  for (const t of all<TicketRow>('SELECT * FROM tickets WHERE push IS NOT NULL')) {
    const repo = getRepo(t.repo_id);
    if (!repo?.enabled || !isAllowedTicket(t, repo) || !ticketInScope(t, repo) || pushEnded(t.push!, t.push_stage, labelsOf(t), t.state === 'open')) setPush(t, null);
  }
  for (const t of all<TicketRow>("SELECT * FROM tickets WHERE prioritised = 1 AND state = 'closed'")) setPrioritised(t, false);
  for (const t of all<TicketRow>("SELECT * FROM tickets WHERE bypass_limits = 1 AND state = 'closed'")) setBypassLimits(t, false);
}

/** With `pushedOnly` (Workshop is paused), only tickets you've pushed are merged. */
export async function mergeApproved(pushedOnly: boolean) {
  for (const t of all<TicketRow>(openTicketsSql)) {
    if (pushedOnly && !t.push) continue;
    const repo = getRepo(t.repo_id)!;
    if (!isAllowedTicket(t, repo) || !ticketInScope(t, repo) || nextStep(parseLabels(labelsOf(t)), true)?.kind !== 'merge' || activeRunId(t.id)) continue;
    if (blockersOf(t).length) continue; // an approved pull request waits for its blockers too
    // Only the Merge agent can help a known conflict; it clears the status when it finishes. The review sync still
    // notices the pull request being merged or closed meanwhile.
    if (t.pr_status === 'conflict') continue;
    if (vcsConn(repo)?.rateLimitedUntil?.()) continue; // each call would fail and raise an alert
    try {
      await advanceMerge(t);
    } catch (err) {
      raiseAlert('warning', 'merge-failed', `Couldn't merge the pull request for ${getRepo(t.repo_id)?.full_name}#${t.number}: ${(err as Error).message}`, `ticket:${t.id}`);
    }
  }
}

/** What holds a subscription's launches back: its allowance, or while its usage check is failing, `failingCheckBlock`. */
function subscriptionBlock(connectionId: number, s: Settings, now: number, ignoreLimits: boolean): string | null {
  const a = allowanceOf(connectionId);
  const block = allowanceBlock(a, s, now, ignoreLimits);
  if (block !== 'Checking allowance' || !probeFailing(connectionId, now)) return block;
  return failingCheckBlock(a, s, now, unfinishedOn(connectionId), ignoreLimits);
}

/**
 * Every subscription in your order that isn't paused, with the models it offers and what holds it back. One with a
 * limit of its own (Codex) also says which agents it takes (`roles`), whether it is at that limit (`full`), and
 * which of its models stands in for an agent's own (`pair`).
 */
function subscriptions(s: Settings, now: number, ignoreLimits = false) {
  return listConnections('model')
    .filter((c) => !c.paused && modelsOf(c).billing().includes('subscription'))
    .map((c) => {
      const provider = modelsOf(c);
      const limit = provider.limit?.();
      return {
        id: c.id,
        provider: c.provider,
        models: provider.models('subscription').map((m) => m.id),
        block: subscriptionBlock(c.id, s, now, ignoreLimits),
        failing: probeFailing(c.id, now),
        roles: provider.roles?.() ?? null,
        full: limit !== undefined && unfinishedOn(c.id) >= limit,
        pair: provider.model ? (own: string | null) => provider.model!(own) : null,
      };
    });
}

/**
 * The subscriptions that can take a run of `agent` set to `model`, in your order. One counts when it offers the model.
 * One that pairs models (Codex) counts for the agents it takes, while it has room: it is passed over when full, so
 * the run goes to the next in your order.
 */
const offering = (pool: ReturnType<typeof subscriptions>, model: string, agent?: AgentName) =>
  pool.filter((c) => (c.pair ? Boolean(agent && c.roles?.includes(agent)) && !c.full : c.models.includes(model)));

/**
 * The first connection in your order with an API key that offers the model and is under its own daily limit, paused
 * or not: pausing only manages subscriptions. When every one is over, the first one's reason.
 */
const apiConnectionFor = (model: string, spentToday: (id: number) => number) =>
  pickSubscription(
    listConnections('model')
      .filter((c) => {
        const p = modelsOf(c);
        return !p.model && p.billing().includes('api') && p.models('api').some((m) => m.id === model);
      })
      .map((c) => ({ id: c.id, block: apiCapBlock(spentToday(c.id), c.apiCaps.dailyUsd, c.name), failing: false })),
  );

/**
 * Where a subscription run on a paused connection can carry on: the subscription the queue would pick for
 * its model, even one held back by your limits (the run then waits there). Null when none offers the model.
 */
function moveTarget(r: RunRow, s: Settings, now: number) {
  return pickSubscription(offering(subscriptions(s, now, bypassesLimits(r)), r.model));
}

/** You let this run's ticket or task past your subscription limits. */
const bypassesLimits = (r: RunRow) => Boolean(r.ticket_id !== null ? getTicket(r.ticket_id)?.bypass_limits : getTask(r.task_id!)?.bypass_limits);

/**
 * Why a paused run can't carry on. Work under way isn't held by the weekly burndown line, only by the limits you set
 * and Claude's own. A run paused for its usage waits for the limit new agents start under: resumed any closer to
 * the pause limit, it would soon pause again and rebuild its prompt cache twice. With the automatic start limit that
 * is room for the agents running and this one, but one paused to let older agents finish also resumes when none is
 * left running, up to the pause limit: unless that limit has stopped an agent, there's always one working.
 */
function continueBlock(r: RunRow, connectionId: number, s: Settings, now: number) {
  const a = allowanceOf(connectionId);
  const under = (limits: Limits) => allowanceBlock({ ...a, limits, autoStart: null, burndown: { ...a.burndown, enabled: false } }, s, now, bypassesLimits(r));
  const stop = stopLimits(a.limits);
  if (!a.autoStart || !a.fiveHour) return under(r.pause_reason === 'threshold' ? a.limits : stop);
  const { running, perAgent } = a.autoStart;
  if (r.pause_reason === 'threshold' || r.pause_reason === 'throttle') {
    const place = r.pause_reason === 'throttle' && (running === 0 || finishedSince(connectionId, r.paused_at)) && !pausedAtLimit(connectionId);
    return under({ ...stop, fiveHour: resumeLimit(stop.fiveHour, running, perAgent, place) });
  }
  const full = under(stop);
  if (full) return full;
  // Paused for another reason: it resumes unless it would give way to older agents at once.
  const crowded = under({ ...stop, fiveHour: giveWayLimit(stop.fiveHour, agentsAhead(r), perAgent) });
  return crowded && `${crowded}, and older agents finish first`;
}

/** The 5-hour or weekly limit you set has paused an agent on this subscription: its burn-down is over until there's room again. */
const pausedAtLimit = (connectionId: number) => Boolean(one("SELECT 1 FROM runs WHERE model_connection_id = ? AND status = 'paused' AND pause_reason = 'threshold'", connectionId));

/** An agent on this subscription has ended since `ts`. Without that, a paused one waits for more room, so it doesn't pause and resume in turn. */
const finishedSince = (connectionId: number, ts: number | null) =>
  Boolean(one("SELECT 1 FROM runs WHERE model_connection_id = ? AND billing = 'subscription' AND ended_at > ?", connectionId, ts));

/** Subscription runs only: the connection the run is on is paused. */
const onPausedSubscription = (r: RunRow) => r.billing === 'subscription' && Boolean(getConnection(r.model_connection_id)?.paused);

export function resumePaused(s: Settings, now: number) {
  const modeReason = modeBlock(s);
  const hosts = hostLoads();
  // Oldest first: each one resumed takes room from the next.
  for (let r of all<RunRow>("SELECT * FROM runs WHERE status = 'paused' ORDER BY started_at, id")) {
    if (onPausedSubscription(r)) {
      const to = moveTarget(r, s, now);
      if (to) {
        switchConnection(r.id, to.id);
        r = getRun(r.id)!;
      } else if (r.pause_reason !== 'manual') {
        // Nothing can take it over: start the stage again once a subscription can.
        const name = getConnection(r.model_connection_id)!.name;
        const why = `${name} was paused and no other Claude subscription offers ${r.model}`;
        void abortRun(
          r.id,
          r.ticket_id === null
            ? `${why}, so Workshop stopped this agent. Start another agent from the task's page.`
            : `${why}, so Workshop stopped this agent. A new one starts this stage again when a subscription is free.`,
        );
        continue;
      }
    }
    if (r.pause_reason === 'manual') continue; // waits for you to resume it (Resume explains a paused subscription)
    // A run moving off a paused subscription was already working, so the operation mode and hours don't hold it.
    // Neither do they hold a task or a ticket you pushed: you asked for those.
    if (modeReason && r.pause_reason !== 'connection' && r.ticket_id !== null && !getTicket(r.ticket_id)?.push) continue;
    // A threshold pause also ends early when you raise that subscription's limits: allowanceBlock below decides.
    if (r.pause_reason !== 'threshold' && r.pause_reason !== 'throttle' && r.resets_at && r.resets_at > now) continue;
    if (r.billing === 'subscription' && r.model_connection_id) {
      const block = continueBlock(r, r.model_connection_id, s, now);
      if (block === 'Checking allowance') void probeAllowance(r.model_connection_id).catch(() => {});
      if (block) continue;
    }
    // The session and workspace live on the run's volume, so it resumes on the same host.
    const host = hosts.find((h) => h.id === r.environment_id);
    const size = r.size ?? 'standard';
    // It takes the first free pool it may use there, with no headroom check: work under way goes first.
    const slot = host?.healthy ? freeSlot(host, size) : null;
    if (!slot) continue;
    host!.pools[slot]!.busy++;
    resume(r.id, slot);
  }
}

/**
 * The size for a ticket's next run of an agent: one above its last run's when that one ran out of memory,
 * and never below the usual. Only the latest run counts, so each kill in a row moves up one more size and
 * the first run that gets through puts the ticket back on its usual size.
 */
export function sizeAfterOom(ticketId: number, agent: AgentName, usual: AgentSize): AgentSize {
  const last = one<{ size: AgentSize | null; error: string | null }>('SELECT size, error FROM runs WHERE ticket_id = ? AND agent = ? ORDER BY started_at DESC LIMIT 1', ticketId, agent);
  if (!last?.error?.startsWith(OOM_ERROR)) return usual;
  const next = Math.min(AGENT_SIZES.indexOf(last.size ?? 'standard') + 1, AGENT_SIZES.length - 1);
  return AGENT_SIZES[Math.max(next, AGENT_SIZES.indexOf(usual))];
}

export interface Candidate {
  ticket: TicketRow;
  repo: RepoRow;
  agent: AgentName;
  mode: 'normal' | 'delta';
  blockedBy: string | null;
  hostId: number | null;
  size: AgentSize;
  /** The host pool it starts in; a larger one than its size's when it borrows. */
  slot: AgentSize | null;
  modelConnectionId: number | null;
  model: string | null;
  billing: Billing;
  pushed: boolean;
  prioritised: boolean;
  bypassLimits: boolean;
  /** Refs of the prioritised tickets that wait on this one; it goes first for them. */
  prioritisedFor: string[];
  /** Higher-priority repositories whose queued tickets go ahead of this one. */
  after: string[];
  /** Open tickets that wait on this one, directly or through others. */
  unblocks: number;
}

function startCandidate(c: Candidate): string | null {
  return launch({
    ticketId: c.ticket.id,
    repoId: c.repo.id,
    agent: c.agent,
    mode: c.mode,
    attempt: c.ticket.failures + 1,
    environmentId: c.hostId!,
    size: c.size,
    slot: c.slot!,
    modelConnectionId: c.modelConnectionId!,
    model: c.model!,
    billing: c.billing,
  });
}

/**
 * Starts an agent on one ticket now, for an explicit request. The operation mode and hours are
 * skipped (the request is the permission); every other gate still applies. Returns the run id.
 */
export function launchNow(ticketId: number): string {
  check(getTicket(ticketId), 'Ticket not found.', 404);
  const busy = 'An agent is already working on this ticket.';
  check(!activeRunId(ticketId), busy, 409);
  const c = buildQueue(getSettings(), Date.now(), { ignoreMode: true }).find((q) => q.ticket.id === ticketId);
  check(c, "There's nothing for an agent to do on this ticket right now.", 409);
  check(!c.blockedBy, `Can't start an agent yet: ${c.blockedBy}.`, 409);
  const id = startCandidate(c);
  check(id, busy, 409);
  return id;
}

/**
 * Resumes a run you paused, now. Like launchNow, the operation mode and hours are skipped; the run's
 * own host needs a free slot, and a subscription run enough allowance. On a run that hasn't stopped
 * yet, cancels the pause instead.
 */
export function resumeNow(runId: string) {
  const r = getRun(runId);
  check(r, 'Run not found.', 404);
  if (cancelPause(runId)) return;
  check(r.status === 'paused' && r.pause_reason === 'manual', 'Only a run you paused can be resumed.', 409);
  const host = hostLoads().find((h) => h.id === r.environment_id);
  const name = host?.name ?? getConnection(r.environment_id)?.name ?? 'The agent host';
  check(host, 'The agent host for this run was removed, so it can only be stopped.', 409);
  check(host.healthy, `${name} is offline. Resume this run when it's back.`, 409);
  const slot = freeSlot(host, r.size ?? 'standard');
  check(slot, `${name} has no free agent slot. Pause or stop another agent there, or resume this one when a slot frees up.`, 409);
  const s = getSettings();
  const now = Date.now();
  if (onPausedSubscription(r)) {
    const to = moveTarget(r, s, now);
    check(to, `${getConnection(r.model_connection_id)!.name} is paused and no other Claude subscription offers ${r.model}. Resume a subscription on the Connections page first.`, 409);
    switchConnection(runId, to.id);
  }
  const connectionId = getRun(runId)!.model_connection_id;
  if (r.billing === 'subscription' && connectionId) {
    const block = continueBlock(r, connectionId, s, now);
    if (block === 'Checking allowance') void probeAllowance(connectionId).catch(() => {});
    check(!block, `Can't resume yet: ${block}.`, 409);
  }
  appendLog(runId, { step: 'workshop', stream: 'stdout', text: 'Resumed from Workshop.' });
  resume(runId, slot);
  kick();
}

// Fixed list, so the setting never reaches the SQL text.
const ORDER_SQL: Record<TicketOrder, string> = {
  'updated-asc': 't.updated_at',
  'updated-desc': 't.updated_at DESC',
  'created-asc': 'COALESCE(t.created_at, t.updated_at)',
  'created-desc': 'COALESCE(t.created_at, t.updated_at) DESC',
};

/** The repo's code host, or null when its connection is gone (the queue says so elsewhere). */
const vcsConn = (r: RepoRow) => {
  try {
    return vcsFor(r);
  } catch {
    return null;
  }
};

/** How long a pull request the Merge agent has just fixed keeps its repository's merge lane while it lands (checks, the merge itself). */
const LANDING_MS = 30 * 60_000;

/**
 * One merge lane per repository: Merge agents working side by side each rebase onto a default branch the others are
 * about to change, so all but the first conflict again and run again. The lane is held by the ticket whose Merge
 * agent is working, and then until its pull request lands (or for LANDING_MS, so a stuck one doesn't hold the rest).
 */
export function mergeLanes(now = Date.now()): Map<number, number> {
  const rows = all<TicketRow & { run_status: string }>(
    `SELECT t.*, r.status AS run_status FROM tickets t JOIN runs r ON r.ticket_id = t.id
     WHERE t.state = 'open' AND r.id = (SELECT id FROM runs WHERE ticket_id = t.id AND agent = 'merge' ORDER BY started_at DESC LIMIT 1)
       AND (r.status IN ('starting', 'running', 'publishing', 'paused') OR (r.status = 'succeeded' AND r.ended_at > ?))
     ORDER BY r.started_at`,
    now - LANDING_MS,
  );
  const out = new Map<number, number>();
  for (const t of rows) {
    if (parseLabels(labelsOf(t)).stage !== 'merge' || out.has(t.repo_id)) continue;
    if (t.run_status === 'succeeded' && t.pr_status === 'conflict') continue; // it conflicts again: its turn is over
    out.set(t.repo_id, t.number);
  }
  return out;
}

const unfinishedOn = (connectionId: number) => one<{ n: number }>('SELECT COUNT(*) AS n FROM runs WHERE model_connection_id = ? AND ended_at IS NULL', connectionId)!.n;


interface Gate {
  blockedBy: string | null;
  modelConnectionId: number | null;
  model: string | null;
  billing: Billing;
}

/**
 * The connection gates every agent launch passes, ticket or task: a model is chosen, the first connection in your
 * order that can run it, the API cap or a subscription's allowance. Hosts aren't part of it: they're placed after
 * every candidate is known. Returns the first reason the agent waits, if any.
 */
function agentGate(agent: AgentName, subs: ReturnType<typeof subscriptions>, spentToday: (connectionId: number) => number, chosen: string | null = null): Gate {
  const cls = getAgent(agent);
  const name = AGENT_INFO[agent].label;
  const billing = cls.billing;
  // A task run may name its model; otherwise the agent class's own.
  const want = chosen ?? cls.model;
  if (!want) return { blockedBy: `Choose a model for ${name} on the Agents page`, modelConnectionId: null, model: want, billing };
  // The agent names only a model: the connection is the first in your order that can run it.
  let useConnection: { id: number } | null = null;
  let model: string | null = want;
  let blockedBy: string | null = null;
  if (billing === 'api') {
    const pick = apiConnectionFor(want, spentToday);
    useConnection = pick ? { id: pick.id } : null;
    blockedBy = pick ? pick.block : `No connection with an API key offers ${want} for ${name}. Add a key on the Connections page`;
  } else {
    // Your subscriptions in your order, whoever provides them: the first that can take this run does, on its
    // own model of the same class as the agent's.
    const pick = pickSubscription(offering(subs, want, agent));
    if (pick) {
      useConnection = { id: pick.id };
      blockedBy = pick.block;
      model = subs.find((c) => c.id === pick.id)?.pair?.(want) ?? want;
    } else if (subs.length) blockedBy = `No Claude subscription that isn't paused offers ${want}. Resume one on the Connections page`;
    else if (listConnections('model').some((c) => modelsOf(c).billing().includes('subscription'))) blockedBy = 'Every Claude subscription is paused. Resume one on the Connections page';
    else blockedBy = `No connection has a subscription token for ${name}. Add one on the Connections page`;
  }
  return { blockedBy, modelConnectionId: useConnection?.id ?? null, model, billing };
}

/**
 * The gates for an agent on a task now: the same connection choice as a ticket's, GitHub's rate limit, and a host
 * slot placed the way Start now places a ticket. The operation mode and hours never hold a task run: you started it.
 * A ticket the scheduler would start meanwhile keep the larger slots they could use, as they do from each other.
 */
function taskGate(agent: AgentName, repo: RepoRow, browser: boolean, bypass: boolean, model: string | null): Gate & { hostId: number | null; size: AgentSize; slot: AgentSize | null; queueable: boolean } {
  const s = getSettings();
  const now = Date.now();
  // On a task the browser flag alone picks the browser image (and so a large slot), whatever the agent.
  const size = agentSize('task', parseLabels([]), browser);
  const gate = agentGate(agent, subscriptions(s, now, bypass), (id) => apiSpendSince(startOfDay(now, s.timezone), id), model);
  let { blockedBy } = gate;
  // Reasons that clear by themselves: a connection's allowance or cap, GitHub's rate limit, a busy host.
  let queueable = blockedBy !== null && gate.modelConnectionId !== null;
  if (!blockedBy) {
    const until = vcsConn(repo)?.rateLimitedUntil?.() ?? null;
    if (until) blockedBy = `GitHub's rate limit is used up until ${formatTime(until, s.timezone, now)}`;
    queueable = blockedBy !== null;
  }
  let at: { hostId: number; slot: AgentSize } | null = null;
  if (!blockedBy) {
    const hosts = hostLoads(now, s.timezone);
    const waiting = ticketCandidates(s, now, {}).filter((c) => !c.blockedBy).map((c) => c.size);
    at = place(hosts, size, waiting);
    if (!at) {
      const ready = hosts.filter((h) => h.healthy && h.available);
      const outsideSchedule = ready.length > 0 && ready.every((h) => !h.inSchedule);
      blockedBy = hosts.length ? (outsideSchedule ? 'Every agent host is outside its schedule' : 'Every agent host is busy or offline') : 'No agent hosts connected';
      queueable = hosts.length > 0;
    }
  }
  return { ...gate, blockedBy, queueable, hostId: at?.hostId ?? null, size, slot: at?.slot ?? null };
}

/** The most characters a task's description, or a run's instructions, may have. */
export const MAX_TASK_PROMPT = 20_000;

/**
 * The gates for an agent on a task, now. A closed gate refuses it (409) unless it only waits for a slot or a limit to reset; then the run is queued. A stale allowance
 * reading is read again first, so an idle instance doesn't refuse with "Checking allowance".
 */
async function openTaskGate(agent: AgentName, repo: RepoRow, browser: boolean, bypass: boolean, model: string | null) {
  let gate = taskGate(agent, repo, browser, bypass, model);
  if (gate.blockedBy === 'Checking allowance' && gate.modelConnectionId) {
    try {
      // A check already running (the tick's, or Refresh) is shared, so this waits for it rather than refusing meanwhile.
      await probeAllowance(gate.modelConnectionId, true);
    } catch (err) {
      throw new HttpError(409, `Can't start the agent yet: Workshop couldn't read your Claude usage (${(err as Error).message.replace(/\.+$/, '')}).`);
    }
    gate = taskGate(agent, repo, browser, bypass, model);
  }
  check(!gate.blockedBy || gate.queueable, `Can't start the agent yet: ${gate.blockedBy}.`, 409);
  return gate;
}

/**
 * Starts an agent on a task now, with your instructions: the same gates as Start now on a ticket, and one agent
 * at a time per task. When it only waits for a host slot or a limit to reset, the run is queued instead and the
 * allocation pass starts it. Returns the run id.
 */
export async function startTaskRun(p: { task: TaskRow; agent: AgentName; prompt: string | null; browser: boolean; model: string | null }): Promise<string> {
  check(TASK_AGENTS.includes(p.agent), TASK_AGENT_ERROR);
  check(!p.task.closed_at, 'Reopen this task to start another agent.', 409);
  check(!activeTaskRunId(p.task.id), 'An agent is already working on this task.', 409);
  const repo = getRepo(p.task.repo_id)!;
  const gate = await openTaskGate(p.agent, repo, p.browser, Boolean(p.task.bypass_limits), p.model);
  // The gate may have waited, and the task may have been closed meanwhile. No await from here to the insert,
  // so closing the task can't miss the new run.
  const task = getTask(p.task.id);
  check(task && !task.closed_at, 'Reopen this task to start another agent.', 409);
  const id = gate.blockedBy
    ? queueRun({ taskId: task.id, repoId: task.repo_id, prompt: p.prompt, browser: p.browser, agent: p.agent, size: gate.size, model: gate.model!, modelChoice: p.model, billing: gate.billing, reason: gate.blockedBy })
    : launch({
    ticketId: null,
    taskId: task.id,
    repoId: task.repo_id,
    prompt: p.prompt,
    browser: p.browser,
    agent: p.agent,
    mode: 'normal',
    attempt: 1,
    environmentId: gate.hostId!,
    size: gate.size,
    slot: gate.slot!,
    modelConnectionId: gate.modelConnectionId!,
    model: gate.model!,
    modelChoice: p.model,
    billing: gate.billing,
  });
  check(id, 'An agent is already working on this task.', 409);
  return id;
}

export const TASK_AGENT_ERROR = `Choose one of these agents: ${TASK_AGENTS.map((a) => AGENT_INFO[a].label).join(', ')}.`;

/**
 * Creates a task on a repository and starts its first agent. The gate is checked before anything is stored,
 * so a refusal leaves no task behind. The first run may come back queued. Returns the task id.
 */
export async function newTask(p: { repoId: number; title: string; body: string; agent: AgentName; browser: boolean; openPullRequest: boolean; skills: string[]; model: string | null }): Promise<number> {
  const repo = getRepo(p.repoId);
  check(repo, 'Repository not found.', 404);
  check(TASK_AGENTS.includes(p.agent), TASK_AGENT_ERROR);
  await openTaskGate(p.agent, repo, p.browser, false, p.model);
  const task = createTask({ repoId: repo.id, title: p.title, body: p.body, openPr: p.openPullRequest, skills: p.skills });
  try {
    await startTaskRun({ task, agent: p.agent, prompt: null, browser: p.browser, model: p.model });
  } catch (err) {
    deleteTask(task.id);
    throw err;
  }
  return task.id;
}

type Ranked = Candidate & { priority: number; repoPriority: number; boosted: boolean; dependencyHeld: boolean };

/** Every ticket Workshop could work on next, with the reason it's waiting (if any) but no host yet, in no order. */
function ticketCandidates(s: Settings, now: number, opts: { ignoreMode?: boolean }): Ranked[] {
  const modeReason = opts.ignoreMode ? null : modeBlock(s);
  const dayStart = startOfDay(now, s.timezone);
  const spent = new Map<number, number>();
  const spentToday = (id: number) => spent.get(id) ?? spent.set(id, apiSpendSince(dayStart, id)).get(id)!;
  const repos = new Map(all<RepoRow>('SELECT * FROM repos').map((r) => [r.id, r]));
  const rows = all<TicketRow>(`${openTicketsSql} ORDER BY ${ORDER_SQL[s.ticketOrder] ?? ORDER_SQL['updated-asc']}, t.id`);
  const pool = subscriptions(s, now);
  // Tickets you let past your limits pick from the same subscriptions, judged without your limits.
  const bypassPool = rows.some((t) => t.bypass_limits) ? subscriptions(s, now, true) : pool;
  // A run started while GitHub is rate-limited can't publish: it would only wait, and spend more of the quota.
  const githubBlock = new Map<number, string | null>();
  for (const r of repos.values()) {
    const until = vcsConn(r)?.rateLimitedUntil?.() ?? null;
    githubBlock.set(r.id, until ? `GitHub's rate limit is used up until ${formatTime(until, s.timezone, now)}` : null);
  }
  const graph = priorityGraph();
  const active = activeRunIds();
  const lanes = mergeLanes(now);
  const worked = lazy(workedTickets);
  const out: Ranked[] = [];
  for (const t of rows) {
    const repo = repos.get(t.repo_id)!;
    if (!isAllowedTicket(t, repo) || !ticketInScope(t, repo) || active.has(t.id)) continue;
    const step = nextStep(parseLabels(labelsOf(t)), true);
    if (!step) continue;
    if (step.kind === 'merge' && t.pr_status !== 'conflict') continue; // merged through the API, no agent needed
    const agent: AgentName = step.kind === 'merge' ? 'merge' : step.agent;
    const mode = step.kind === 'merge' ? 'normal' : step.mode;
    // A ticket a prioritised ticket waits on goes first as if you'd prioritised it too.
    const prioritisedFor = graph.prioritisedFor(t, repo).map((r) => r.ref);
    const boosted = Boolean(t.prioritised) || prioritisedFor.length > 0;
    const dependencyHeld = blockersOf(t).length > 0 || checkingBlockers.has(t.id);
    // The sync moves it to the repository's new pipeline shape; the old shape's agent mustn't start on it meanwhile.
    const switchTo = pendingShapeSwitch(t, repo, worked);
    const switching = switchTo ? `Moving to the ${repo.pipeline_shape} pipeline shape you chose for this repository` : null;
    let reason = dependencyBlock(blockersOf(t)) ?? (checkingBlockers.has(t.id) ? 'Checking what it depends on' : null) ?? switching ?? githubBlock.get(repo.id) ?? (t.push ? null : modeReason);
    if (!reason && step.kind === 'merge' && lanes.has(repo.id)) reason = `Waits for #${lanes.get(repo.id)} to merge first, so its conflicts are resolved once`;
    // A ticket held back for its own reasons keeps no connection.
    const cls = getAgent(agent);
    const gate: Gate = reason ? { blockedBy: reason, modelConnectionId: null, model: cls.model, billing: cls.billing } : agentGate(agent, t.bypass_limits ? bypassPool : pool, spentToday);
    const size = sizeAfterOom(t.id, agent, agentSize(agent, parseLabels(labelsOf(t)), Boolean(t.ui)));
    out.push({ ticket: t, repo, agent, mode, blockedBy: gate.blockedBy, hostId: null, size, slot: null, modelConnectionId: gate.modelConnectionId, model: gate.model, billing: gate.billing, pushed: Boolean(t.push), prioritised: Boolean(t.prioritised), bypassLimits: Boolean(t.bypass_limits), prioritisedFor, after: [], unblocks: graph.unblocks(t, repo), boosted, dependencyHeld, priority: stepPriority(switchTo ? { kind: 'agent', agent: switchTo as AgentName, mode: 'normal' } : step), repoPriority: repo.priority });
  }
  return out;
}

/** Every ticket Workshop could work on next, in order, each with the reason it's waiting (if any). */
export function buildQueue(s: Settings = getSettings(), now = Date.now(), opts: { ignoreMode?: boolean } = {}): Candidate[] {
  const hosts = hostLoads(now, s.timezone);
  const out = ticketCandidates(s, now, opts);
  // Hosts come last: a borrower leaves a larger pool to a larger ready candidate that could use it.
  // allocate rebuilds the queue after every start, so the borrower gets whatever is left.
  const waiting = out.filter((c) => !c.blockedBy).map((c) => c.size);
  const ready = hosts.filter((h) => h.healthy && h.available);
  const outsideSchedule = ready.length > 0 && ready.every((h) => !h.inSchedule);
  const hostFor = new Map(AGENT_SIZES.map((size) => [size, place(hosts, size, waiting)]));
  for (const c of out) {
    const at = hostFor.get(c.size)!;
    c.hostId = at?.hostId ?? null;
    c.slot = at?.slot ?? null;
    if (!c.blockedBy && !at) c.blockedBy = hosts.length ? (outsideSchedule ? 'Every agent host is outside its schedule' : 'Every agent host is busy or offline') : 'No agent hosts connected';
  }
  // Repository priority orders the queue but holds nothing back: the tick starts the first ticket that
  // fits a free slot, so a higher repo's ticket wins a slot it can use and leaves the rest to others.
  const queued = out.map((c) => ({ repo: c.repo.full_name, priority: c.repoPriority }));
  for (const c of out) if (!c.pushed && !c.boosted) c.after = priorityAhead(c.repoPriority, queued);
  // Tickets waiting on other tickets go last: they can't start until those finish, so listing them first
  // (a ticket further along outranks the earlier-stage ticket it waits on) only hides what will actually run.
  // Then pushed, prioritised, repository priority, then step, then tickets more open work waits on. Step goes
  // before the dependency graph so tickets further along finish first instead of every prerequisite
  // moving one stage at a time. The sort is stable, so the ticket order setting (from the query) decides ties.
  return out.sort((a, b) => Number(a.dependencyHeld) - Number(b.dependencyHeld) || Number(b.pushed) - Number(a.pushed) || Number(b.boosted) - Number(a.boosted) || b.repoPriority - a.repoPriority || a.priority - b.priority || b.unblocks - a.unblocks);
}

/**
 * The repository's tickets in the order the queue would start them, for moving tickets onto a new pipeline shape
 * next-first: a ticket waiting to move is ranked by the stage it moves to (see `ticketCandidates`).
 */
export function queueOrder(repoId: number): number[] {
  return buildQueue(getSettings(), Date.now(), { ignoreMode: true })
    .filter((c) => c.repo.id === repoId)
    .map((c) => c.ticket.id);
}

export function queueView(): QueueItem[] {
  return buildQueue().map((c) => ({
    ticketId: c.ticket.id,
    ticket: `${c.repo.full_name}#${c.ticket.number}`,
    title: c.ticket.title,
    next: c.mode === 'delta' ? 'Re-classify requested changes' : AGENT_INFO[c.agent].label,
    blockedBy: c.blockedBy,
    push: c.ticket.push,
    prioritised: c.prioritised,
    bypassLimits: c.bypassLimits,
    prioritisedFor: c.prioritisedFor,
    after: c.after,
    unblocks: c.unblocks,
  }));
}

/**
 * Reads the subscription's 5-hour and weekly usage with the agent image's usage-probe: a one-turn
 * `claude -p` with a tiny prompt, whose first API response reports both windows. Agent runs report
 * the same thing for free, so this only runs when no recent reading exists. Fails closed.
 */
/** A removed connection's id can be reused, so its failed check mustn't carry over. */
export const forgetProbe = (connectionId: number) => {
  probeFailedAt.delete(connectionId);
  probeStreak.delete(connectionId);
  forgetModels(connectionId);
};

/** The last allowance check of this connection failed less than 10 minutes ago. */
const probeFailing = (connectionId: number, now: number) => now - (probeFailedAt.get(connectionId) ?? 0) < 10 * 60_000;

/** A check already running for this connection is shared: the caller gets its result. */
export function probeAllowance(connectionId: number, force = false) {
  if (!force && probeFailing(connectionId, Date.now())) return Promise.resolve(undefined);
  const running = probing.get(connectionId);
  if (running) return running;
  const pending = readAllowance(connectionId).finally(() => probing.delete(connectionId));
  probing.set(connectionId, pending);
  return pending;
}

/**
 * Check connection's usage check. Unlike the timer's and Refresh's, a reading with room also ends the wait for a
 * reset time Claude gave earlier; if Claude still refuses, the next run just pauses again.
 */
export async function checkAllowance(connectionId: number) {
  const since = Date.now();
  const usage = await probeAllowance(connectionId, true);
  const c = getConnection(connectionId);
  // An automatic start limit leaves `limits.fiveHour` unused, so the pause limit says whether there's room.
  const limits = c?.fiveHourAuto ? stopLimits(c.limits) : c?.limits;
  const released = Boolean(usage && limits && hasRoom(usage, limits, getSettings(), Date.now()) && releaseLimit(connectionId, since));
  return { usage, released };
}

/** What the alert says happens while the usage check keeps failing. */
const FAILING_NOTE = 'Until it works, one agent at a time starts, judged on your last reading';

/** How long one host's usage check may take before Workshop gives up on it and tries the next host. */
export const PROBE_TIMEOUT_MS = 120_000;

/** The last few lines a probe printed, cut short, for an alert that says what Claude Code was doing. */
function lastOutput(lines: string[]): string {
  const text = lines.slice(-3).join(' ').replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `…${text.slice(-300)}` : text;
}

/**
 * One usage check on one host. A reading that arrives before the timeout counts even if the container's log never
 * closes (Podman's log stream sometimes stays open after the container exits). Otherwise the error says what the
 * check saw: whether Claude Code was still running, and its last output.
 */
async function probeOn(host: Connection, conn: Connection) {
  const env = environmentOf(host);
  await env.ensureImage(config.agentImage);
  const own = modelsOf(conn).step?.('probe');
  const id = await env.start({
    image: config.agentImage,
    cmd: ['usage-probe'],
    ...own,
    env: { ...modelsOf(conn).launchEnv('subscription'), ...own?.env },
    labels: { 'workshop.instance': config.instance, 'workshop.probe': String(conn.id) },
  });
  const claude: ClaudeRun = {};
  const out: string[] = [];
  const err: string[] = [];
  let state;
  try {
    try {
      await withTimeout(
        env.follow(id, 0, (l) => {
          if (l.stream === 'stdout') {
            out.push(l.text);
            readClaudeLine(claude, l.text);
          } else err.push(l.text);
        }),
        PROBE_TIMEOUT_MS,
      );
      state = await env.wait(id);
    } catch (e) {
      if (claude.usage) return claude.usage;
      if (!(e instanceof TimedOut)) throw e;
      const left = await env.inspect(id).catch(() => null);
      const what = !left ? '' : left.running ? 'Claude Code was still running' : `Claude Code exited with ${left.exitCode} but its log never closed`;
      const seen = lastOutput(err.length ? err : out);
      throw new Error([(e as Error).message.replace(/\.+$/, ''), what, seen && `last output: ${seen}`].filter(Boolean).join('; '));
    }
  } finally {
    await env.remove(id).catch(() => {}); // force-removes, so a stuck probe doesn't linger
  }
  // Some accounts answer without reporting their usage windows: it works, but the usage is unknown.
  if (!claude.usage && claude.result?.subtype === 'success' && !claude.result.isError) claude.usage = { fiveHour: null, sevenDay: null };
  if (!claude.usage) {
    const reason = claude.result?.errors.join(' ') || claude.result?.text || lastOutput(err);
    throw new Error(reason || `Claude Code didn't report usage (exit ${state.exitCode})`);
  }
  return claude.usage;
}

async function readAllowance(connectionId: number) {
  const conn = getConnection(connectionId);
  if (!hasSubscription(conn)) throw new Error('This Claude connection has no subscription token.');
  try {
    const hosts = probeHosts();
    if (!hosts.length) {
      throw new Error(
        listConnections('environment').length
          ? 'No agent host is switched on and reachable, and Workshop checks your allowance by briefly running Claude Code on one'
          : 'Add an agent host first: Workshop checks your allowance by briefly running Claude Code on one',
      );
    }
    // Each host in turn, so one host that can't reach Claude doesn't hold every launch back.
    const failures: string[] = [];
    let usage: ClaudeRun['usage'];
    for (const host of hosts) {
      try {
        usage = await probeOn(host, conn);
        break;
      } catch (e) {
        failures.push(hosts.length > 1 ? `on ${host.name}: ${(e as Error).message.replace(/\.+$/, '')}` : (e as Error).message.replace(/\.+$/, ''));
      }
    }
    if (!usage) throw new Error(failures.join('. '));
    const { fiveHour, sevenDay } = usage;
    recordProbe(connectionId, fiveHour, sevenDay);
    probeFailedAt.delete(connectionId);
    probeStreak.delete(connectionId);
    clearAlert('allowance-probe', `model:${connectionId}`);
    kick();
    return { fiveHour, sevenDay };
  } catch (e) {
    const now = Date.now();
    probeFailedAt.set(connectionId, now);
    const streak = probeStreak.get(connectionId) ?? { since: now, count: 0 };
    streak.count++;
    probeStreak.set(connectionId, streak);
    const reason = (e as Error).message.replace(/\.+$/, '');
    const what = `Couldn't read your ${conn.provider === 'openai' ? 'ChatGPT' : 'Claude'} usage (${conn.name})`;
    // One alert for the whole run of failures: how many, since when, and the latest reason.
    const message = streak.count === 1 ? `${what}: ${reason}. ${FAILING_NOTE}` : `${what} ${streak.count} times since ${formatTime(streak.since, getSettings().timezone, now)}. Latest: ${reason}. ${FAILING_NOTE}`;
    updateAlert('warning', 'allowance-probe', message, `model:${connectionId}`);
    throw e;
  }
}

export async function cleanup(s: Settings) {
  const cutoff = Date.now() - s.retentionDays * 86400_000;
  let deleted = false;
  for (const r of all<RunRow>("SELECT * FROM runs WHERE status IN ('succeeded', 'failed', 'cancelled', 'lost') AND ended_at < ?", cutoff)) {
    deleteLog(r.id);
    // A task's runs are its history: their outcomes stay on the task page and in later runs' prompts.
    if (r.task_id !== null) continue;
    run('DELETE FROM runs WHERE id = ?', r.id);
    deleted = true;
  }
  if (deleted) publish('runs');
  // Workspaces of finished runs whose host was unreachable when they ended.
  for (const r of all<RunRow>("SELECT * FROM runs WHERE status IN ('succeeded', 'failed', 'cancelled', 'lost') AND volume IS NOT NULL")) {
    const host = getConnection(r.environment_id);
    if (host?.status !== 'ok') continue;
    await environmentOf(host).removeVolume(r.volume!).then(
      () => run('UPDATE runs SET volume = NULL WHERE id = ?', r.id),
      () => {},
    );
  }
  sweepMedia(Date.now() - 30 * 86400_000);
  run('DELETE FROM alerts WHERE ack_at IS NOT NULL AND ack_at < ?', cutoff);
  run('DELETE FROM allowance_samples WHERE ts < ?', Date.now() - SAMPLE_RETENTION_MS);
  sweepExpiredTokens();
}
