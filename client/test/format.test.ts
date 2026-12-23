import { describe, expect, it } from 'vitest';
import type { RunView } from '../../server/src/api-types.ts';
import { clock, runStatus, taskNeeds, taskState, tokens, when } from '../src/format.ts';

describe('runStatus', () => {
  it('tells the reasons a run is paused apart', () => {
    expect(runStatus({ status: 'paused', pauseReason: 'limit' }).label).toBe('Paused for usage limit');
    expect(runStatus({ status: 'paused', pauseReason: 'manual' }).label).toBe('Paused by you');
    expect(runStatus({ status: 'paused', pauseReason: 'throttle' }).label).toBe('Paused for older agents');
    expect(runStatus({ status: 'paused', pauseReason: 'connection' }).label).toBe('Paused: subscription paused');
    expect(runStatus({ status: 'running', pauseReason: null }).label).toBe('Working');
  });
});

describe('taskState', () => {
  const run = (over: object) => ({ status: 'succeeded', pauseReason: null, result: { outcome: 'done', summary: 's', questions: [], tests: null, findings: [] }, ...over }) as unknown as RunView;
  it('follows the latest outcome, closed first', () => {
    expect(taskState({ closed: true, latest: run({}) }).label).toBe('Closed');
    expect(taskState({ closed: false, latest: null }).label).toBe('No agents yet');
    expect(taskState({ closed: false, latest: run({}) }).label).toBe('Done');
    expect(taskState({ closed: false, latest: run({ result: { outcome: 'needs_info', summary: 's', questions: ['q'], tests: null, findings: [] } }) }).label).toBe('Needs your answer');
    expect(taskState({ closed: false, latest: run({ status: 'running', result: null }) }).label).toBe('Working');
  });
  it("shows a run that failed or was stopped after the agent reported by how it ended", () => {
    expect(taskState({ closed: false, latest: run({ status: 'failed' }) })).toEqual({ label: 'Failed', tone: 'error' });
    expect(taskState({ closed: false, latest: run({ status: 'cancelled' }) }).label).toBe('Stopped');
  });
  it('says what a finished task needs from you, by how its agent ended', () => {
    const needs = (over: object) => taskNeeds({ closed: false, latest: run(over) });
    const result = (outcome: string) => ({ outcome, summary: 's', questions: [], tests: null, findings: [] });
    expect(needs({})).toMatchObject({ label: 'Review', tone: 'attention' });
    expect(needs({ result: null }).label).toBe('Review');
    expect(needs({ result: result('needs_info') })).toMatchObject({ label: 'Question', tone: 'attention' });
    expect(needs({ result: result('failed') })).toMatchObject({ label: 'Failed', tone: 'error' });
    expect(needs({ status: 'failed' })).toMatchObject({ label: 'Failed', tone: 'error' });
    expect(needs({ status: 'cancelled' }).label).toBe('Stopped');
  });
});

describe('tokens', () => {
  it('groups counts into thousands, millions and billions', () => {
    expect(tokens(null)).toBe(null);
    expect(tokens(950)).toBe('950 tokens');
    expect(tokens(12_400)).toBe('12k tokens');
    expect(tokens(134_700_000)).toBe('134.7M tokens');
    expect(tokens(1_045_400_000)).toBe('1.05B tokens');
    expect(tokens(1_040_000_000)).toBe('1.04B tokens');
  });
});

describe('when', () => {
  it('is a clock time within 6 days and has the date further out', () => {
    const now = Date.now();
    expect(when(now + 3600_000, now)).toBe(clock(now + 3600_000));
    const far = new Date(now + 20 * 86400_000);
    expect(when(far.getTime(), now)).toContain(String(far.getDate()));
    expect(when(far.getTime(), now)).not.toBe(clock(far.getTime()));
  });
});
