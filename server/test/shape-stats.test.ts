import { beforeAll, describe, expect, it } from 'vitest';
import { initDb, one, run } from '../src/db.ts';
import { pipelineShapeStats } from '../src/shape-stats.ts';

const NOW = Date.UTC(2026, 11, 15);
const H = 3_600_000;
const D = 24 * H;

let repo: number;
let n = 0;
const ticket = (shape: string | null, pr: [number, string] | null) => {
  const number = ++n;
  const id = Number(
    run(
      "INSERT INTO tickets (repo_id, number, title, body, url, author, state, labels, pipeline_shape, pr_number, pr_status, updated_at) VALUES (?, ?, 't', '', 'u', 'me', 'open', '[]', ?, ?, ?, '2026-12-01T00:00:00Z')",
      repo, number, shape, pr?.[0] ?? null, pr?.[1] ?? null,
    ).lastInsertRowid,
  );
  return { id, number };
};
let runN = 0;
/** Runs are [agent, start offset (hours from `base`), end offset, status?, mode?]. */
const runs = (t: { id: number }, base: number, list: [string, number, number, string?, string?][]) => {
  for (const [agent, start, end, status = 'succeeded', mode = 'normal'] of list)
    run(
      "INSERT INTO runs (id, ticket_id, repo_id, agent, mode, attempt, model, billing, status, started_at, ended_at) VALUES (?, ?, ?, ?, ?, 1, 'm', 'api', ?, ?, ?)",
      `r${++runN}`, t.id, repo, agent, mode, status, base + start * H, base + end * H,
    );
};
const spend = (t: { number: number }, ts: number, agent: string, cost: number) =>
  run("INSERT INTO spend (run_id, ts, model, billing, input_tokens, output_tokens, cost_usd, repo, agent, ticket) VALUES (?, ?, 'm', 'api', 1, 1, ?, 'me/app', ?, ?)", `s${++runN}`, ts, cost, agent, t.number);

beforeAll(() => {
  initDb(':memory:');
  run("INSERT INTO connections (kind, provider, name, config, created_at, updated_at) VALUES ('vcs', 'github', 'g', '{}', 0, 0)");
  const conn = one<{ id: number }>('SELECT id FROM connections')!.id;
  repo = Number(run("INSERT INTO repos (vcs_connection_id, ticket_connection_id, full_name, default_branch, url, enabled) VALUES (?, ?, 'me/app', 'main', 'u', 1)", conn, conn).lastInsertRowid);

  const base = NOW - 3 * D;
  // Staged A: merged; one send-back, a failed run in the way, then a change request.
  const a = ticket('staged', [1, 'merged']);
  runs(a, base, [
    ['classifier', 0, 1], ['design', 1, 2], ['design-review', 2, 3], ['implement', 3, 4], ['code-review', 4, 5],
    ['implement', 5, 6, 'failed'], ['implement', 6, 7], ['code-review', 7, 10],
    ['classifier', 20, 21, 'succeeded', 'delta'], ['implement', 21, 22], ['code-review', 22, 23],
  ]);
  spend(a, base, 'classifier', 1);
  spend(a, base + 3 * H, 'implement', 3);
  spend(a, base + 4 * H, 'code-review', 2);
  // Staged B: open, no PR.
  const b = ticket('staged', null);
  runs(b, base, [['classifier', 0, 1], ['implement', 1, 2]]);
  spend(b, base, 'implement', 4);
  // Build C: merged, clean, opened 6 h in. Build E below makes the median an even count.
  const c = ticket('build', [2, 'merged']);
  runs(c, base, [['classifier', 0, 1], ['implement', 1, 4], ['code-review', 4, 6]]);
  spend(c, base, 'implement', 5);
  const e = ticket('build', [3, 'open']);
  runs(e, base, [['classifier', 0, 1], ['implement', 1, 3], ['code-review', 3, 4]]);
  spend(e, base, 'implement', 1);
  // Build D: merged, early runs deleted: only spend and a late code review remain.
  const d = ticket('build', [4, 'merged']);
  runs(d, base, [['code-review', 30, 31]]);
  spend(d, base + 2 * H, 'implement', 6);
  // Rejected: no shape, only classifier spend.
  const rej = ticket(null, null);
  runs(rej, base, [['classifier', 0, 1]]);
  spend(rej, base, 'classifier', 9);
  // Old ticket F: before the 7 day cutoff.
  const f = ticket('staged', [5, 'merged']);
  runs(f, NOW - 20 * D, [['classifier', 0, 1], ['implement', 1, 2], ['code-review', 2, 3]]);
  spend(f, NOW - 20 * D, 'implement', 10);
});

describe('pipelineShapeStats', () => {
  it('sums merged PRs and cost per shape, leaving out rejected tickets and ones outside the range', () => {
    const { shapes } = pipelineShapeStats('7d', NOW);
    expect(shapes.map((s) => s.shape)).toEqual(['staged', 'build']);
    const [staged, build] = shapes;
    expect(staged).toMatchObject({ tickets: 2, mergedPrs: 1, costUsd: 10, costPerMergedPr: 10 });
    expect(build).toMatchObject({ tickets: 3, mergedPrs: 2, costUsd: 12, costPerMergedPr: 6 });
  });

  it('counts send-backs and change requests from the runs, ignoring failed runs', () => {
    const [staged, build] = pipelineShapeStats('7d', NOW).shapes;
    expect(staged).toMatchObject({ tracked: 2, sendBacks: 1, reworkPerTicket: 0.5, prs: 1, changesRequested: 1, changesRequestedShare: 1 });
    // D's runs were deleted, so it isn't tracked; it has no run history to show a PR either.
    expect(build).toMatchObject({ tracked: 2, sendBacks: 0, reworkPerTicket: 0, prs: 2, changesRequested: 0, changesRequestedShare: 0 });
  });

  it('takes the median time from first run to the PR opening', () => {
    const [staged, build] = pipelineShapeStats('7d', NOW).shapes;
    expect(staged.medianMsToPr).toBe(10 * H);
    expect(build.medianMsToPr).toBe(5 * H); // (6 h + 4 h) / 2
  });

  it('includes older tickets in all', () => {
    const [staged] = pipelineShapeStats('all', NOW).shapes;
    expect(staged).toMatchObject({ tickets: 3, mergedPrs: 2, costUsd: 20, costPerMergedPr: 10 });
  });

  it('answers nulls when nothing is in the range', () => {
    const { shapes } = pipelineShapeStats('24h', NOW);
    for (const s of shapes) expect(s).toMatchObject({ tickets: 0, mergedPrs: 0, costUsd: 0, costPerMergedPr: null, reworkPerTicket: null, changesRequestedShare: null, medianMsToPr: null });
  });
});
