import type { PipelineShape, PipelineShapeStats, ShapeStats, UsageRange } from './api-types.ts';
import { all } from './db.ts';
import { getSettings } from './settings.ts';
import { USAGE_RANGES } from './spend.ts';

const HOUR = 3_600_000;
const SPAN: Record<UsageRange, number> = { '24h': 24 * HOUR, '7d': 7 * 24 * HOUR, '30d': 30 * 24 * HOUR, '90d': 90 * 24 * HOUR, all: Infinity };

interface TicketRow {
  id: number;
  shape: PipelineShape;
  pr_number: number | null;
  pr_status: string | null;
  cost: number;
  first_spend: number | null;
}

interface RunRow {
  ticket_id: number;
  agent: string;
  mode: string;
  status: string;
  started_at: number;
  ended_at: number | null;
}

/** Agents whose run after a code review means the review sent the ticket back. */
const NOT_WORK = new Set(['classifier', 'code-review', 'merge']);

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const empty = (shape: PipelineShape): ShapeStats => ({
  shape, tickets: 0, mergedPrs: 0, costUsd: 0, costPerMergedPr: null, tracked: 0, sendBacks: 0, reworkPerTicket: null,
  prs: 0, changesRequested: 0, changesRequestedShare: null, medianMsToPr: null,
});

/**
 * Staged and build side by side, over issue tickets that entered the pipeline (the Classifier accepted them, or a work
 * agent has run on them) and whose first agent activity is in the range.
 *
 * Merged PRs and cost come from `tickets` and `spend`, which outlive runs. Cost counts every ticket, merged or not.
 * The rest is inferred from a ticket's runs and so covers only tickets whose runs are all still kept (the earliest is a
 * normal Classifier run): a send-back is a successful code-review run followed by a work agent's; a change request is
 * a delta Classifier run on a ticket with a PR (or a PR still marked as changes requested); the PR was opened when the
 * code-review run that didn't send the ticket back ended.
 */
export function pipelineShapeStats(range: UsageRange, now = Date.now()): PipelineShapeStats {
  if (!USAGE_RANGES.includes(range)) throw new Error(`Unknown range ${range}`);
  const tickets = all<TicketRow>(
    `SELECT t.id, COALESCE(t.pipeline_shape, 'staged') AS shape, t.pr_number, t.pr_status,
            COALESCE(s.cost, 0) AS cost, s.first_spend
     FROM tickets t
     JOIN repos r ON r.id = t.repo_id
     LEFT JOIN (SELECT repo, ticket, SUM(cost_usd) AS cost, MIN(ts) AS first_spend,
                       SUM(agent IS NOT NULL AND agent <> 'classifier') AS work
                FROM spend GROUP BY repo, ticket) s ON s.repo = r.full_name AND s.ticket = t.number
     WHERE t.kind = 'issue' AND (t.pipeline_shape IS NOT NULL OR COALESCE(s.work, 0) > 0
       OR EXISTS (SELECT 1 FROM runs x WHERE x.ticket_id = t.id AND x.agent NOT IN ('classifier', 'code-review', 'merge')))`,
  );
  const runsByTicket = new Map<number, RunRow[]>();
  for (const r of all<RunRow>(
    `SELECT ticket_id, agent, mode, status, started_at, ended_at FROM runs
     WHERE ticket_id IN (SELECT id FROM tickets) ORDER BY ticket_id, started_at`,
  )) {
    const list = runsByTicket.get(r.ticket_id);
    if (list) list.push(r);
    else runsByTicket.set(r.ticket_id, [r]);
  }

  const cutoff = now - SPAN[range];
  const stats = { staged: empty('staged'), build: empty('build') };
  const toPr: Record<PipelineShape, number[]> = { staged: [], build: [] };
  for (const t of tickets) {
    const runs = runsByTicket.get(t.id) ?? [];
    const first = Math.min(t.first_spend ?? Infinity, runs[0]?.started_at ?? Infinity);
    if (first < cutoff || first === Infinity) continue;
    const s = stats[t.shape] ?? stats.staged;
    s.tickets++;
    s.costUsd += t.cost;
    const merged = t.pr_number !== null && t.pr_status === 'merged';
    if (merged) s.mergedPrs++;
    if (runs[0]?.agent !== 'classifier' || runs[0].mode !== 'normal') continue;
    s.tracked++;
    const done = runs.filter((r) => r.status === 'succeeded');
    let openedAt: number | null = null;
    for (let i = 0; i < done.length; i++) {
      if (done[i].agent !== 'code-review') continue;
      const next = done[i + 1];
      if (next && !NOT_WORK.has(next.agent)) s.sendBacks++;
      else if (openedAt === null) openedAt = done[i].ended_at;
    }
    if (t.pr_number === null || openedAt === null) continue;
    s.prs++;
    if (t.pr_status === 'changes_requested' || runs.some((r) => r.agent === 'classifier' && r.mode === 'delta')) s.changesRequested++;
    toPr[t.shape].push(openedAt - runs[0].started_at);
  }
  for (const s of [stats.staged, stats.build]) {
    if (s.mergedPrs > 0) s.costPerMergedPr = s.costUsd / s.mergedPrs;
    if (s.tracked > 0) s.reworkPerTicket = s.sendBacks / s.tracked;
    if (s.prs > 0) s.changesRequestedShare = s.changesRequested / s.prs;
    if (toPr[s.shape].length > 0) s.medianMsToPr = median(toPr[s.shape]);
  }
  return { range, retentionDays: getSettings().retentionDays, shapes: [stats.staged, stats.build] };
}
