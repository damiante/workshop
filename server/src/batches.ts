import type { BatchLoadStatus, BatchTicket, BatchTicketLoad } from './api-types.ts';
import { all, one, run } from './db.ts';
import { publish } from './events.ts';
import { warn } from './media.ts';
import { getRun } from './runs.ts';
import { storeCreated } from './scheduler/raise.ts';
import { isRateLimited, isTransient } from './scheduler/gates.ts';
import { getRepo, repoRef, sourceFor } from './tickets.ts';
import { limitWaitMs, nextWriteAt } from './workflow/batch.ts';
import { isExistingIssue } from './workflow/batch.ts';
import { label, LABEL_DEFS } from './workflow/labels.ts';

/** Runs whose batch is loading in this process. */
const active = new Set<string>();
/** When this process sent its recent GitHub writes (oldest first), shared by every load: GitHub's limit is per account. */
let sent: number[] = [];

/** Temporary errors other than a rate limit are retried this many times. */
const MAX_TRANSIENT = 5;

/** For tests: forgets the write window and the loads in progress. */
export function resetLoads() {
  active.clear();
  sent = [];
}

interface BatchRow {
  tickets: string;
  load: string;
  load_status: BatchLoadStatus;
}

const batchRow = (runId: string) => one<BatchRow>('SELECT tickets, load, load_status FROM run_batches WHERE run_id = ?', runId);

function setStatus(runId: string, status: BatchLoadStatus, error: string | null = null) {
  run('UPDATE run_batches SET load_status = ?, load_error = ?, load_wait_until = NULL WHERE run_id = ?', status, error, runId);
  publish('tasks');
}

/** Merges a patch into one ticket's stored load state (an undefined value removes the key). */
function saveLoad(runId: string, id: string, patch: Partial<BatchTicketLoad>) {
  const load = JSON.parse(batchRow(runId)!.load) as Record<string, BatchTicketLoad>;
  const next = { ...load[id], ...patch };
  for (const k of Object.keys(next) as (keyof BatchTicketLoad)[]) if (next[k] === undefined) delete next[k];
  load[id] = next;
  run('UPDATE run_batches SET load = ? WHERE run_id = ?', JSON.stringify(load), runId);
  publish('tasks');
}

async function wait(runId: string, until: number) {
  const ms = until - Date.now();
  if (ms <= 0) return;
  run('UPDATE run_batches SET load_wait_until = ? WHERE run_id = ?', until, runId);
  publish('tasks');
  await new Promise((resolve) => setTimeout(resolve, ms));
  run('UPDATE run_batches SET load_wait_until = NULL WHERE run_id = ?', runId);
  publish('tasks');
}

const isLimit = (err: unknown) => isRateLimited(err) || ((err as { status?: unknown } | null)?.status === 403 && /rate limit/i.test(String((err as Error).message)));

/** Sends one GitHub write within the hourly and per-minute limits. Waits out GitHub's own limits; rethrows other errors. */
async function write<T>(runId: string, fn: () => Promise<T>): Promise<T> {
  let limited = 0;
  let failed = 0;
  for (;;) {
    for (let at = nextWriteAt(sent, Date.now()); at > Date.now(); at = nextWriteAt(sent, Date.now())) await wait(runId, at);
    const now = Date.now();
    sent = sent.filter((t) => t > now - 3600_000);
    sent.push(now);
    try {
      return await fn();
    } catch (err) {
      const headers = (err as { response?: { headers?: Record<string, unknown> } } | null)?.response?.headers ?? {};
      if (isLimit(err)) await wait(runId, Date.now() + limitWaitMs(headers, Date.now(), limited++));
      else if (isTransient(err) && failed < MAX_TRANSIENT) await wait(runId, Date.now() + limitWaitMs({}, Date.now(), failed++));
      else throw err;
    }
  }
}

async function loadBatch(runId: string) {
  const row = batchRow(runId);
  const r = getRun(runId);
  const repo = r && getRepo(r.repo_id);
  if (!row || !r || !repo) throw new Error('The run, its batch or its repository is gone.');
  const tickets = JSON.parse(row.tickets) as BatchTicket[];
  const source = sourceFor(repo);
  const ref = repoRef(repo);
  const state = () => JSON.parse(batchRow(runId)!.load) as Record<string, BatchTicketLoad>;

  await write(runId, () => source.ensureLabels(ref, LABEL_DEFS.filter((l) => l.name === label.skip)));

  for (const t of tickets) {
    const s = state()[t.id] ?? {};
    const title = t.title.trim().replace(/\s+/g, ' ');
    const labels = [...new Set([label.skip, ...(t.labels ?? [])])];

    if (s.number === undefined && s.creating !== undefined) {
      // A restart interrupted the create: adopt the issue if it was opened, rather than open another.
      const taken = new Set(Object.values(state()).map((l) => l.number));
      const found = (await source.listChanged(ref, new Date(s.creating - 60_000).toISOString()))
        .filter((i) => i.title === title && i.labels.includes(label.skip) && i.author === source.selfLogin() && !taken.has(i.number))
        .sort((a, b) => a.number - b.number)[0];
      if (found) saveLoad(runId, t.id, { number: found.number, url: found.url, creating: undefined });
    }
    if (state()[t.id]?.number === undefined) {
      saveLoad(runId, t.id, { creating: Date.now() });
      const made = await write(runId, () => source.createTicket(ref, { title, body: t.body, labels }));
      saveLoad(runId, t.id, { number: made.number, url: made.url, creating: undefined });
      storeCreated(repo, made, { title, body: t.body, labels });
    }

    const number = state()[t.id].number!;
    for (const d of t.deps) {
      if (state()[t.id].linked?.includes(d)) continue;
      const blocker = isExistingIssue(d) ? Number(d.slice(1)) : state()[d].number!;
      await write(runId, () => source.addBlocker(ref, number, blocker));
      saveLoad(runId, t.id, { linked: [...(state()[t.id].linked ?? []), d] });
    }

    if (!state()[t.id].released) {
      if (!(t.labels ?? []).includes(label.skip)) await write(runId, () => source.setLabels(ref, number, [], [label.skip]));
      saveLoad(runId, t.id, { released: true });
    }
  }
  setStatus(runId, 'loaded');
}

/** Starts loading a run's batch (the route has checked it). The load runs in the background. */
export function startLoad(runId: string): Promise<void> {
  if (active.has(runId)) return Promise.resolve();
  active.add(runId);
  setStatus(runId, 'loading');
  return loadBatch(runId)
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      setStatus(runId, 'failed', message);
      warn(runId, `Loading the ticket batch stopped: ${message}`);
    })
    .finally(() => active.delete(runId));
}

/** On boot: continues every batch left loading. */
export function resumeLoads() {
  for (const { run_id } of all<{ run_id: string }>("SELECT run_id FROM run_batches WHERE load_status = 'loading'")) void startLoad(run_id);
}
