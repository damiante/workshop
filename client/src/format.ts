import type { AgentName, PipelineShape, RunStatus, RunView, Stage, TaskSummary, TicketView } from '../../server/src/api-types.ts';

export const AGENT_LABEL: Record<AgentName, string> = {
  classifier: 'Classifier',
  design: 'Design',
  'design-review': 'Design adversary',
  implement: 'Implementation',
  build: 'Build',
  'code-review': 'Code reviewer',
  merge: 'Merge',
  task: 'Task',
};

export const SHAPE_LABEL: Record<PipelineShape, string> = { staged: 'Staged', build: 'Build' };

/** What a run works on: its ticket, linking to the ticket's lifecycle, or "Task 3 in owner/repo", linking to the task. */
export function runSubject(run: Pick<RunView, 'ticketId' | 'ticket' | 'repo' | 'task'>): { text: string; to: string } {
  if (run.task) return { text: `Task ${run.task.id} in ${run.repo}`, to: `/tasks/${run.task.id}` };
  return { text: run.ticket ?? run.repo, to: `/tickets/${run.ticketId}` };
}

/** The second line under a run's subject: the ticket's title, or the task's. */
export const runTitle = (run: Pick<RunView, 'ticketTitle' | 'task'>) => run.task?.title ?? run.ticketTitle ?? '';

const ACTIVE: RunStatus[] = ['queued', 'starting', 'running', 'publishing', 'paused'];
export const isActive = (run: Pick<RunView, 'status'>) => ACTIVE.includes(run.status);

/** Where a task stands: closed, its agent's status while one works, or what the latest agent reported. */
export function taskState(t: Pick<TaskSummary, 'closed' | 'latest'>): { label: string; tone: Tone } {
  if (t.closed) return { label: 'Closed', tone: 'idle' };
  const run = t.latest;
  if (!run) return { label: 'No agents yet', tone: 'idle' };
  // A run that failed or was stopped after the agent reported (a failed push, say) shows how it ended.
  if (isActive(run) || !run.result || run.status !== 'succeeded') return runStatus(run);
  if (run.result.outcome === 'needs_info') return { label: 'Needs your answer', tone: 'attention' };
  if (run.result.outcome === 'failed') return { label: 'Failed', tone: 'error' };
  return { label: 'Done', tone: 'ok' };
}

/** What a task on the Needs you list wants from you, by how its latest agent ended. */
export function taskNeeds(t: Pick<TaskSummary, 'closed' | 'latest'>): { label: string; tone: Tone; text: string } {
  const state = taskState(t);
  if (t.latest?.status === 'succeeded') {
    if (t.latest.result?.outcome === 'needs_info') return { label: 'Question', tone: 'attention', text: "Answer the agent's questions, or close the task" };
    if (t.latest.result?.outcome !== 'failed') return { label: 'Review', tone: 'attention', text: 'Review the outcome, then start another agent or close the task' };
  }
  return { ...state, text: 'See what happened, then start another agent or close the task' };
}

export const STAGE_TEXT: Record<Stage, string> = {
  design: 'Design',
  'design-review': 'Design review',
  implement: 'Implementation',
  build: 'Build',
  'code-review': 'Code review',
  'pr-review': 'Your review',
  merge: 'Merge',
  reclassify: 'Re-classify changes',
  reconcile: 'Reconcile pushed work',
};

export const RUN_STATUS: Record<RunStatus, { label: string; tone: Tone }> = {
  queued: { label: 'Queued', tone: 'idle' },
  starting: { label: 'Preparing', tone: 'running' },
  running: { label: 'Working', tone: 'running' },
  publishing: { label: 'Publishing', tone: 'running' },
  paused: { label: 'Paused for usage limit', tone: 'attention' },
  succeeded: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'error' },
  cancelled: { label: 'Stopped', tone: 'idle' },
  lost: { label: 'Lost', tone: 'error' },
};

export type Tone = 'ok' | 'attention' | 'error' | 'idle' | 'running';

/** What a ticket's status line says on the Tickets page, or null when it has nothing to flag. */
export function ticketStatus(t: Pick<TicketView, 'activeRunId' | 'failed' | 'needsInfo' | 'skipped'>): { tone: Tone; text: string } | null {
  if (t.activeRunId) return { tone: 'running', text: 'Agent working' };
  if (t.failed) return { tone: 'error', text: 'Stopped after failures' };
  if (t.needsInfo) return { tone: 'attention', text: 'Waiting for your answer' };
  if (t.skipped) return { tone: 'idle', text: 'Skipped' };
  return null;
}

/** A run's status label, telling a pause you made, one that lets older agents finish, or a move off a paused subscription, apart from one for usage. */
export function runStatus(run: Pick<RunView, 'status' | 'pauseReason'>): { label: string; tone: Tone } {
  if (run.status === 'paused' && run.pauseReason === 'manual') return { label: 'Paused by you', tone: 'attention' };
  if (run.status === 'paused' && run.pauseReason === 'throttle') return { label: 'Paused for older agents', tone: 'attention' };
  if (run.status === 'paused' && run.pauseReason === 'connection') return { label: 'Paused: subscription paused', tone: 'attention' };
  return RUN_STATUS[run.status];
}

export function duration(from: number, to = Date.now()) {
  const minutes = Math.max(0, Math.round((to - from) / 60_000));
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function ago(ms: number | null, now = Date.now()) {
  if (!ms) return 'never';
  return `${duration(ms, now)} ago`.replace('under a minute ago', 'just now');
}

export const clock = (ms: number) =>
  new Date(ms).toLocaleString([], Math.abs(ms - Date.now()) < 20 * 3600_000 ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' });

/** A time that may be weeks away: `clock` within 6 days, otherwise with the date, e.g. "Mon 7 Dec, 14:00". */
export const when = (ms: number, now = Date.now()) =>
  Math.abs(ms - now) < 6 * 86400_000 ? clock(ms) : new Date(ms).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

export const money = (usd: number | null) => (usd === null ? null : `$${usd.toFixed(2)}`);

export function tokens(n: number | null) {
  if (n === null) return null;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B tokens`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M tokens`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k tokens`;
  return `${n} tokens`;
}
