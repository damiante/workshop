import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectionView, HostView, ProviderInfo } from '../../server/src/api-types.ts';
// api.ts opens the live stream on import, which needs a browser.
vi.mock('../src/api.ts', () => ({ api: vi.fn(), useApi: vi.fn() }));

import { ConnectionItem } from '../src/pages/Connections.tsx';

const connection = (kind: ConnectionView['kind']): ConnectionView => ({
  id: 42, kind, provider: 'p', name: 'Box', config: {}, secrets: {}, status: 'ok', checkedAt: null, error: null, paused: false,
});
const provider = (kind: ConnectionView['kind']): ProviderInfo => ({ id: 'p', kind, name: 'P', description: '', fields: [] });

describe('ConnectionItem', () => {
  it('shows a host its ID, for use with the API', () => {
    const html = renderToStaticMarkup(<ConnectionItem c={connection('environment')} provider={provider('environment')} onEdit={() => {}} />);
    expect(html).toContain('Host ID <code>42</code>');
  });

  it('shows no host ID for other connections', () => {
    const html = renderToStaticMarkup(<ConnectionItem c={connection('model')} provider={provider('model')} onEdit={() => {}} />);
    expect(html).not.toContain('Host ID');
  });

  const host = (schedule: HostView['schedule'], inSchedule: boolean) => ({ id: 42, schedule, inSchedule }) as HostView;
  const render = (kind: ConnectionView['kind'], h?: HostView) =>
    renderToStaticMarkup(<ConnectionItem c={connection(kind)} provider={provider(kind)} onEdit={() => {}} {...(h ? { host: h } : {})} />);
  const weekdays = { days: [1, 2, 3, 4, 5], start: '22:00', end: '06:00', timezone: 'Australia/Melbourne' };

  it('shows a host inside its schedule', () => {
    const html = render('environment', host(weekdays, true));
    expect(html).toContain('Inside its schedule');
    expect(html).toContain('Mon, Tue, Wed, Thu, Fri, 22:00 to 06:00 (Australia/Melbourne)');
    expect(html).toContain('Edit schedule');
  });

  it('shows a host outside its schedule', () => {
    const html = render('environment', host(weekdays, false));
    expect(html).toContain('Outside its schedule');
    expect(html).toContain('until it opens');
  });

  it('offers to set a schedule when there is none', () => {
    const html = render('environment', host(null, true));
    expect(html).toContain('No schedule');
    expect(html).toContain('Set schedule');
  });

  it('shows no schedule UI without host data or for model connections', () => {
    expect(render('environment')).not.toContain('schedule');
    expect(render('model', host(weekdays, true))).not.toContain('schedule');
  });
});
