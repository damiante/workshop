import { describe, expect, it } from 'vitest';
import type { BatchTicket, RunBatch } from '../../server/src/api-types.ts';
import { batchShape, batchView, loadMinutes, loadProgress, loadTime } from '../src/batch.ts';

const t = (id: string, deps: string[] = []): BatchTicket => ({ id, title: id, body: 'b', deps });
const batch = (o: Partial<RunBatch> = {}): RunBatch => ({ tickets: [t('a'), t('b', ['a']), t('c', ['a'])], errors: [], load: {}, status: 'idle', error: null, waitingUntil: null, ...o });

describe('batchShape', () => {
  it('counts waves and writes', () => {
    expect(batchShape([t('a'), t('b', ['a']), t('c', ['b'])])).toEqual({ waves: 3, writes: 1 + 2 + 3 + 3 });
    expect(batchShape([t('a'), t('b', ['a']), t('c', ['a']), t('d', ['b', 'c'])]).waves).toBe(3);
  });
  it('ignores existing issues and unknown deps', () => {
    expect(batchShape([t('a', ['#5', 'zzz'])])).toEqual({ waves: 1, writes: 1 + 2 + 2 });
  });
  it("doesn't hang on a cycle", () => {
    expect(batchShape([t('a', ['b']), t('b', ['a'])]).waves).toBeGreaterThan(0);
  });
  it('handles an empty list', () => {
    expect(batchShape([])).toEqual({ waves: 0, writes: 1 });
  });
});

describe('load time', () => {
  it('estimates minutes', () => {
    expect([1, 70, 71, 450, 451].map(loadMinutes)).toEqual([1, 1, 2, 7, 61]);
  });
  it('words it', () => {
    expect(loadTime(1)).toBe('About 1 minute');
    expect(loadTime(3)).toBe('About 3 minutes');
    expect(loadTime(120)).toBe('About 2 hours');
  });
});

describe('loadProgress and batchView', () => {
  it('counts a mid-load batch', () => {
    const b = batch({ status: 'loading', load: { a: { number: 1, released: true }, b: { number: 2, linked: [] }, c: { number: 3, linked: ['a'] } } });
    expect(loadProgress(b)).toEqual({ total: 3, created: 3, linked: 2, released: 1 });
  });
  it('picks the view', () => {
    expect(batchView(batch())).toBe('ready');
    expect(batchView(batch({ errors: ['x'] }))).toBe('invalid');
    expect(batchView(batch({ status: 'loading' }))).toBe('loading');
    expect(batchView(batch({ status: 'failed' }))).toBe('failed');
    expect(batchView(batch({ status: 'loaded' }))).toBe('loaded');
  });
});
