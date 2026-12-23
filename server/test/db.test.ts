import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { seedAgents, suggestModels } from '../src/agents.ts';
import { all, initDb, MIGRATIONS } from '../src/db.ts';

// The tasks migration (#102), which lets a run belong to a task instead of a ticket, rebuilds the table, so it must keep every column.
const TASKS = MIGRATIONS.findIndex((m) => m.includes('CREATE TABLE runs_new'));

function before() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const m of MIGRATIONS.slice(0, TASKS)) db.exec(m);
  db.exec(`
    INSERT INTO connections (id, kind, provider, name, created_at, updated_at) VALUES (1, 'vcs', 'github', 'g', 0, 0), (2, 'model', 'anthropic', 'c', 0, 0);
    INSERT INTO repos (id, vcs_connection_id, full_name, default_branch, url) VALUES (5, 1, 'me/app', 'main', 'https://github.com/me/app');
    INSERT INTO tickets (id, repo_id, number, title, url, author, state, updated_at) VALUES (9, 5, 3, 't', 'u', 'me', 'open', 'x');
    INSERT INTO agent_classes (name, model, model_connection_id, effort, billing, max_turns, timeout_min) VALUES ('implement', 'claude-sonnet-5-5', 2, 'high', 'api', 300, 180);
  `);
  return db;
}

const apply = (db: DatabaseSync) => {
  db.exec('BEGIN');
  for (const m of MIGRATIONS.slice(TASKS)) db.exec(m);
  db.exec('COMMIT');
};

describe('the tasks migration', () => {
  it('keeps every run column, backfills the repository and seeds the Task agent', () => {
    const db = before();
    db.prepare(
      `INSERT INTO runs (id, ticket_id, agent, mode, attempt, environment_id, model_connection_id, model, billing, status, step, container_id, volume, log_since, resumes, exit_code, result, summary, error,
         input_tokens, output_tokens, cost_usd, resets_at, started_at, ended_at, image, pause_reason, pause_requested_at, switched_from, max_turns, timeout_min, step_started_at,
         publish_state, publish_retries, publish_retry_at, publish_failing_since, size, slot)
       VALUES ('old', 9, 'implement', 'delta', 2, NULL, 2, 'm', 'api', 'succeeded', 'publish', 'c1', 'v1', 'ls', 1, 0, '{}', 'sum', 'err',
         10, 20, 0.5, 7, 100, 200, 'img', 'limit', 8, 2, 300, 60, 150, '{"done":[]}', 3, 400, 350, 'large', 'large')`,
    ).run();
    db.exec("INSERT INTO runs (id, ticket_id, agent, attempt, model, billing, status, started_at) VALUES ('active', 9, 'design', 1, 'm', 'subscription', 'running', 1)");
    db.exec("INSERT INTO run_stats (run_id, turns, files, additions, deletions) VALUES ('old', 12, 3, 40, 5), ('active', 1, NULL, NULL, NULL)");
    const old = db.prepare("SELECT * FROM runs WHERE id = 'old'").get();
    apply(db);
    expect(db.prepare("SELECT * FROM runs WHERE id = 'old'").get()).toEqual({ ...old, task_id: null, repo_id: 5, prompt: null, browser: 0, queue_reason: null, cc_version: null, model_choice: null, continuations: 0, paused_at: null, paused_ms: 0, held_start_limit: null });
    expect(db.prepare("SELECT repo_id FROM runs WHERE id = 'active'").get()).toEqual({ repo_id: 5 });
    // Dropping the old runs table cascades into run_stats; the migration puts the rows back.
    expect(db.prepare('SELECT run_id, turns, files FROM run_stats ORDER BY run_id').all()).toEqual([
      { run_id: 'active', turns: 1, files: null },
      { run_id: 'old', turns: 12, files: 3 },
    ]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'run_stats_keep'").get()).toBeUndefined();
    expect(db.prepare("SELECT model, model_connection_id, effort, billing, max_turns, timeout_min FROM agent_classes WHERE name = 'task'").get()).toEqual({
      model: 'claude-sonnet-5-5',
      model_connection_id: null,
      effort: 'high',
      billing: 'api',
      max_turns: 200,
      timeout_min: 120,
    });
  });

  it('keeps the ticket index and adds one for the task page', () => {
    const db = before();
    apply(db);
    const indexes = (db.prepare('PRAGMA index_list(runs)').all() as { name: string }[]).map((i) => i.name);
    expect(indexes).toEqual(expect.arrayContaining(['runs_ticket', 'runs_task', 'runs_one_active_per_ticket', 'runs_one_active_per_task']));
  });

  it('allows one active run per ticket and per task, and needs exactly one of them', () => {
    const db = before();
    db.exec("INSERT INTO runs (id, ticket_id, agent, attempt, model, billing, status, started_at) VALUES ('active', 9, 'design', 1, 'm', 'subscription', 'running', 1)");
    apply(db);
    db.exec(`INSERT INTO tasks (id, repo_id, title, body, branch, created_at, updated_at) VALUES (1, 5, 'a', 'Do a thing', 'workshop/task-1-a', 0, 0), (2, 5, 'b', 'Do another', 'workshop/task-2-b', 0, 0)`);
    const insert = (id: string, ticket: number | null, task: number | null, status = 'running') =>
      db.prepare("INSERT INTO runs (id, ticket_id, task_id, repo_id, agent, attempt, model, billing, status, started_at) VALUES (?, ?, ?, 5, 'task', 1, 'm', 'subscription', ?, 1)").run(id, ticket, task, status);
    expect(() => insert('second', 9, null)).toThrow(/UNIQUE/);
    insert('t1', null, 1);
    insert('t2', null, 2);
    expect(() => insert('t1-again', null, 1, 'paused')).toThrow(/UNIQUE/);
    insert('t1-old', null, 1, 'succeeded');
    expect(() => insert('neither', null, null)).toThrow(/CHECK/);
    expect(() => insert('both', 9, 1, 'failed')).toThrow(/CHECK/);
  });

  it('deletes the runs of a deleted task', () => {
    const db = before();
    apply(db);
    db.exec("INSERT INTO tasks (id, repo_id, title, body, branch, created_at, updated_at) VALUES (1, 5, 'a', 'b', 'workshop/task-1-a', 0, 0)");
    db.exec("INSERT INTO runs (id, task_id, repo_id, agent, attempt, model, billing, status, started_at) VALUES ('t', 1, 5, 'task', 1, 'm', 'subscription', 'succeeded', 1)");
    db.exec('DELETE FROM tasks WHERE id = 1');
    expect(db.prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 0 });
  });

  it('drops a run whose ticket row is gone, with its stats, instead of failing', () => {
    const db = before();
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec("INSERT INTO runs (id, ticket_id, agent, attempt, model, billing, status, started_at) VALUES ('orphan', 999, 'design', 1, 'm', 'subscription', 'failed', 1)");
    db.exec("INSERT INTO run_stats (run_id, turns) VALUES ('orphan', 4)");
    db.exec('PRAGMA foreign_keys = ON');
    apply(db);
    expect(db.prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_stats').get()).toEqual({ n: 0 });
  });
});

describe('the task skills migration', () => {
  it('gives an existing task no skills', () => {
    const db = before();
    db.exec('BEGIN');
    const skills = MIGRATIONS.findIndex((m) => m.includes('ALTER TABLE tasks ADD COLUMN skills'));
    for (const m of MIGRATIONS.slice(TASKS, skills)) db.exec(m);
    db.exec('COMMIT');
    db.exec("INSERT INTO tasks (id, repo_id, title, body, branch, created_at, updated_at) VALUES (1, 5, 't', 'b', 'workshop/task-1-t', 1, 1)");
    db.exec(MIGRATIONS[skills]);
    expect(db.prepare('SELECT skills FROM tasks WHERE id = 1').get()).toEqual({ skills: '[]' });
  });
});

describe('the pipeline shape migration', () => {
  it('is additive: existing repositories read as staged and existing tickets have no shape', () => {
    const db = before();
    db.exec('BEGIN');
    const last = MIGRATIONS.findIndex((m) => m.includes('pipeline_shape'));
    expect(MIGRATIONS[last]).toContain('pipeline_shape');
    for (const m of MIGRATIONS.slice(TASKS, last)) db.exec(m);
    db.exec('COMMIT');
    const repoBefore = db.prepare('SELECT * FROM repos WHERE id = 5').get();
    const ticketBefore = db.prepare('SELECT * FROM tickets WHERE id = 9').get();
    db.exec(MIGRATIONS[last]);
    const { pipeline_shape: repoShape, ...repoRest } = db.prepare('SELECT * FROM repos WHERE id = 5').get() as Record<string, unknown>;
    const { pipeline_shape: ticketShape, ...ticketRest } = db.prepare('SELECT * FROM tickets WHERE id = 9').get() as Record<string, unknown>;
    expect(repoShape).toBe('staged');
    expect(ticketShape).toBeNull();
    expect(repoRest).toEqual(repoBefore);
    expect(ticketRest).toEqual(ticketBefore);
  });
});

describe('the design adversary migration', () => {
  it('is additive: existing repositories read as large', () => {
    const db = before();
    db.exec('BEGIN');
    const last = MIGRATIONS.findIndex((m) => m.includes('design_adversary'));
    expect(MIGRATIONS[last]).toContain('design_adversary');
    for (const m of MIGRATIONS.slice(TASKS, last)) db.exec(m);
    db.exec('COMMIT');
    const repoBefore = db.prepare('SELECT * FROM repos WHERE id = 5').get();
    db.exec(MIGRATIONS[last]);
    const { design_adversary: setting, ...rest } = db.prepare('SELECT * FROM repos WHERE id = 5').get() as Record<string, unknown>;
    expect(setting).toBe('large');
    expect(rest).toEqual(repoBefore);
  });
});

describe('upgrading an install from before ticket batch loading (#218)', () => {
  it('adds the load columns to a database that already has the carry column', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workshop-db-'));
    try {
      // The image built from #217 ran these 53 migrations, ending with carry.
      const file = path.join(dir, 'workshop.db');
      const old = new DatabaseSync(file);
      for (const m of MIGRATIONS.slice(0, 54).filter((m) => !m.includes('ADD COLUMN load_status'))) old.exec(m);
      old.exec('PRAGMA user_version = 53');
      old.close();
      const db = initDb(file);
      const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
      expect(columns('tickets')).toContain('carry');
      expect(columns('run_batches')).toEqual(expect.arrayContaining(['load_status', 'load_error', 'load_wait_until']));
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });
});

describe('the agent drift migration (#227)', () => {
  it('leaves existing agents and runs with nothing recorded', () => {
    const db = new DatabaseSync(':memory:');
    const last = MIGRATIONS.findIndex((m) => m.includes('ADD COLUMN reviewed_model'));
    for (const m of MIGRATIONS.slice(0, last)) db.exec(m);
    db.exec("INSERT INTO agent_classes (name, max_turns, timeout_min) VALUES ('implement', 300, 180)");
    db.exec(MIGRATIONS[last]);
    expect(db.prepare('SELECT reviewed_model, reviewed_cc_version, drift_alerted FROM agent_classes').get()).toEqual({ reviewed_model: null, reviewed_cc_version: null, drift_alerted: null });
    expect((db.prepare('PRAGMA table_info(runs)').all() as { name: string }[]).map((c) => c.name)).toContain('cc_version');
  });
});

describe('the Build agent migration (#231)', () => {
  const BUILD = MIGRATIONS.findIndex((m) => m.includes("SELECT 'build'"));
  type Row = { name: string; model: string | null; model_connection_id: number | null; effort: string | null; billing: string; max_turns: number; timeout_min: number; prompt: string | null };
  const rows = (db: DatabaseSync) => db.prepare('SELECT name, model, model_connection_id, effort, billing, max_turns, timeout_min, prompt FROM agent_classes ORDER BY name').all() as Row[];
  const existing = () => {
    const db = new DatabaseSync(':memory:');
    for (const m of MIGRATIONS.slice(0, BUILD)) db.exec(m);
    db.exec("INSERT INTO connections (id, kind, provider, name, created_at, updated_at) VALUES (2, 'model', 'anthropic', 'c', 0, 0)");
    db.exec("INSERT INTO agent_classes (name, model, model_connection_id, effort, billing, max_turns, timeout_min, prompt) VALUES ('implement', 'claude-sonnet-5-5', 2, 'high', 'api', 250, 90, 'Mine.'), ('design', 'claude-opus-5-5', NULL, 'high', 'api', 100, 60, NULL)");
    return db;
  };

  it('copies Implementation into a Build row on an existing database and leaves the other rows alone', () => {
    const db = existing();
    const was = rows(db);
    db.exec(MIGRATIONS[BUILD]);
    const now = rows(db);
    expect(now.find((r) => r.name === 'build')).toEqual({ name: 'build', model: 'claude-sonnet-5-5', model_connection_id: null, effort: 'high', billing: 'api', max_turns: 250, timeout_min: 90, prompt: null });
    expect(now.filter((r) => r.name !== 'build')).toEqual(was);
  });

  it('keeps a Build row that is already there', () => {
    const db = existing();
    db.exec("INSERT INTO agent_classes (name, model, effort, billing, max_turns, timeout_min) VALUES ('build', 'claude-opus-5-5', 'low', 'subscription', 10, 5)");
    db.exec(MIGRATIONS[BUILD]);
    expect(rows(db).find((r) => r.name === 'build')).toMatchObject({ model: 'claude-opus-5-5', effort: 'low', billing: 'subscription', max_turns: 10, timeout_min: 5 });
  });

  it('gives a fresh database the same Build and Implementation settings', () => {
    initDb(':memory:');
    seedAgents();
    suggestModels();
    const { name: _a, ...build } = all<Row>("SELECT name, model, model_connection_id, effort, billing, max_turns, timeout_min, prompt FROM agent_classes WHERE name = 'build'")[0];
    const { name: _b, ...implement } = all<Row>("SELECT name, model, model_connection_id, effort, billing, max_turns, timeout_min, prompt FROM agent_classes WHERE name = 'implement'")[0];
    expect(build).toEqual(implement);
    expect(build.model).toBe('claude-sonnet-5-5');
  });
});

describe('the per-shape instructions migration (#254)', () => {
  it("copies customised instructions to the build shape for the agents both shapes run, and no one else's", () => {
    const db = new DatabaseSync(':memory:');
    const last = MIGRATIONS.findIndex((m) => m.includes('ADD COLUMN build_prompt '));
    for (const m of MIGRATIONS.slice(0, last)) db.exec(m);
    db.exec(`INSERT INTO agent_classes (name, max_turns, timeout_min, prompt, prompt_base, prompt_alerted) VALUES
      ('classifier', 40, 20, 'Mine.', 'Old default.', 'hash'), ('code-review', 150, 60, 'Legacy.', NULL, NULL), ('merge', 100, 60, NULL, NULL, NULL), ('implement', 300, 180, 'Also mine.', 'Base.', NULL)`);
    db.exec(MIGRATIONS[last]);
    expect(db.prepare('SELECT name, prompt, build_prompt, build_prompt_base, build_prompt_alerted FROM agent_classes ORDER BY name').all()).toEqual([
      { name: 'classifier', prompt: 'Mine.', build_prompt: 'Mine.', build_prompt_base: 'Old default.', build_prompt_alerted: 'hash' },
      { name: 'code-review', prompt: 'Legacy.', build_prompt: 'Legacy.', build_prompt_base: null, build_prompt_alerted: null },
      { name: 'implement', prompt: 'Also mine.', build_prompt: null, build_prompt_base: null, build_prompt_alerted: null },
      { name: 'merge', prompt: null, build_prompt: null, build_prompt_base: null, build_prompt_alerted: null },
    ]);
  });
});
