import { describe, expect, it } from 'vitest';
import type { RunView, TaskView } from '../../server/src/api-types.ts';
import { replyBody, replyTarget } from '../src/reply.ts';

const run = (over: Partial<RunView> & { outcome?: 'done' | 'needs_info' | 'failed' }): RunView =>
  ({
    id: 'r1',
    agent: 'implement',
    browser: true,
    status: 'succeeded',
    result: { outcome: over.outcome ?? 'needs_info', summary: '', questions: [], findings: [], tests: null },
    ...over,
  }) as unknown as RunView;
const task = (latest: RunView | null, closed = false) => ({ closed, latest }) as Pick<TaskView, 'closed' | 'latest'>;

describe('Reply', () => {
  it('offers a reply after needs_info or done', () => {
    expect(replyTarget(task(run({})))).not.toBeNull();
    expect(replyTarget(task(run({ outcome: 'done' })))).not.toBeNull();
  });

  it('is hidden while a run is active or queued, when the task is closed, and after a failure', () => {
    expect(replyTarget(task(run({ status: 'running' })))).toBeNull();
    expect(replyTarget(task(run({ status: 'queued' })))).toBeNull();
    expect(replyTarget(task(run({}), true))).toBeNull();
    expect(replyTarget(task(run({ outcome: 'failed' })))).toBeNull();
    expect(replyTarget(task(null))).toBeNull();
  });

  it("starts the latest run's agent with the text as instructions", () => {
    expect(replyBody(run({}), '  Use the second option.\n')).toEqual({ agent: 'implement', prompt: 'Use the second option.', browser: true });
  });
});
