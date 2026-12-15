import type { RunView, TaskView } from '../../server/src/api-types.ts';
import { isActive } from './format.ts';

/** The run a Reply answers: the task's latest, when it ended with questions or a report and nothing is active or queued. */
export function replyTarget(task: Pick<TaskView, 'closed' | 'latest'>): RunView | null {
  const run = task.latest;
  if (task.closed || !run || isActive(run) || run.status !== 'succeeded') return null;
  return run.result && (run.result.outcome === 'needs_info' || run.result.outcome === 'done') ? run : null;
}

/** The start-run request a reply makes: the same agent, browser setting and model choice, the owner's text as instructions. */
export function replyBody(run: Pick<RunView, 'agent' | 'browser' | 'modelChoice'>, text: string) {
  return { agent: run.agent, prompt: text.trim(), browser: run.browser, ...(run.modelChoice ? { model: run.modelChoice } : {}) };
}
