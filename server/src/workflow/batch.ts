import type { BatchPlan, BatchTicket } from '../api-types.ts';
import type { TarEntry } from '../providers/docker/tar.ts';

export const BATCH_DIR = '.workshop-tickets';
export const MAX_BATCH_FILES = 200;
export const MAX_BATCH_FILE_BYTES = 64 * 1024; // GitHub caps an issue body at 65,536 characters
export const MAX_BATCH_BYTES = 4 * 1048576; // readArchive's maxBytes (tar overhead included)

/** GitHub's cap on "blocked by" (and "blocking") relations per issue. */
export const MAX_LINKS = 100;

export const isExistingIssue = (dep: string): boolean => /^#\d+$/.test(dep);

/** GitHub writes to load a batch: one to start, then per ticket a create, a link per dep and a release. */
export const writesFor = (order: BatchTicket[]): number => 1 + order.reduce((n, t) => n + 2 + t.deps.length, 0);

export const PER_HOUR = 450; // GitHub's secondary limit on content creation is about 500 an hour
export const PER_MINUTE = 70; // ...and about 80 a minute

/** When the next write may go, given the times of writes in the last hour (oldest first). `now` when there's room. */
export function nextWriteAt(sent: number[], now: number): number {
  const hour = sent.filter((t) => t > now - 3600_000);
  if (hour.length >= PER_HOUR) return hour[hour.length - PER_HOUR] + 3600_000;
  const minute = hour.filter((t) => t > now - 60_000);
  if (minute.length >= PER_MINUTE) return minute[minute.length - PER_MINUTE] + 60_000;
  return now;
}

/** How long to wait before retrying a GitHub rate-limit refusal: retry-after, else x-ratelimit-reset, else backoff by attempt. */
export function limitWaitMs(headers: Record<string, unknown>, now: number, attempt: number): number {
  const retryAfter = Number(headers['retry-after']);
  const reset = Number(headers['x-ratelimit-reset']);
  let ms = Math.min(60_000 * 2 ** attempt, 15 * 60_000);
  if (headers['retry-after'] !== undefined && Number.isFinite(retryAfter)) ms = retryAfter * 1000;
  else if (headers['x-ratelimit-reset'] !== undefined && Number.isFinite(reset)) ms = Math.max(0, reset * 1000 - now);
  return ms + 1000;
}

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

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** A batch read from a run's checkout: tickets in load order when valid, else in file-name order, and readable errors. Null when the folder holds nothing. */
export function readBatch(entries: TarEntry[]): { tickets: BatchTicket[]; errors: string[] } | null {
  const errors: string[] = [];
  const files: { file: string; content: Buffer }[] = [];
  let any = false;
  for (const e of entries) {
    const name = e.name.replace(/^\.\//, '').replace(/\/+$/, '');
    if (e.type === 'dir' && name === BATCH_DIR) continue;
    any = true;
    const file = name.startsWith(`${BATCH_DIR}/`) ? name.slice(BATCH_DIR.length + 1) : name;
    if (e.type === 'file' && file.endsWith('.json') && !file.includes('/')) files.push({ file, content: e.content });
    else errors.push(`${file}: only .json files directly in ${BATCH_DIR}/ are read`);
  }
  if (!any) return null;
  files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  if (files.length > MAX_BATCH_FILES) {
    errors.push(`The batch has ${files.length} files; Workshop reads at most ${MAX_BATCH_FILES}`);
    files.length = MAX_BATCH_FILES;
  }
  const tickets: BatchTicket[] = [];
  for (const { file, content } of files) {
    if (content.length > MAX_BATCH_FILE_BYTES) {
      errors.push(`${file}: larger than ${MAX_BATCH_FILE_BYTES / 1024} KB`);
      continue;
    }
    let v: unknown;
    try {
      v = JSON.parse(content.toString('utf8'));
    } catch {
      errors.push(`${file}: isn't valid JSON`);
      continue;
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      errors.push(`${file}: must be a JSON object`);
      continue;
    }
    const o = v as Record<string, unknown>;
    const t: BatchTicket = {
      id: typeof o.id === 'string' ? o.id : file.replace(/\.json$/, ''),
      title: typeof o.title === 'string' ? o.title : '',
      body: typeof o.body === 'string' ? o.body : '',
      deps: [],
    };
    if (o.deps !== undefined) {
      if (isStrings(o.deps)) t.deps = o.deps;
      else errors.push(`${file}: deps must be a list of ticket ids or #numbers`);
    }
    if (o.labels !== undefined) {
      if (isStrings(o.labels)) t.labels = o.labels;
      else errors.push(`${file}: labels must be a list of strings`);
    }
    tickets.push(t);
  }
  const plan = planBatch(tickets);
  return { tickets: plan.ok ? plan.order : tickets, errors: [...errors, ...(plan.ok ? [] : plan.errors)] };
}
