import { pipelineShapeStats } from '../shape-stats.ts';
import { ticketTotals } from '../ticket-totals.ts';
import fs from 'node:fs';
import path from 'node:path';
import { Router, type Request } from 'express';
import { acceptDefault, agentViews, markReviewed, updateAgent } from '../agents.ts';
import { startLoad } from '../batches.ts';
import { allowanceOf, allowanceViews, apiCapViews, apiSpendSince, forgetBurndown } from '../allowance.ts';
import type { AgentClassView, OutsidePullView, AgentName, AlertView, HostSchedule, LogEntry, ModelOption, PipelineShape, TaskRepo, TasksView, TicketLifecycle, TicketMedia, Overview, Settings, StatusSummary, TicketStatePatch, Usage, UsageRange } from '../api-types.ts';
import { all, one, run } from '../db.ts';
import { bus, openSse, publish } from '../events.ts';
import { listMedia, mediaDir, mediaView } from '../media.ts';
import { byQuality } from '../providers/anthropic/index.ts';
import { getConnection, hasApiKey, hasSubscription, listConnections, modelsOf, setApiCaps, setBurndown, setLimits } from '../providers/index.ts';
import { ACTIVE_STATUSES, getRun, logBus, readLog, runView, runViews, ticketRunViews } from '../runs.ts';
import { pushRefusal, startOfDay } from '../scheduler/gates.ts';
import { hostViews, kick, launchNow, MAX_TASK_PROMPT, newTask, queueView, refreshNow, resumeNow, startTaskRun, syncProgress, syncSoon, TASK_AGENT_ERROR } from '../scheduler/loop.ts';
import { requestPause, stopRun } from '../scheduler/runner.ts';
import { getSettings, saveSettings, TICKET_ORDERS } from '../settings.ts';
import { lifetimeSpend, USAGE_RANGES, usageHistory } from '../spend.ts';
import { listSkills } from '../skills.ts';
import { getTask, needsYouTaskViews, setTaskBypassLimits, setTaskClosed, setTaskOpenPr, taskTitle, taskView, taskViews } from '../tasks.ts';
import { activeRunId, dependencyGraphs, dropOutsidePull, editLabels, getRepo, getTicket, isAllowedTicket, isOutsidePull, labelsOf, listTicketViews, needsYouViews, outsidePullView, repoRef, setBypassLimits, setDismissed, setPrioritised, setPush, storeOutsidePull, ticketInScope, ticketView, vcsFor, type TicketRow } from '../tickets.ts';
import { label, SIZES, STAGES, stateEdits } from '../workflow/labels.ts';
import { CONTENT_TYPES, extType, validName } from '../workflow/media.ts';
import { AGENT_NAMES, shapesOf, TASK_AGENTS } from '../workflow/prompts.ts';
import { OPENAPI } from './openapi.ts';
import { check, HttpError, int, num } from './util.ts';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** How much of the queue the overview returns: what the Dashboard shows. */
const OVERVIEW_QUEUE_LIMIT = 8;

function alertViews(where: string, limit: number): AlertView[] {
  return all<{ id: number; level: AlertView['level']; kind: string; message: string; ref: string | null; created_at: number; ack_at: number | null }>(
    `SELECT * FROM alerts WHERE ${where} ORDER BY created_at DESC LIMIT ?`,
    limit,
  ).map((a) => ({ id: a.id, level: a.level, kind: a.kind, message: a.message, ref: a.ref, runId: alertRunId(a.ref), createdAt: a.created_at, ackAt: a.ack_at }));
}

/** The run an alert is about: a `run:` ref names it directly; a `ticket:` ref points at that ticket's latest run. */
function alertRunId(ref: string | null): string | null {
  const [type, id] = (ref ?? '').split(':');
  if (type === 'run') return one<{ id: string }>('SELECT id FROM runs WHERE id = ?', id)?.id ?? null;
  if (type === 'ticket') return one<{ id: string }>('SELECT id FROM runs WHERE ticket_id = ? ORDER BY started_at DESC LIMIT 1', Number(id))?.id ?? null;
  return null;
}

function validTimeZone(tz: unknown) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: String(tz) });
    return typeof tz === 'string' && tz.length > 0;
  } catch {
    return false;
  }
}

export const apiRouter = Router();

/** Dependency holds name their ticket ("Depends on #12"), so they're counted as one reason. */
const reasonGroup = (r: string | null) => (r?.startsWith('Depends on ') ? 'Depends on other tickets' : r);

/** How many queued tickets each reason holds back, most first: the first few rows alone can hide why nothing starts. */
export function waitingSummary(queue: { blockedBy: string | null }[]): Overview['queueWaiting'] {
  const counts = new Map<string | null, number>();
  for (const q of queue) counts.set(reasonGroup(q.blockedBy), (counts.get(reasonGroup(q.blockedBy)) ?? 0) + 1);
  return [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count);
}

apiRouter.get('/overview', (_req, res) => {
  const s = getSettings();
  const waiting = needsYouViews();
  const queue = queueView();
  const overview: Overview = {
    mode: s.mode,
    allowance: allowanceViews(),
    running: runViews("runs.status IN ('starting', 'running', 'publishing', 'paused') AND runs.publish_retry_at IS NULL"),
    queuedRuns: runViews("runs.status = 'queued'").reverse(),
    publishWaiting: runViews("runs.status = 'publishing' AND runs.publish_retry_at IS NOT NULL"),
    needsYou: waiting.filter((t) => !t.dismissed),
    needsYouTasks: needsYouTaskViews(),
    dismissed: waiting.filter((t) => t.dismissed),
    queue: queue.slice(0, OVERVIEW_QUEUE_LIMIT),
    queueTotal: queue.length,
    queueWaiting: waitingSummary(queue),
    hosts: hostViews(),
    alerts: alertViews('ack_at IS NULL', 20),
  };
  res.json(overview);
});

apiRouter.get('/status', (_req, res) => {
  const s = getSettings();
  const status: StatusSummary = {
    mode: s.mode,
    allowance: allowanceViews(),
    openAlerts: one<{ n: number }>('SELECT COUNT(*) AS n FROM alerts WHERE ack_at IS NULL')!.n,
  };
  res.json(status);
});

apiRouter.get('/usage/lifetime', (_req, res) => {
  res.json(lifetimeSpend(getSettings().timezone));
});

apiRouter.get('/usage/history', (req, res) => {
  const range = req.query.range ?? '30d';
  check(typeof range === 'string' && USAGE_RANGES.includes(range as UsageRange), 'Range must be 24h, 7d, 30d, 90d or all.');
  res.json(usageHistory(range as UsageRange, getSettings().timezone));
});

apiRouter.get('/pipeline-shapes', (req, res) => {
  const range = req.query.range ?? '30d';
  check(typeof range === 'string' && USAGE_RANGES.includes(range as UsageRange), 'Range must be 24h, 7d, 30d, 90d or all.');
  res.json(pipelineShapeStats(range as UsageRange));
});

apiRouter.get('/usage', (_req, res) => {
  const dayStart = startOfDay(Date.now(), getSettings().timezone);
  const usage: Usage = {
    allowance: allowanceViews(),
    apiSpendTodayUsd: apiSpendSince(dayStart),
    apiCaps: apiCapViews(dayStart),
  };
  res.json(usage);
});

/** A Claude subscription's own usage limits. */
apiRouter.put('/usage/limits/:connectionId', (req, res) => {
  const c = getConnection(Number(req.params.connectionId));
  check(hasSubscription(c), "That isn't a Claude subscription connection.", 404);
  const b = req.body ?? {};
  const limits = { ...c.limits };
  check(b.fiveHourAuto === undefined || typeof b.fiveHourAuto === 'boolean', 'Say whether Workshop should work out the 5-hour start limit for this subscription.');
  // A start limit on its own is a fixed one, as it was before Workshop could work it out.
  const auto: boolean = b.fiveHourAuto ?? (b.fiveHour === undefined && c.fiveHourAuto);
  if (b.fiveHour !== undefined) limits.fiveHour = num(b.fiveHour, '5-hour start limit', 0, 100);
  if (b.fiveHourStop !== undefined) limits.fiveHourStop = num(b.fiveHourStop, '5-hour pause limit', 0, 100);
  if (b.weekly !== undefined) limits.weekly = num(b.weekly, 'Weekly limit', 0, 100);
  check(b.burndown === undefined || typeof b.burndown === 'boolean', 'Say whether this subscription should follow the weekly burndown.');
  check(auto || limits.fiveHourStop >= limits.fiveHour, `Running agents can't pause below where new ones stop starting. Set the 5-hour pause limit to ${limits.fiveHour}% or more, or lower the start limit.`);
  setLimits(c.id, limits, auto);
  if (b.burndown !== undefined) setBurndown(c.id, b.burndown);
  forgetBurndown(c.id);
  // Launches and threshold-paused runs are reconsidered at once.
  kick();
  res.json(allowanceOf(c.id, c.name));
});

/** An API key's own billing limits. */
apiRouter.put('/usage/api-caps/:connectionId', (req, res) => {
  const c = getConnection(Number(req.params.connectionId));
  check(hasApiKey(c), "That isn't a Claude connection with an API key.", 404);
  const b = req.body ?? {};
  const caps = { ...c.apiCaps };
  if (b.perRunUsd !== undefined) caps.perRunUsd = num(b.perRunUsd, 'Limit per run', 0, 1000);
  if (b.dailyUsd !== undefined) caps.dailyUsd = num(b.dailyUsd, 'Limit per day', 0, 10000);
  setApiCaps(c.id, caps);
  kick();
  res.json(apiCapViews(startOfDay(Date.now(), getSettings().timezone)).find((v) => v.connectionId === c.id));
});

apiRouter.get('/openapi.json', (_req, res) => {
  res.json(OPENAPI);
});

apiRouter.get('/settings', (_req, res) => {
  res.json(getSettings());
});

/** Days of the week, 0 (Sunday) to 6, without repeats. */
function days(value: unknown): number[] {
  check(Array.isArray(value) && value.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6), 'Days must be numbers from 0 (Sunday) to 6.');
  return [...new Set<number>(value as number[])].sort();
}

function time(value: unknown): string {
  check(typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value), 'Times must be HH:MM, e.g. 22:00.');
  return value as string;
}

apiRouter.put('/settings', (req, res) => {
  const b = req.body ?? {};
  const patch: Partial<Settings> = {};
  if (b.mode !== undefined) {
    check(['paused', 'always'].includes(b.mode), 'Unknown operation mode.');
    patch.mode = b.mode;
  }
  if (b.timezone !== undefined) {
    check(validTimeZone(b.timezone), `"${b.timezone}" isn't a time zone. Use a name like Australia/Melbourne.`);
    patch.timezone = b.timezone;
  }
  check(b.days === undefined && b.start === undefined && b.end === undefined, 'Operating hours are set per agent host now: PUT /api/hosts/:id/schedule.');
  check(b.fiveHourMax === undefined && b.weeklyMax === undefined, 'Usage limits are set per subscription now: PUT /api/usage/limits/:connectionId.');
  check(b.apiRunCapUsd === undefined && b.apiDailyCapUsd === undefined, 'API billing limits are set per connection now: PUT /api/usage/api-caps/:connectionId.');
  if (b.pollMinutes !== undefined) patch.pollMinutes = int(b.pollMinutes, 'Polling interval', 1, 60);
  if (b.ticketOrder !== undefined) {
    check(TICKET_ORDERS.includes(b.ticketOrder), 'Unknown ticket order.');
    patch.ticketOrder = b.ticketOrder;
  }
  if (b.retentionDays !== undefined) patch.retentionDays = int(b.retentionDays, 'Retention', 1, 365);
  if (b.raiseAlertPerHour !== undefined) patch.raiseAlertPerHour = int(b.raiseAlertPerHour, 'Alert limit for opened tickets', 1, 1000);
  if (b.splitTickets !== undefined) {
    check(typeof b.splitTickets === 'boolean', 'Say whether to break large tickets down.');
    patch.splitTickets = b.splitTickets;
  }
  if (b.summaries !== undefined) {
    check(typeof b.summaries === 'boolean', 'Say whether to summarise what agents are working on.');
    patch.summaries = b.summaries;
  }
  if (b.authors !== undefined) {
    check(Array.isArray(b.authors) && b.authors.every((a: unknown) => typeof a === 'string'), 'Authors must be a list of GitHub usernames.');
    const authors = [...new Set<string>(b.authors.map((a: string) => a.trim().replace(/^@/, '')).filter(Boolean))];
    check(authors.every((a) => /^[A-Za-z0-9-]{1,39}$/.test(a)), 'GitHub usernames contain only letters, numbers and hyphens.');
    patch.authors = authors;
  }
  const before = getSettings();
  const next = saveSettings(patch);
  forgetBurndown(); // the time zone shapes the burndown
  // Newly allowed authors may have open tickets that earlier syncs skipped.
  if (patch.authors && patch.authors.join() !== before.authors.join()) run('UPDATE repos SET synced_at = NULL');
  publish('settings');
  syncSoon();
  res.json(next);
});

apiRouter.get('/agents', (_req, res) => {
  res.json(agentViews());
});

/** The pipeline shape whose instructions a request is about; left out, they're the agent's own `prompt` in `AgentClassView`. */
function agentShape(name: AgentName, shape: unknown): PipelineShape | undefined {
  if (shape === undefined) return undefined;
  const shapes = shapesOf(name);
  check(shapes.includes(shape as PipelineShape), shapes.length ? `Shape must be ${shapes.join(' or ')} for this agent.` : "This agent isn't part of a pipeline shape, so leave shape out.");
  return shape as PipelineShape;
}

apiRouter.put('/agents/:name', (req, res) => {
  const name = req.params.name as AgentName;
  check(AGENT_NAMES.includes(name), 'Unknown agent.', 404);
  const b = req.body ?? {};
  const patch: Partial<AgentClassView> = {};
  if ('model' in b) {
    check(b.model === null || (typeof b.model === 'string' && /^[\w.\-:]+$/.test(b.model)), 'Choose a model.');
    patch.model = b.model;
  }
  if ('effort' in b) {
    check(b.effort === null || EFFORTS.includes(b.effort), `Effort must be one of ${EFFORTS.join(', ')}.`);
    patch.effort = b.effort;
  }
  if ('billing' in b) {
    check(b.billing === 'subscription' || b.billing === 'api', 'Billing must be subscription or api.');
    patch.billing = b.billing;
  }
  if ('prompt' in b) {
    check(typeof b.prompt === 'string' && b.prompt.length <= 20_000, 'The prompt must be text under 20,000 characters.');
    patch.prompt = b.prompt;
  }
  if ('maxTurns' in b) patch.maxTurns = int(b.maxTurns, 'Max turns', 1, 2000);
  if ('timeoutMin' in b) patch.timeoutMin = int(b.timeoutMin, 'Time limit', 5, 1440);
  updateAgent(name, patch, agentShape(name, b.shape));
  kick();
  res.json(agentViews().find((a) => a.name === name));
});

apiRouter.post('/agents/:name/accept-default', (req, res) => {
  const name = req.params.name as AgentName;
  check(AGENT_NAMES.includes(name), 'Unknown agent.', 404);
  acceptDefault(name, agentShape(name, req.body?.shape));
  res.json(agentViews().find((a) => a.name === name));
});

apiRouter.post('/agents/:name/mark-reviewed', (req, res) => {
  const name = req.params.name as AgentName;
  check(AGENT_NAMES.includes(name), 'Unknown agent.', 404);
  markReviewed(name);
  res.json(agentViews().find((a) => a.name === name));
});

apiRouter.get('/models', (req, res) => {
  // ?usable=1 is the list a task's Model dropdown offers: connections that aren't paused, best model first.
  const usable = req.query.usable === '1';
  // One entry per model, whichever subscriptions offer it: which subscription runs an agent is your order on the
  // Connections page, not a choice made here. A subscription that pairs models (Codex) adds the model it would use.
  const conns = listConnections('model');
  const pairing = conns.map((c) => ({ c, provider: modelsOf(c) })).find((x) => x.provider.model && !x.c.paused)?.provider;
  const short = (id: string) => (pairing!.models().find((m) => m.id === id)?.label ?? id).replace(/\s*\(.*\)$/, '');
  const options = new Map<string, ModelOption>();
  for (const c of conns) {
    const provider = modelsOf(c);
    if (provider.model || (usable && c.paused)) continue;
    for (const m of provider.models()) {
      const seen = options.get(m.id);
      const billing = provider.billing().filter((b) => provider.models(b).some((x) => x.id === m.id));
      if (seen) seen.billing = [...new Set([...seen.billing, ...billing])];
      else options.set(m.id, { id: m.id, label: pairing ? `${m.label} / ${short(pairing.model!(m.id))}` : m.label, billing });
    }
  }
  if (!usable) return void res.json([...options.values()]);
  const order = byQuality([...options.keys()]);
  res.json(order.map((id) => options.get(id)!));
});

apiRouter.get('/tickets', (req, res) => {
  res.json(listTicketViews(req.query.closed === '1'));
});

apiRouter.get('/ticket-totals', (_req, res) => {
  res.json(ticketTotals());
});

apiRouter.get('/dependencies', (_req, res) => {
  res.json(dependencyGraphs());
});

function hostId(req: Request): number {
  const id = int(req.params.id, 'Host id', 1, Number.MAX_SAFE_INTEGER);
  check(getConnection(id)?.kind === 'environment', 'Agent host not found.', 404);
  return id;
}

apiRouter.get('/hosts', (_req, res) => {
  res.json(hostViews());
});

apiRouter.put('/hosts/:id', (req, res) => {
  const id = hostId(req);
  const { available } = req.body ?? {};
  check(typeof available === 'boolean', 'available must be true or false.');
  // json_set leaves updated_at alone, so the cached client (and its pinned SSH host key) stays.
  run("UPDATE connections SET config = json_set(config, '$.available', json(?)) WHERE id = ?", JSON.stringify(available), id);
  publish('connections');
  kick();
  res.json(hostViews().find((h) => h.id === id));
});

apiRouter.put('/hosts/:id/schedule', (req, res) => {
  const id = hostId(req);
  const b = req.body ?? {};
  const chosen = days(b.days);
  check(chosen.length > 0, 'Choose at least one day. To stop new agents on this host, switch it off instead.');
  const schedule: HostSchedule = { days: chosen, start: time(b.start), end: time(b.end), timezone: null };
  if (b.timezone !== undefined && b.timezone !== null) {
    check(validTimeZone(b.timezone), `"${b.timezone}" isn't a time zone. Use a name like Australia/Melbourne.`);
    schedule.timezone = b.timezone;
  }
  run("UPDATE connections SET config = json_set(config, '$.schedule', json(?)) WHERE id = ?", JSON.stringify(schedule), id);
  forgetBurndown(); // host schedules shape the burndown
  publish('connections');
  kick();
  res.json(hostViews().find((h) => h.id === id));
});

apiRouter.delete('/hosts/:id/schedule', (req, res) => {
  const id = hostId(req);
  run("UPDATE connections SET config = json_remove(config, '$.schedule') WHERE id = ?", id);
  forgetBurndown(); // host schedules shape the burndown
  publish('connections');
  kick();
  res.json(hostViews().find((h) => h.id === id));
});

apiRouter.post('/tickets/:id/launch', (req, res) => {
  const id = launchNow(int(req.params.id, 'Ticket id', 1, Number.MAX_SAFE_INTEGER));
  res.status(202).json(runView(id));
});

apiRouter.get('/tasks', (_req, res) => {
  const repos = all<{ id: number; full_name: string }>('SELECT id, full_name FROM repos ORDER BY enabled DESC, full_name').map((r): TaskRepo => ({ id: r.id, fullName: r.full_name }));
  const body: TasksView = { repos, agents: TASK_AGENTS, tasks: taskViews(), skills: listSkills() };
  res.json(body);
});

const MAX_TASK_TITLE = 200;

function taskAgent(value: unknown, fallback: AgentName | null): AgentName {
  if (value === undefined && fallback) return fallback;
  check(TASK_AGENTS.includes(value as AgentName), TASK_AGENT_ERROR);
  return value as AgentName;
}

/** The model a task run is told to use: one a model connection offers, or null for the agent's own. */
function taskModel(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  check(typeof value === 'string', 'model must be text.');
  const id = value as string;
  const offered = listConnections('model').some((c) => {
    const provider = modelsOf(c);
    return !provider.model && provider.models().some((m) => m.id === id);
  });
  check(offered, `No connection offers the model "${id}". Choose one from the list.`);
  return id;
}

const browserFlag = (value: unknown) => {
  check(value === undefined || typeof value === 'boolean', 'Say whether the agent gets a browser: browser must be true or false.');
  return value === true;
};

const MAX_TASK_SKILLS = 20;

/** The skill names a new task asks for: a list of shipped skills, without repeats. */
function skillList(value: unknown): string[] {
  if (value === undefined) return [];
  check(Array.isArray(value) && value.length <= MAX_TASK_SKILLS && value.every((s) => typeof s === 'string'), 'skills must be a list of skill names.');
  const names = [...new Set(value as string[])];
  const available = listSkills().map((s) => s.name);
  for (const name of names) {
    check(available.includes(name), `Workshop has no skill called "${name}". ${available.length ? `Available skills: ${available.join(', ')}.` : 'Workshop has no skills to offer.'}`);
  }
  return names;
}
const pullRequestFlag = (value: unknown) => {
  check(value === undefined || typeof value === 'boolean', 'Say whether to open a pull request: openPullRequest must be true or false.');
  return value === true;
};

/** Creates a task, a virtual ticket outside the workflow, and starts its first agent now or not at all. */
apiRouter.post('/tasks', async (req, res) => {
  const b = req.body ?? {};
  const repoId = int(b.repoId, 'Repository id', 1, Number.MAX_SAFE_INTEGER);
  const body = typeof b.body === 'string' ? b.body.trim() : '';
  check(body.length >= 1, 'Describe the task for the agent.');
  check(body.length <= MAX_TASK_PROMPT, 'Describe the task in under 20,000 characters.');
  check(b.title === undefined || b.title === null || typeof b.title === 'string', 'title must be text.');
  const given = typeof b.title === 'string' ? b.title.trim() : '';
  check(given.length <= MAX_TASK_TITLE, `Keep the title under ${MAX_TASK_TITLE} characters.`);
  const skills = skillList(b.skills);
  const id = await newTask({ repoId, title: given || taskTitle(body), body, agent: taskAgent(b.agent, 'task'), browser: browserFlag(b.browser), openPullRequest: pullRequestFlag(b.openPullRequest), skills, model: taskModel(b.model) });
  kick();
  res.status(202).json(taskView(id));
});

function taskOf(id: string) {
  const task = getTask(Number(id));
  check(task, 'Task not found.', 404);
  return task;
}

apiRouter.get('/tasks/:id', (req, res) => {
  res.json(taskView(taskOf(req.params.id).id));
});

/** Starts another agent on a task, with optional instructions. */
apiRouter.post('/tasks/:id/runs', async (req, res) => {
  const task = taskOf(req.params.id);
  const b = req.body ?? {};
  const agent = taskAgent(b.agent, null);
  check(b.prompt === undefined || b.prompt === null || typeof b.prompt === 'string', 'prompt must be text.');
  const prompt = typeof b.prompt === 'string' ? b.prompt.trim() : '';
  check(prompt.length <= MAX_TASK_PROMPT, 'Keep the instructions under 20,000 characters.');
  const id = await startTaskRun({ task, agent, prompt: prompt || null, browser: browserFlag(b.browser), model: taskModel(b.model) });
  kick();
  res.status(202).json(runView(id));
});

/** Loads a task run's ticket batch onto GitHub: least dependent first, each held with workshop/skip until linked. */
apiRouter.post('/tasks/:id/runs/:runId/tickets', (req, res) => {
  const task = taskOf(req.params.id);
  const r = getRun(req.params.runId);
  check(r && r.task_id === task.id, 'Run not found.', 404);
  check(!ACTIVE_STATUSES.includes(r!.status), 'The run is still going. Load its tickets once it finishes.', 409);
  const batch = one<{ errors: string | null; load_status: string }>('SELECT errors, load_status FROM run_batches WHERE run_id = ?', r!.id);
  check(batch, 'This run left no ticket batch.');
  check(batch!.errors === null, "This batch has errors, so Workshop can't load it. Ask the agent to fix them in another run.");
  check(batch!.load_status !== 'loading', 'The tickets are already loading.', 409);
  check(batch!.load_status !== 'loaded', 'These tickets are already on GitHub.', 409);
  void startLoad(r!.id);
  res.status(202).json(runView(r!.id));
});

apiRouter.put('/tasks/:id/closed', (req, res) => {
  const task = taskOf(req.params.id);
  check(typeof req.body?.closed === 'boolean', 'Say whether the task is closed: closed must be true or false.');
  setTaskClosed(task.id, req.body.closed);
  res.json(taskView(task.id));
});

apiRouter.put('/tasks/:id/open-pull-request', (req, res) => {
  const task = taskOf(req.params.id);
  check(typeof req.body?.openPullRequest === 'boolean', 'Say whether to open a pull request: openPullRequest must be true or false.');
  setTaskOpenPr(task.id, req.body.openPullRequest);
  res.json(taskView(task.id));
});

apiRouter.put('/tasks/:id/bypass-limits', (req, res) => {
  const task = taskOf(req.params.id);
  check(typeof req.body?.bypassLimits === 'boolean', "Say whether this task's agents should ignore your usage limits.");
  setTaskBypassLimits(task.id, req.body.bypassLimits);
  if (req.body.bypassLimits) kick(); // starts its queued run, or resumes one paused at your limits
  res.json(taskView(task.id));
});

function pushableTicket(id: string) {
  const t = getTicket(Number(id));
  const repo = t && getRepo(t.repo_id);
  check(t && repo?.enabled && isAllowedTicket(t, repo), 'Ticket not found.', 404);
  return { t: t!, repo: repo! };
}

apiRouter.post('/tickets/:id/push', (req, res) => {
  const { t, repo } = pushableTicket(req.params.id);
  check(ticketInScope(t, repo), "This repository only works on nominated tickets. Nominate this ticket first.", 409);
  const scope = req.body?.scope;
  check(scope === 'stage' || scope === 'lifecycle', 'Choose "stage" or "lifecycle".');
  const refusal = pushRefusal({ labels: labelsOf(t), open: t.state === 'open', running: Boolean(activeRunId(t.id)) }, scope);
  check(!refusal, refusal ?? '', 409);
  setPush(t, scope);
  kick();
  res.json(ticketView(t, repo));
});

apiRouter.put('/tickets/:id/nominated', async (req, res) => {
  const { t, repo } = pushableTicket(req.params.id);
  const nominated = req.body?.nominated;
  check(typeof nominated === 'boolean', 'Say whether to nominate the ticket.');
  check(repo.selection === 'nominated', "This repository works on its whole backlog, so tickets don't need nominating.", 409);
  await editLabels(t, nominated ? [label.nominated] : [], nominated ? [] : [label.nominated]);
  if (nominated) kick();
  res.json(ticketView(t, repo));
});

apiRouter.put('/tickets/:id/dismissed', (req, res) => {
  const { t, repo } = pushableTicket(req.params.id);
  const dismissed = req.body?.dismissed;
  check(typeof dismissed === 'boolean', 'Say whether to dismiss the ticket.');
  check(!dismissed || ticketView(t, repo).attention, "This ticket isn't waiting on you, so there's nothing to dismiss.", 409);
  setDismissed(t, dismissed);
  res.json(ticketView(t, repo));
});

apiRouter.put('/tickets/:id/prioritised', (req, res) => {
  const { t, repo } = pushableTicket(req.params.id);
  const prioritised = req.body?.prioritised;
  check(typeof prioritised === 'boolean', 'Say whether to prioritise the ticket.');
  if (prioritised) {
    check(t.state === 'open', 'This ticket is closed.', 409);
    check(ticketInScope(t, repo), 'This repository only works on nominated tickets. Nominate this ticket first.', 409);
  }
  setPrioritised(t, prioritised);
  if (prioritised) kick();
  res.json(ticketView(t, repo));
});

apiRouter.put('/tickets/:id/bypass-limits', (req, res) => {
  const { t, repo } = pushableTicket(req.params.id);
  const bypassLimits = req.body?.bypassLimits;
  check(typeof bypassLimits === 'boolean', 'Say whether this ticket should ignore your usage limits.');
  if (bypassLimits) {
    check(t.state === 'open', 'This ticket is closed.', 409);
    check(ticketInScope(t, repo), 'This repository only works on nominated tickets. Nominate this ticket first.', 409);
  }
  setBypassLimits(t, bypassLimits);
  if (bypassLimits) kick(); // launches it, or resumes its run paused at your limits
  res.json(ticketView(t, repo));
});

apiRouter.delete('/tickets/:id/push', (req, res) => {
  const { t, repo } = pushableTicket(req.params.id);
  setPush(t, null);
  res.json(ticketView(t, repo));
});

apiRouter.put('/tickets/:id/state', async (req, res) => {
  const { t, repo } = pushableTicket(req.params.id);
  const b = req.body ?? {};
  const patch: TicketStatePatch = {};
  if ('stage' in b) {
    check(b.stage === null || STAGES.includes(b.stage), 'Choose a stage.');
    patch.stage = b.stage;
  }
  if ('size' in b) {
    check(b.size === null || SIZES.includes(b.size), 'Choose a size: XS, S, M, L or XL.');
    patch.size = b.size;
  }
  for (const key of ['needsInfo', 'skip', 'failed'] as const) {
    if (!(key in b)) continue;
    check(typeof b[key] === 'boolean', 'needsInfo, skip and failed must be true or false.');
    patch[key] = b[key];
  }
  check(Object.keys(patch).length, 'Send at least one of stage, size, needsInfo, skip or failed.');
  check(!activeRunId(t.id), 'An agent is working on this ticket. Stop it in the run view first.', 409);
  check(patch.stage !== 'reconcile' || t.rescue, "Workshop has no saved work to reconcile on this ticket. Choose another stage.");
  const { add, remove } = stateEdits(labelsOf(t), patch);
  try {
    await editLabels(t, add, remove);
  } catch (err) {
    throw new HttpError(502, `Couldn't update the labels on GitHub: ${(err as Error).message}`);
  }
  if (remove.includes(label.stage('reconcile'))) run('UPDATE tickets SET rescue = NULL WHERE id = ?', t.id);
  if (remove.includes(label.failed)) run('UPDATE tickets SET failures = 0 WHERE id = ?', t.id);
  kick();
  res.json(ticketView(t, repo));
});

apiRouter.get('/sync', (_req, res) => {
  res.json(syncProgress());
});

apiRouter.post('/sync', (_req, res) => {
  void syncSoon();
  res.status(202).json(syncProgress());
});

apiRouter.post('/refresh', (_req, res) => {
  void refreshNow();
  res.status(202).json(syncProgress());
});

function ticketParam(idParam: string) {
  check(/^[1-9]\d*$/.test(idParam), 'Ticket ids are whole numbers.');
  const t = getTicket(Number(idParam));
  check(t, 'Ticket not found.', 404);
  return t;
}

function outsideParams(req: Request) {
  const { id, number } = req.params as { id: string; number?: string };
  check(/^[1-9]\d*$/.test(id), 'Repository ids are whole numbers.');
  const repo = getRepo(Number(id));
  check(repo, 'Repository not found.', 404);
  if (number === undefined) return { repo, number: 0 };
  check(/^[1-9]\d*$/.test(number), 'Pull request numbers are whole numbers.');
  return { repo, number: Number(number) };
}

const pullRow = (repoId: number, number: number) => one<TicketRow>("SELECT * FROM tickets WHERE repo_id = ? AND number = ? AND kind = 'pr'", repoId, number);

apiRouter.get('/repos/:id/pull-requests', async (req, res) => {
  const { repo } = outsideParams(req);
  let pulls;
  try {
    pulls = await vcsFor(repo).listPullRequests(repoRef(repo));
  } catch (err) {
    throw new HttpError(502, `Workshop couldn't list the pull requests: ${(err as Error).message}`);
  }
  const rows = new Map(all<TicketRow>("SELECT * FROM tickets WHERE repo_id = ? AND kind = 'pr'", repo.id).map((r) => [r.number, r]));
  const body: OutsidePullView[] = pulls
    .filter(isOutsidePull)
    .sort((a, b) => b.number - a.number)
    .map((p) => outsidePullView(p, rows.get(p.number)));
  res.json(body);
});

apiRouter.post('/repos/:id/pull-requests/:number/approve', async (req, res) => {
  check(!res.locals.token, "API tokens can't approve code. Sign in to Workshop to approve a pull request.", 403);
  const { repo, number } = outsideParams(req);
  const sha = (req.body ?? {}).sha;
  check(typeof sha === 'string' && /^[0-9a-f]{40}$/i.test(sha), "Say which commit you're approving (sha).");
  check(repo.enabled, 'Turn the repository on first.', 409);
  let pull;
  try {
    pull = await vcsFor(repo).pullRequest(repoRef(repo), number);
  } catch (err) {
    throw new HttpError(502, `Workshop couldn't read the pull request: ${(err as Error).message}`);
  }
  check(pull, `Pull request #${number} wasn't found in ${repo.full_name}.`, 404);
  check(pull.state !== 'merged', `Pull request #${number} is already merged.`, 409);
  check(pull.state !== 'closed', `Pull request #${number} is closed.`, 409);
  check(!pull.draft, `Pull request #${number} is a draft. Approve it once it's ready for review.`, 409);
  check(!pull.headRef.startsWith('workshop/'), 'Workshop opened this pull request itself. It follows it through its ticket.', 409);
  check(pull.headRepo !== undefined, "The fork this pull request came from was deleted, so Workshop can't merge it.", 409);
  check(sha.toLowerCase() === pull.headSha.toLowerCase(), `Pull request #${number} has new commits since you looked. Review them, then approve again.`, 409);
  const existing = pullRow(repo.id, number);
  if (existing?.approved_sha === pull.headSha) return void res.json(ticketView(existing, repo));
  const row = storeOutsidePull(repo, pull, { by: null, here: true, repin: true });
  publish('tickets');
  try {
    await editLabels(row, [label.stage('merge')], []);
  } catch (err) {
    throw new HttpError(502, `Workshop recorded your approval but couldn't add the label on GitHub: ${(err as Error).message.replace(/\.$/, '')}. It tries again on the next sync.`);
  }
  kick();
  res.json(ticketView(row, repo));
});

apiRouter.post('/repos/:id/pull-requests/:number/unapprove', async (req, res) => {
  const { repo, number } = outsideParams(req);
  const row = pullRow(repo.id, number);
  check(row, `Workshop isn't following pull request #${number}.`, 404);
  check(row.approved_here === 1, `${row.approved_by ?? 'Someone'} approved this pull request on GitHub. Request changes there to stop Workshop merging it.`, 409);
  check(!activeRunId(row.id), 'An agent is working on this pull request. Stop its run first.', 409);
  try {
    await dropOutsidePull(repo, number, labelsOf(row), row);
  } catch (err) {
    throw new HttpError(502, `Couldn't remove the label on GitHub: ${(err as Error).message}`);
  }
  publish('tickets');
  res.json({ ok: true });
});

apiRouter.get('/tickets/:id', (req, res) => {
  const t = ticketParam(req.params.id);
  const body: TicketLifecycle = { ticket: ticketView(t, getRepo(t.repo_id)!), runs: ticketRunViews(t.id), media: listMedia(t.id).map(mediaView) };
  res.json(body);
});

apiRouter.get('/tickets/:id/media', (req, res) => {
  const t = ticketParam(req.params.id);
  const body: TicketMedia = { ticketId: t.id, ticket: `${getRepo(t.repo_id)!.full_name}#${t.number}`, title: t.title, items: listMedia(t.id).map(mediaView) };
  res.json(body);
});

apiRouter.get('/tickets/:id/media/:name', (req, res) => {
  const t = ticketParam(req.params.id);
  const name = req.params.name;
  check(validName(name), "That isn't a media file name.");
  const row = listMedia(t.id).find((m) => m.name === name);
  const type = extType(name);
  check(row && type, 'Image not found.', 404);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(path.join(mediaDir(t.id), name));
  } catch {
    throw new HttpError(404, 'Image not found.');
  }
  res.type(CONTENT_TYPES[type]);
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `inline; filename="${name}"`,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-cache',
  });
  res.send(bytes);
});

apiRouter.get('/runs', (req, res) => {
  const ticket = Number(req.query.ticket);
  res.json(ticket ? runViews('runs.ticket_id = ?', ticket) : runViews());
});

apiRouter.get('/runs/:id', (req, res) => {
  const view = runView(req.params.id);
  check(view, 'Run not found.', 404);
  res.json(view);
});

apiRouter.post('/runs/:id/stop', async (req, res) => {
  await stopRun(req.params.id, 'Stopped from Workshop.', true);
  res.json(runView(req.params.id));
});

apiRouter.post('/runs/:id/pause', (req, res) => {
  requestPause(req.params.id);
  res.json(runView(req.params.id));
});

apiRouter.post('/runs/:id/resume', (req, res) => {
  resumeNow(req.params.id);
  res.json(runView(req.params.id));
});

/**
 * The run's log as Server-Sent Events: everything so far, then live lines. Resumes from Last-Event-ID
 * or `?after=` (a fresh EventSource doesn't send the header). Ends with an `end` event, and closes,
 * once the run is no longer active, so a finished run doesn't hold a browser connection.
 */
apiRouter.get('/runs/:id/log', (req, res) => {
  const id = req.params.id;
  check(getRun(id), 'Run not found.', 404);
  const given = req.get('last-event-id') ?? req.query.after;
  const resume = typeof given === 'string' && /^\d+$/.test(given) ? Number(given) : -1;
  const after = resume;
  const onLine = (index: number, entry: LogEntry) => send(entry, index);
  let done = false;
  const finish = () => {
    if (done) return; // two publishes in one tick must not write after the response ended
    done = true;
    bus.off('topic', onTopic);
    send({}, undefined, 'end');
    res.end();
  };
  // setRun publishes 'runs' after the last line is appended, so `end` never cuts off the tail.
  const onTopic = (topic: string) => {
    if (topic !== 'runs') return;
    const r = getRun(id);
    if (!r || !ACTIVE_STATUSES.includes(r.status)) finish();
  };
  const send = openSse(res, () => {
    logBus.off(id, onLine);
    bus.off('topic', onTopic);
  });
  // readLog is synchronous, so no line can be appended between replaying the file and subscribing.
  readLog(id).forEach((entry, index) => {
    if (index > after) send(entry, index);
  });
  if (!ACTIVE_STATUSES.includes(getRun(id)!.status)) return finish();
  logBus.on(id, onLine);
  bus.on('topic', onTopic);
});

/** The run's log as a downloadable JSON Lines file, one entry per line, for analysis outside Workshop. */
apiRouter.get('/runs/:id/export', (req, res) => {
  const id = req.params.id;
  check(getRun(id), 'Run not found.', 404);
  res.type('application/x-ndjson');
  res.attachment(`workshop-run-${id}.jsonl`);
  res.send(readLog(id).map((e) => JSON.stringify(e) + '\n').join(''));
});

apiRouter.get('/alerts', (_req, res) => {
  res.json(alertViews('1 = 1', 200));
});

apiRouter.post('/alerts/:id/ack', (req, res) => {
  run('UPDATE alerts SET ack_at = ? WHERE id = ? AND ack_at IS NULL', Date.now(), Number(req.params.id));
  publish('alerts');
  res.json({ ok: true });
});

apiRouter.post('/alerts/ack-all', (_req, res) => {
  run('UPDATE alerts SET ack_at = ? WHERE ack_at IS NULL', Date.now());
  publish('alerts');
  res.json({ ok: true });
});

/** Tells the browser which data changed, so it refetches only those views. */
apiRouter.get('/events', (_req, res) => {
  const onTopic = (topic: string) => send({ topic });
  const send = openSse(res, () => bus.off('topic', onTopic));
  bus.on('topic', onTopic);
});
