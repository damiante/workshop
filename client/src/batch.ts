import type { BatchTicket, RunBatch } from '../../server/src/api-types.ts';

// Mirrors server/src/workflow/batch.ts (writesFor, planBatch's depth, PER_HOUR, PER_MINUTE).
// The client may only import types from the server, so the few lines are copied. Loading always uses the server's own plan.
const PER_HOUR = 450;
const PER_MINUTE = 70;

export const isExistingIssue = (dep: string) => /^#\d+$/.test(dep);

/** Waves (longest chain of batch deps) and GitHub writes: 1 + per ticket a create, a link per dep and a release. */
export function batchShape(tickets: BatchTicket[]): { waves: number; writes: number } {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0; // a cycle: the server reports it, here it just can't loop
    visiting.add(id);
    let d = 0;
    for (const x of byId.get(id)?.deps ?? []) if (!isExistingIssue(x) && byId.has(x)) d = Math.max(d, depthOf(x) + 1);
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  let max = -1;
  for (const t of tickets) max = Math.max(max, depthOf(t.id));
  return { waves: tickets.length ? max + 1 : 0, writes: 1 + tickets.reduce((n, t) => n + 2 + (t.deps?.length ?? 0), 0) };
}

/** Rough minutes to load `writes` writes at 70 a minute and 450 an hour; at least 1. */
export function loadMinutes(writes: number): number {
  if (writes <= PER_HOUR) return Math.max(1, Math.ceil(writes / PER_MINUTE));
  return 60 * Math.floor(writes / PER_HOUR) + Math.ceil((writes % PER_HOUR) / PER_MINUTE);
}

/** "About 3 minutes", "About 1 minute", "About 2 hours" (minutes of 90 or more are rounded to hours). */
export function loadTime(minutes: number): string {
  if (minutes >= 90) {
    const h = Math.round(minutes / 60);
    return `About ${h} hours`;
  }
  return `About ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

/** Counts for the progress bars: tickets with an issue number, with every dep linked (none counts once created), released. */
export function loadProgress(b: RunBatch): { total: number; created: number; linked: number; released: number } {
  let created = 0;
  let linked = 0;
  let released = 0;
  for (const t of b.tickets) {
    const l = b.load[t.id];
    if (!l?.number) continue;
    created++;
    if (t.deps.every((d) => l.linked?.includes(d))) linked++;
    if (l.released) released++;
  }
  return { total: b.tickets.length, created, linked, released };
}

/** What the panel shows. */
export type BatchView = 'invalid' | 'ready' | 'loading' | 'failed' | 'loaded';
export const batchView = (b: RunBatch): BatchView => (b.errors.length ? 'invalid' : b.status === 'idle' ? 'ready' : b.status);
