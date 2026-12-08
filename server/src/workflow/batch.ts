import type { BatchPlan, BatchTicket } from '../api-types.ts';

/** GitHub's cap on "blocked by" (and "blocking") relations per issue. */
export const MAX_LINKS = 100;

export const isExistingIssue = (dep: string): boolean => /^#\d+$/.test(dep);

/** GitHub writes to load a batch: one to start, then per ticket a create, a link per dep and a release. */
export const writesFor = (order: BatchTicket[]): number => 1 + order.reduce((n, t) => n + 2 + t.deps.length, 0);

/** Validates a batch and orders it by depth (then input order), so every ticket loads after what blocks it. */
export function planBatch(tickets: BatchTicket[]): BatchPlan {
  const errors: string[] = [];
  const name = (t: BatchTicket, i: number) => t.id || `ticket ${i + 1}`;
  const byId = new Map<string, BatchTicket>();
  tickets.forEach((t, i) => {
    if (!t.id) errors.push(`${name(t, i)}: needs an id`);
    if (!t.title?.trim()) errors.push(`${name(t, i)}: needs a title`);
    if (typeof t.body !== 'string' || !t.body.trim()) errors.push(`${name(t, i)}: needs a body`);
    if (t.id && byId.has(t.id)) errors.push(`${t.id}: duplicate id`);
    else if (t.id) byId.set(t.id, t);
  });
  const dependents = new Map<string, number>(tickets.map((t) => [t.id, 0]));
  tickets.forEach((t, i) => {
    const deps = t.deps ?? [];
    if (new Set(deps).size !== deps.length) errors.push(`${name(t, i)}: repeats a dependency`);
    for (const d of deps) {
      if (isExistingIssue(d)) continue;
      if (d === t.id) errors.push(`${t.id}: depends on itself`);
      else if (!byId.has(d)) errors.push(`${name(t, i)}: unknown dependency ${d}`);
      else dependents.set(d, (dependents.get(d) ?? 0) + 1);
    }
    if (deps.length > MAX_LINKS) errors.push(`${name(t, i)}: ${deps.length} blockers, GitHub allows ${MAX_LINKS}; depend on a gate ticket instead`);
  });
  for (const [id, n] of dependents) if (n > MAX_LINKS) errors.push(`${id}: blocks ${n} tickets, GitHub allows ${MAX_LINKS}; put gate tickets between`);
  if (errors.length) return { ok: false, errors };

  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const cycle: string[] = [];
  const depthOf = (id: string, path: string[]): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) {
      cycle.push(...path.slice(path.indexOf(id)), id);
      return -1;
    }
    visiting.add(id);
    let d = 0;
    for (const x of byId.get(id)!.deps) {
      if (isExistingIssue(x)) continue;
      const dd = depthOf(x, [...path, id]);
      if (cycle.length) return -1;
      d = Math.max(d, dd + 1);
    }
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  for (const t of tickets) {
    depthOf(t.id, []);
    if (cycle.length) return { ok: false, errors: [`Dependency cycle: ${cycle.join(' -> ')}`] };
  }
  const index = new Map(tickets.map((t, i) => [t.id, i]));
  const order = [...tickets].sort((a, b) => depth.get(a.id)! - depth.get(b.id)! || index.get(a.id)! - index.get(b.id)!);
  const waves = tickets.length ? Math.max(...depth.values()) + 1 : 0;
  return { ok: true, order, waves, writes: writesFor(order) };
}
