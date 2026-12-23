import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Append-only: each entry upgrades the schema by one version (PRAGMA user_version).
export const MIGRATIONS = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  );

  CREATE TABLE connections (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('vcs', 'tickets', 'environment', 'model')),
    provider TEXT NOT NULL,
    name TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    secret TEXT,
    status TEXT NOT NULL DEFAULT 'unknown',
    checked_at INTEGER,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE agent_classes (
    name TEXT PRIMARY KEY,
    model TEXT,
    model_connection_id INTEGER REFERENCES connections(id) ON DELETE SET NULL,
    effort TEXT,
    billing TEXT NOT NULL DEFAULT 'subscription',
    prompt TEXT,
    max_turns INTEGER NOT NULL,
    timeout_min INTEGER NOT NULL
  );

  CREATE TABLE repos (
    id INTEGER PRIMARY KEY,
    vcs_connection_id INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    ticket_connection_id INTEGER REFERENCES connections(id) ON DELETE SET NULL,
    full_name TEXT NOT NULL,
    default_branch TEXT NOT NULL,
    private INTEGER NOT NULL DEFAULT 0,
    url TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    image TEXT,
    synced_at TEXT,
    UNIQUE (vcs_connection_id, full_name)
  );

  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY,
    repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    node_id TEXT,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL,
    author TEXT NOT NULL,
    state TEXT NOT NULL,
    labels TEXT NOT NULL DEFAULT '[]',
    branch TEXT,
    pr_number INTEGER,
    pr_url TEXT,
    pr_status TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    UNIQUE (repo_id, number)
  );

  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    agent TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'normal',
    attempt INTEGER NOT NULL,
    environment_id INTEGER REFERENCES connections(id) ON DELETE SET NULL,
    model_connection_id INTEGER REFERENCES connections(id) ON DELETE SET NULL,
    model TEXT NOT NULL,
    billing TEXT NOT NULL,
    status TEXT NOT NULL,
    step TEXT,
    container_id TEXT,
    volume TEXT,
    log_since TEXT,
    resumes INTEGER NOT NULL DEFAULT 0,
    exit_code INTEGER,
    result TEXT,
    summary TEXT,
    error TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cost_usd REAL,
    resets_at INTEGER,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  );
  -- One agent per ticket at a time. Paused runs keep the slot: they resume after the limit resets.
  CREATE UNIQUE INDEX runs_one_active_per_ticket ON runs(ticket_id)
    WHERE status IN ('starting', 'running', 'publishing', 'paused');

  CREATE TABLE alerts (
    id INTEGER PRIMARY KEY,
    level TEXT NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    ref TEXT,
    created_at INTEGER NOT NULL,
    ack_at INTEGER
  );

  CREATE TABLE allowance_samples (
    id INTEGER PRIMARY KEY,
    connection_id INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL,
    source TEXT NOT NULL,
    five_hour REAL,
    five_hour_resets INTEGER,
    seven_day REAL,
    seven_day_resets INTEGER,
    blocked_until INTEGER
  );
  `,
  `ALTER TABLE tickets ADD COLUMN blocked_by TEXT NOT NULL DEFAULT '[]';`,
  `
  CREATE TABLE api_tokens (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  `,
  `
  ALTER TABLE tickets ADD COLUMN push TEXT;
  ALTER TABLE tickets ADD COLUMN push_stage TEXT;
  `,
  `
  ALTER TABLE repos ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
  `,
  `ALTER TABLE repos ADD COLUMN selection TEXT NOT NULL DEFAULT 'all';`,
  `
  CREATE TABLE spend (
    id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL, -- no FK: outlives the run
    ts INTEGER NOT NULL,
    model TEXT NOT NULL,
    billing TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cost_usd REAL NOT NULL
  );
  INSERT INTO spend (run_id, ts, model, billing, input_tokens, output_tokens, cost_usd)
    SELECT id, COALESCE(ended_at, started_at), model, billing,
           COALESCE(input_tokens, 0), COALESCE(output_tokens, 0), COALESCE(cost_usd, 0)
    FROM runs WHERE input_tokens IS NOT NULL OR output_tokens IS NOT NULL OR cost_usd IS NOT NULL;
  `,
  // Re-list every ticket on the next sync so existing rows get their creation time.
  `
  ALTER TABLE tickets ADD COLUMN created_at TEXT;
  UPDATE repos SET synced_at = NULL;
  `,
  `
  CREATE TABLE media (
    id INTEGER PRIMARY KEY,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    source TEXT NOT NULL, -- 'issue', 'comment', or an agent name
    source_key TEXT, -- issue/comment images: imageKey of the URL, so re-syncs don't download them again
    run_id TEXT, -- no FK: outlives the run
    caption TEXT,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (ticket_id, name)
  );
  CREATE INDEX media_run ON media (run_id);
  ALTER TABLE tickets ADD COLUMN ui INTEGER NOT NULL DEFAULT 0;
  `,
  // What a rescued push interrupted (JSON), until the Merge agent has reconciled it.
  `ALTER TABLE tickets ADD COLUMN rescue TEXT;`,
  // The attention key you dismissed from Needs you; hidden while it still matches.
  `ALTER TABLE tickets ADD COLUMN dismissed TEXT;`,
  // New repositories only work on nominated tickets until you choose otherwise (#59).
  `UPDATE repos SET selection = 'nominated' WHERE enabled = 0;`,
  // The image a run uses, chosen (and maybe built) when it starts, so every step and re-attach uses the same one.
  `ALTER TABLE runs ADD COLUMN image TEXT;`,
  // Usage warnings were wrongly recorded as limits; clear them (a real limit is re-recorded on the next run).
  `DELETE FROM allowance_samples WHERE source = 'limit';`,
  // Record which repository, agent and ticket each ledger row belongs to, filled for runs that still exist.
  `
  ALTER TABLE spend ADD COLUMN repo TEXT; -- repos.full_name when recorded; NULL if unknown
  ALTER TABLE spend ADD COLUMN agent TEXT;
  ALTER TABLE spend ADD COLUMN ticket INTEGER; -- issue number in that repo
  UPDATE spend SET repo = x.full_name, agent = x.agent, ticket = x.number
    FROM (SELECT runs.id, repos.full_name, runs.agent, tickets.number
          FROM runs JOIN tickets ON tickets.id = runs.ticket_id JOIN repos ON repos.id = tickets.repo_id) AS x
    WHERE x.id = spend.run_id;
  `,
  `ALTER TABLE tickets ADD COLUMN prioritised INTEGER NOT NULL DEFAULT 0; -- you prioritised it by hand; cleared when it closes`,
  `
  ALTER TABLE repos ADD COLUMN merge_without_review INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE repos ADD COLUMN merge_warning TEXT; -- what the branch check warned about when merge without review was turned on
  `,
  `ALTER TABLE runs ADD COLUMN pause_reason TEXT; -- while paused: 'limit' (Claude refused) or 'threshold' (your Settings limit)`,
  `ALTER TABLE runs ADD COLUMN pause_requested_at INTEGER; -- while starting/running: when you asked to pause at the next turn boundary`,
  // Which Claude connection (subscription or API key) each ledger row was billed to; the name is kept for when it's removed.
  `
  ALTER TABLE spend ADD COLUMN connection_id INTEGER;
  ALTER TABLE spend ADD COLUMN connection TEXT;
  UPDATE spend SET connection_id = x.id, connection = x.name
    FROM (SELECT runs.id AS run_id, connections.id, connections.name
          FROM runs JOIN connections ON connections.id = runs.model_connection_id) AS x
    WHERE x.run_id = spend.run_id;
  CREATE INDEX spend_connection ON spend (connection_id, ts);
  `,
  // Your order of connections of the same kind; subscription agents use the first Claude subscription that isn't blocked.
  `
  ALTER TABLE connections ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
  UPDATE connections SET position = id;
  `,
  // A paused AI model connection keeps its settings, but no new agent uses it.
  `ALTER TABLE connections ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;`,
  // The Claude connection a run just moved off; cleared at its first turn boundary on the new one.
  `ALTER TABLE runs ADD COLUMN switched_from INTEGER;`,
  `
  -- Usage limits per Claude connection (were global settings).
  ALTER TABLE connections ADD COLUMN five_hour_max REAL NOT NULL DEFAULT 70;
  ALTER TABLE connections ADD COLUMN weekly_max REAL NOT NULL DEFAULT 80;
  UPDATE connections SET
    five_hour_max = COALESCE((SELECT json_extract(value, '$.fiveHourMax') FROM settings WHERE key = 'settings'), 70),
    weekly_max = COALESCE((SELECT json_extract(value, '$.weeklyMax') FROM settings WHERE key = 'settings'), 80);
  UPDATE settings SET value = json_remove(value, '$.fiveHourMax', '$.weeklyMax') WHERE key = 'settings';
  `,
  `
  -- The Implementation result the pull request describes, until it opens (JSON).
  ALTER TABLE tickets ADD COLUMN handoff TEXT;
  -- Automatic reworks this review round and the severe findings to fix (JSON).
  ALTER TABLE tickets ADD COLUMN rework TEXT;
  -- Existing installs: the Code reviewer starts with the Design adversary's model and billing.
  INSERT OR IGNORE INTO agent_classes (name, model, model_connection_id, effort, billing, max_turns, timeout_min)
    SELECT 'code-review', model, model_connection_id, effort, billing, 150, 60 FROM agent_classes WHERE name = 'design-review';
  `,
  `
  -- The limits a run's agent session started with, and when its current container started (#93).
  ALTER TABLE runs ADD COLUMN max_turns INTEGER;
  ALTER TABLE runs ADD COLUMN timeout_min INTEGER;
  ALTER TABLE runs ADD COLUMN step_started_at INTEGER;
  `,
  `
  -- When an API token stops working; null: never expires (#96).
  ALTER TABLE api_tokens ADD COLUMN expires_at INTEGER;
  `,
  `
  -- Publishing that failed on a temporary GitHub error and is retried later (#97).
  ALTER TABLE runs ADD COLUMN publish_state TEXT;            -- JSON: frozen plan, push report, finished steps
  ALTER TABLE runs ADD COLUMN publish_retries INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE runs ADD COLUMN publish_retry_at INTEGER;      -- when the tick may publish again
  ALTER TABLE runs ADD COLUMN publish_failing_since INTEGER; -- first temporary failure, for the 6-hour give-up
  `,
  `ALTER TABLE tickets ADD COLUMN blockers_checked_at INTEGER; -- last read of a held ticket's blockers, for the rotation`,
  `ALTER TABLE tickets ADD COLUMN bypass_limits INTEGER NOT NULL DEFAULT 0; -- you let it run past your subscription limits; cleared when it closes`,
  // Agents may report work they noticed outside their ticket; Workshop opens tickets for it and remembers which.
  `
  ALTER TABLE repos ADD COLUMN raise_tickets INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tickets ADD COLUMN raised TEXT; -- JSON: the tickets opened from this one's runs
  `,
  // Per-repository: land finished work on the default branch itself, with no pull request.
  `
  ALTER TABLE repos ADD COLUMN push_to_default INTEGER NOT NULL DEFAULT 0;
  `,
  `ALTER TABLE runs ADD COLUMN size TEXT; -- small, standard or large: the container size it started with; null on older rows means standard`,
  // Every "blocked by" link Workshop has seen, open and closed, for the Dependencies page (#120).
  `
  CREATE TABLE ticket_links (
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    blocker_repo TEXT NOT NULL,      -- full name, e.g. me/app
    blocker_number INTEGER NOT NULL,
    blocker_title TEXT,
    blocker_url TEXT NOT NULL,
    blocker_state TEXT NOT NULL,     -- open or closed, as GitHub last said
    PRIMARY KEY (ticket_id, blocker_repo, blocker_number)
  );
  ALTER TABLE tickets ADD COLUMN links_checked_at INTEGER; -- epoch ms of the last full read of its blockers; null = never
  `,
  `ALTER TABLE tickets ADD COLUMN parts TEXT; -- JSON: the smaller tickets this one was broken into`,
  `ALTER TABLE runs ADD COLUMN slot TEXT; -- small, standard or large: the host pool the run holds (it may borrow a larger one); null on older rows means its size's own pool`,
  // Weekly burndown per Claude subscription (#142).
  `
  ALTER TABLE connections ADD COLUMN burndown INTEGER NOT NULL DEFAULT 0; -- the weekly limit follows the burndown
  ALTER TABLE connections ADD COLUMN burndown_margin REAL NOT NULL DEFAULT 3; -- target = 100 - margin; adjusted weekly
  ALTER TABLE allowance_samples ADD COLUMN active INTEGER; -- this connection's agents in their claude step at the reading; null on older rows
  ALTER TABLE allowance_samples ADD COLUMN ceiling REAL; -- the burndown ceiling at the reading (on or off); null without a weekly reading
  ALTER TABLE allowance_samples ADD COLUMN burndown INTEGER; -- the burndown was on at the reading; null on older rows
  ALTER TABLE allowance_samples ADD COLUMN bound TEXT; -- which term set the ceiling: linear, catchUp, userCap, target
  CREATE TABLE burndown_weeks (
    connection_id INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    resets_at INTEGER NOT NULL, -- the weekly window's end, epoch ms
    enabled INTEGER NOT NULL,
    final_pct REAL,
    held_hours REAL NOT NULL,
    blocked INTEGER NOT NULL,
    margin_before REAL NOT NULL,
    margin_after REAL NOT NULL,
    other_per_hour REAL, -- U
    workshop_per_hour REAL, -- M
    five_per_hour REAL, -- f
    PRIMARY KEY (connection_id, resets_at)
  );
  `,
  `
  -- The default instructions a customised prompt was based on; null: not customised, or customised before Workshop recorded it (#155).
  ALTER TABLE agent_classes ADD COLUMN prompt_base TEXT;
  ALTER TABLE agent_classes ADD COLUMN prompt_alerted TEXT; -- sha256 of the default last raised as an alert
  `,
  `
  ALTER TABLE repos ADD COLUMN rework_on TEXT NOT NULL DEFAULT 'severe'; -- severe, moderate or minor: the lowest code review severity that sends a ticket back
  ALTER TABLE tickets ADD COLUMN follow_ups TEXT; -- JSON: code review findings to open as tickets once the work is pushed to the default branch
  `,
  // What Workshop works out about a run as it goes, for the Runs page and the ticket totals.
  `
  CREATE TABLE IF NOT EXISTS run_stats (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    turns INTEGER,     -- over every session of the run
    files INTEGER,     -- the ticket's branch against the default branch after the run's push
    additions INTEGER,
    deletions INTEGER
  );
  `,
  // Per-ticket run lookups (Needs you, the ticket list, ticket totals) scanned every run without it.
  `CREATE INDEX runs_ticket ON runs (ticket_id, started_at);`,
  // Pull requests from other people that you approved (#188). Rows exist only while the approval holds.
  `
  ALTER TABLE tickets ADD COLUMN kind TEXT NOT NULL DEFAULT 'issue'; -- 'issue' | 'pr'
  ALTER TABLE tickets ADD COLUMN head_repo TEXT;                     -- fork full name; null for a same-repo branch
  ALTER TABLE tickets ADD COLUMN maintainer_can_modify INTEGER;
  ALTER TABLE tickets ADD COLUMN approved_sha TEXT;                  -- the head commit the approval was for
  ALTER TABLE tickets ADD COLUMN approved_by TEXT;                   -- the allowed reviewer who approved it
  `,
  `
  ALTER TABLE repos ADD COLUMN authors TEXT NOT NULL DEFAULT 'yours'; -- yours, selected or any: whose tickets this repository works on
  ALTER TABLE repos ADD COLUMN selected_authors TEXT NOT NULL DEFAULT '[]'; -- JSON logins allowed with 'selected', besides your ticket authors
  `,
  `
  -- Tasks (#102): virtual tickets outside the label workflow, with agents you start on them by hand.
  -- A run belongs to a ticket or a task. SQLite can't drop NOT NULL in place, so runs is rebuilt;
  -- It comes after main's migrations, so it carries their columns and the run_stats rows that point at runs.
  CREATE TEMP TABLE run_stats_keep AS SELECT * FROM run_stats; -- DROP TABLE runs cascades into run_stats
  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY,
    repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    branch TEXT NOT NULL,
    pushed INTEGER NOT NULL DEFAULT 0, -- a run pushed the branch with commits ahead of the base
    closed_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE runs_new (
    id TEXT PRIMARY KEY,
    ticket_id INTEGER REFERENCES tickets(id) ON DELETE CASCADE, -- null for a task run
    task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE, -- null for a ticket run
    agent TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'normal',
    attempt INTEGER NOT NULL,
    environment_id INTEGER REFERENCES connections(id) ON DELETE SET NULL,
    model_connection_id INTEGER REFERENCES connections(id) ON DELETE SET NULL,
    model TEXT NOT NULL,
    billing TEXT NOT NULL,
    status TEXT NOT NULL,
    step TEXT,
    container_id TEXT,
    volume TEXT,
    log_since TEXT,
    resumes INTEGER NOT NULL DEFAULT 0,
    exit_code INTEGER,
    result TEXT,
    summary TEXT,
    error TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cost_usd REAL,
    resets_at INTEGER,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    image TEXT,
    pause_reason TEXT,
    pause_requested_at INTEGER,
    switched_from INTEGER,
    max_turns INTEGER,
    timeout_min INTEGER,
    step_started_at INTEGER,
    publish_state TEXT,
    publish_retries INTEGER NOT NULL DEFAULT 0,
    publish_retry_at INTEGER,
    publish_failing_since INTEGER,
    size TEXT,
    slot TEXT,
    repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
    prompt TEXT, -- a task run's instructions, as you wrote them
    browser INTEGER NOT NULL DEFAULT 0, -- a task run with the browser image
    CHECK ((ticket_id IS NULL) = (task_id IS NOT NULL))
  );
  -- An inner join: a run whose ticket row is gone is already invisible, and would have no repository.
  INSERT INTO runs_new (id, ticket_id, agent, mode, attempt, environment_id, model_connection_id, model, billing, status, step, container_id, volume, log_since, resumes, exit_code, result, summary, error, input_tokens, output_tokens, cost_usd, resets_at, started_at, ended_at, image, pause_reason, pause_requested_at, switched_from, max_turns, timeout_min, step_started_at, publish_state, publish_retries, publish_retry_at, publish_failing_since, size, slot, repo_id)
    SELECT runs.id, runs.ticket_id, runs.agent, runs.mode, runs.attempt, runs.environment_id, runs.model_connection_id, runs.model, runs.billing, runs.status, runs.step, runs.container_id, runs.volume, runs.log_since, runs.resumes, runs.exit_code, runs.result, runs.summary, runs.error, runs.input_tokens, runs.output_tokens, runs.cost_usd, runs.resets_at, runs.started_at, runs.ended_at, runs.image, runs.pause_reason, runs.pause_requested_at, runs.switched_from, runs.max_turns, runs.timeout_min, runs.step_started_at, runs.publish_state, runs.publish_retries, runs.publish_retry_at, runs.publish_failing_since, runs.size, runs.slot, tickets.repo_id FROM runs JOIN tickets ON tickets.id = runs.ticket_id;
  DROP TABLE runs;
  ALTER TABLE runs_new RENAME TO runs;
  INSERT INTO run_stats SELECT * FROM run_stats_keep WHERE run_id IN (SELECT id FROM runs);
  DROP TABLE run_stats_keep;
  CREATE INDEX runs_ticket ON runs (ticket_id, started_at);
  CREATE INDEX runs_task ON runs (task_id, started_at);
  CREATE UNIQUE INDEX runs_one_active_per_ticket ON runs(ticket_id)
    WHERE status IN ('starting', 'running', 'publishing', 'paused');
  CREATE UNIQUE INDEX runs_one_active_per_task ON runs(task_id)
    WHERE status IN ('starting', 'running', 'publishing', 'paused');
  -- Existing installs: the Task agent starts with Implementation's model and billing.
  INSERT OR IGNORE INTO agent_classes (name, model, effort, billing, max_turns, timeout_min)
    SELECT 'task', model, effort, billing, 200, 120 FROM agent_classes WHERE name = 'implement';
  `,
  `
  -- API billing caps per Claude connection (were global settings).
  ALTER TABLE connections ADD COLUMN api_run_cap_usd REAL NOT NULL DEFAULT 5;
  ALTER TABLE connections ADD COLUMN api_daily_cap_usd REAL NOT NULL DEFAULT 20;
  UPDATE connections SET
    api_run_cap_usd = COALESCE((SELECT json_extract(value, '$.apiRunCapUsd') FROM settings WHERE key = 'settings'), 5),
    api_daily_cap_usd = COALESCE((SELECT json_extract(value, '$.apiDailyCapUsd') FROM settings WHERE key = 'settings'), 20);
  UPDATE settings SET value = json_remove(value, '$.apiRunCapUsd', '$.apiDailyCapUsd') WHERE key = 'settings';
  `,
  `
  -- The global Scheduled mode is gone (#194): its hours move onto every agent host without a schedule of its own,
  -- in the instance's time zone, and the instance runs Always on.
  UPDATE connections SET config = json_set(config, '$.schedule', json_object(
      'days', json(COALESCE((SELECT value -> '$.days' FROM settings WHERE key = 'settings'), '[0,1,2,3,4,5,6]')),
      'start', COALESCE((SELECT value ->> '$.start' FROM settings WHERE key = 'settings'), '00:00'),
      'end', COALESCE((SELECT value ->> '$.end' FROM settings WHERE key = 'settings'), '00:00'),
      'timezone', NULL))
    WHERE kind = 'environment' AND json_type(config, '$.schedule') IS NULL
      AND (SELECT value ->> '$.mode' FROM settings WHERE key = 'settings') = 'scheduled';
  UPDATE settings SET value = json_set(value, '$.mode', 'always') WHERE key = 'settings' AND value ->> '$.mode' = 'scheduled';
  UPDATE settings SET value = json_remove(value, '$.days', '$.start', '$.end') WHERE key = 'settings';
  `,
  `
  -- A task run can wait ('queued') for a host slot or a limit that resets, and still counts as the task's active run.
  ALTER TABLE runs ADD COLUMN queue_reason TEXT;
  DROP INDEX runs_one_active_per_task;
  CREATE UNIQUE INDEX runs_one_active_per_task ON runs(task_id)
    WHERE status IN ('queued', 'starting', 'running', 'publishing', 'paused');
  `,
  `
  -- Tasks can open a pull request for their branch (#169).
  ALTER TABLE tasks ADD COLUMN open_pr INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN pr_number INTEGER;
  ALTER TABLE tasks ADD COLUMN pr_url TEXT;
  `,
  `
  -- Merging pull requests from other people (#189).
  ALTER TABLE tickets ADD COLUMN reviewed_sha TEXT;          -- the commit your approval was for; approved_sha moves past it only by Workshop's own update
  ALTER TABLE tickets ADD COLUMN update_requested_sha TEXT;  -- approved_sha when Workshop asked the contributor to update their branch
  `,
  `
  ALTER TABLE tasks ADD COLUMN skills TEXT NOT NULL DEFAULT '[]'; -- JSON names of the shipped skills every run on the task loads
  `,
  `
  -- A task run's ticket batch (#204): what the agent left in .workshop-tickets/, validated.
  CREATE TABLE run_batches (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    tickets TEXT NOT NULL,     -- JSON BatchTicket[]: load order when valid, file order otherwise
    errors TEXT,               -- JSON string[]; null when the batch is valid
    load TEXT NOT NULL DEFAULT '{}', -- JSON { [ticket id]: BatchTicketLoad }, filled in as it's loaded (#205)
    created_at INTEGER NOT NULL
  );
  `,
  // Pull requests from other people you approved in Workshop rather than with a GitHub review (#190).
  `
  ALTER TABLE tickets ADD COLUMN approved_here INTEGER NOT NULL DEFAULT 0;
  `,
  // Outside pull requests Workshop can't push to are merged through a carry branch and pull request (#192).
  `
  ALTER TABLE tickets ADD COLUMN carry TEXT; -- JSON Carry: Workshop's carry branch and pull request for an outside pull request it can't push to
  `,
  `
  -- Loading a ticket batch onto GitHub (#205).
  ALTER TABLE run_batches ADD COLUMN load_status TEXT NOT NULL DEFAULT 'idle'; -- idle | loading | loaded | failed
  ALTER TABLE run_batches ADD COLUMN load_error TEXT;                          -- why the last load stopped
  ALTER TABLE run_batches ADD COLUMN load_wait_until INTEGER;                  -- set while waiting for GitHub's limits
  `,
  `ALTER TABLE tasks ADD COLUMN bypass_limits INTEGER NOT NULL DEFAULT 0; -- you let its agents run past your subscription limits; cleared when it closes`,
  `
  -- How a ticket is built (#229): staged (design, implementation) or build (one Build agent).
  ALTER TABLE repos ADD COLUMN pipeline_shape TEXT NOT NULL DEFAULT 'staged';
  ALTER TABLE tickets ADD COLUMN pipeline_shape TEXT; -- the repository's shape when the Classifier accepted it; null on older rows means staged
  `,
  `
  ALTER TABLE runs ADD COLUMN model_choice TEXT; -- a task run's model chosen at launch (#224); null uses the agent's own
  `,
  `
  -- What each agent's instructions and limits were last reviewed for (#227); null until its first Claude run records them.
  ALTER TABLE agent_classes ADD COLUMN reviewed_model TEXT;
  ALTER TABLE agent_classes ADD COLUMN reviewed_cc_version TEXT;
  ALTER TABLE agent_classes ADD COLUMN drift_alerted TEXT; -- "<model> <version>" last raised as an agent-drift alert
  ALTER TABLE runs ADD COLUMN cc_version TEXT;             -- Claude Code version from the session's init event; null for Codex and older runs
  `,
  `ALTER TABLE runs ADD COLUMN continuations INTEGER NOT NULL DEFAULT 0; -- sessions continued after reaching the turn or time limit`,
  `
  -- When the Design adversary reviews a design (#230): large (L and XL tickets), label (tickets labelled workshop/adversary) or off.
  ALTER TABLE repos ADD COLUMN design_adversary TEXT NOT NULL DEFAULT 'large';
  `,
  `
  -- The Build agent (#231) starts with Implementation's model, effort, billing and limits. Existing rows are untouched.
  INSERT OR IGNORE INTO agent_classes (name, model, effort, billing, max_turns, timeout_min)
    SELECT 'build', model, effort, billing, max_turns, timeout_min FROM agent_classes WHERE name = 'implement';
  `,
  `
  -- The models a connection was found to offer, as JSON (FoundModels); null until the first check that worked.
  ALTER TABLE connections ADD COLUMN models TEXT;
  ALTER TABLE connections ADD COLUMN models_checked_at INTEGER;
  `,
  `
  -- The 5-hour limit becomes two: new agents wait above five_hour_max, running ones pause above five_hour_stop (#250).
  -- An existing limit becomes the range around it: 5 points under to 10 over, leaving you at least 5 unless it left less.
  -- 0 and 100 meant nothing or everything, and still do.
  ALTER TABLE connections ADD COLUMN five_hour_stop REAL NOT NULL DEFAULT 85;
  UPDATE connections SET five_hour_stop = five_hour_max WHERE five_hour_max <= 0 OR five_hour_max >= 100;
  UPDATE connections SET five_hour_stop = MAX(five_hour_max, MIN(95, five_hour_max + 10)), five_hour_max = MAX(0, five_hour_max - 5)
    WHERE five_hour_max > 0 AND five_hour_max < 100;
  `,
  `ALTER TABLE api_tokens ADD COLUMN run_id TEXT; -- the task run Workshop made the token for (#253); it's deleted when that run's agent stops`,
  // #254: instructions per pipeline shape for the agents both shapes run. `prompt*` stay the staged ones (or the agent's only ones);
  // `build_prompt*` are used in the build shape. A customised prompt is copied, so upgrading changes no agent's instructions.
  `
  ALTER TABLE agent_classes ADD COLUMN build_prompt TEXT;
  ALTER TABLE agent_classes ADD COLUMN build_prompt_base TEXT;
  ALTER TABLE agent_classes ADD COLUMN build_prompt_alerted TEXT;
  UPDATE agent_classes SET build_prompt = prompt, build_prompt_base = prompt_base, build_prompt_alerted = prompt_alerted
    WHERE name IN ('classifier', 'code-review', 'merge');
  `,
  `
  -- The 5-hour start limit is worked out from the agents running (#257); five_hour_max is what it goes back to when that's off.
  -- 0 (nothing starts) and 100 (no limit) were set to mean exactly that, so they stay fixed.
  ALTER TABLE connections ADD COLUMN five_hour_auto INTEGER NOT NULL DEFAULT 1;
  UPDATE connections SET five_hour_auto = 0 WHERE five_hour_max <= 0 OR five_hour_max >= 100;
  -- When a paused run paused, and how long it was paused before that, so its length can leave the pauses out.
  ALTER TABLE runs ADD COLUMN paused_at INTEGER;
  ALTER TABLE runs ADD COLUMN paused_ms INTEGER NOT NULL DEFAULT 0;
  `,
  `ALTER TABLE runs ADD COLUMN held_start_limit INTEGER; -- while paused to let older agents finish (#260): the automatic 5-hour start limit when it paused`,
];

export let db: DatabaseSync;

export function initDb(file: string): DatabaseSync {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let v = user_version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return db;
}

type Param = string | number | bigint | null | Uint8Array;

export function one<T>(sql: string, ...params: Param[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}

export function all<T>(sql: string, ...params: Param[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}

export function run(sql: string, ...params: Param[]) {
  return db.prepare(sql).run(...params);
}
