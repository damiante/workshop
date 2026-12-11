import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { RunBatch, RunView } from '../../server/src/api-types.ts';
// api.ts opens the live stream on import, which needs a browser.
vi.mock('../src/api.ts', () => ({ api: vi.fn() }));

import { TicketBatch } from '../src/components/TicketBatch.tsx';

const base: RunBatch = {
  tickets: [
    { id: 'a', title: 'First one', body: 'Do **a**', deps: [] },
    { id: 'b', title: 'Second one', body: 'Do b', deps: ['a'] },
    { id: 'c', title: 'Third one', body: 'Do c', deps: ['a', 'b'], labels: ['x'] },
  ],
  errors: [],
  load: {},
  status: 'idle',
  error: null,
  waitingUntil: null,
};
const render = (batch: Partial<RunBatch> | null, pullRequestUrl?: string) => renderToStaticMarkup(<TicketBatch taskId={1} pullRequestUrl={pullRequestUrl} run={{ id: 7, batch: batch && { ...base, ...batch } } as unknown as RunView} />);
const url = (n: number) => `https://github.com/o/r/issues/${n}`;

describe('TicketBatch', () => {
  it('shows a valid batch with a create button', () => {
    const html = render({});
    expect(html.indexOf('First one')).toBeLessThan(html.indexOf('Second one'));
    expect(html.indexOf('Second one')).toBeLessThan(html.indexOf('Third one'));
    expect(html).toContain('Waits for a, b');
    expect(html).toContain('<details>');
    expect(html).toContain('Create 3 tickets');
    expect(html).toContain('least dependent first');
    expect(html).toContain('3 tickets in 3 waves');
  });
  it('shows errors instead of the button for an invalid batch', () => {
    const html = render({ errors: ['b: unknown dependency z'] });
    expect(html).toContain('b: unknown dependency z');
    expect(html).not.toContain('Create');
  });
  it('shows progress mid-load', () => {
    const html = render({ status: 'loading', load: { a: { number: 101, url: url(101), released: true } } });
    expect(html).toContain('role="meter"');
    expect(html).toContain('1 of 3');
    expect(html).toContain('#101');
    expect(html).not.toMatch(/Create \d|Carry on/);
  });
  it('offers to carry on after a failure', () => {
    const html = render({ status: 'failed', error: 'GitHub said no' });
    expect(html).toContain('GitHub said no');
    expect(html).toContain('Carry on creating');
  });
  it('shows the issue numbers once loaded', () => {
    const html = render({ status: 'loaded', load: { a: { number: 11, url: url(11), released: true }, b: { number: 12, url: url(12), released: true }, c: { number: 13, url: url(13), released: true } } });
    for (const n of [11, 12, 13]) expect(html).toContain(`#${n}`);
    expect(html).toContain('Created on GitHub');
  });
  it('tells the owner to merge the pull request first', () => {
    const pr = 'https://github.com/o/r/pull/9';
    const html = render({}, pr);
    expect(html).toContain('merge it first');
    expect(html).toContain(`href="${pr}"`);
    expect(render({})).not.toContain('merge it first');
    expect(render({ status: 'loaded' }, pr)).not.toContain('merge it first');
  });
  it('renders nothing without a batch', () => {
    expect(render(null)).toBe('');
  });
});
