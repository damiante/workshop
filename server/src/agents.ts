import type { AgentClassView, AgentName, Billing } from './api-types.ts';
import { clearAlert, raiseAlert } from './alerts.ts';
import { config } from './config.ts';
import { sha256 } from './crypto.ts';
import { all, one, run } from './db.ts';
import { publish } from './events.ts';
import { AGENT_INFO, AGENT_NAMES, DEFAULT_PROMPTS, protocolText, publishes, taskProtocolText } from './workflow/prompts.ts';

export interface AgentRow {
  name: AgentName;
  model: string | null;
  effort: string | null;
  billing: Billing;
  prompt: string | null;
  /** The default a customised prompt was based on; null when not customised or customised before Workshop kept it. */
  prompt_base: string | null;
  /** sha256 of the default last raised as a prompt-default alert. */
  prompt_alerted: string | null;
  max_turns: number;
  timeout_min: number;
  /** The model and Claude Code version the instructions and limits were last reviewed for; null until the first Claude run. */
  reviewed_model: string | null;
  reviewed_cc_version: string | null;
  /** "<model> <version>" last raised as an agent-drift alert. */
  drift_alerted: string | null;
}

// The split suggested in the requirements; applied when the first Claude connection is added.
const SUGGESTED_MODELS: Record<AgentName, string> = {
  classifier: 'claude-haiku-5-5',
  design: 'claude-opus-5-5',
  'design-review': 'claude-opus-5-5',
  implement: 'claude-sonnet-5-5',
  build: 'claude-sonnet-5-5',
  'code-review': 'claude-opus-5-5',
  merge: 'claude-sonnet-5-5',
  task: 'claude-opus-5-5',
};

export function seedAgents() {
  for (const name of AGENT_NAMES) {
    run('INSERT OR IGNORE INTO agent_classes (name, max_turns, timeout_min) VALUES (?, ?, ?)', name, AGENT_INFO[name].maxTurns, AGENT_INFO[name].timeoutMin);
  }
}

export const getAgent = (name: AgentName) => one<AgentRow>('SELECT * FROM agent_classes WHERE name = ?', name)!;

export const promptFor = (row: AgentRow) => row.prompt ?? DEFAULT_PROMPTS[row.name];

/** The newest Claude Code version seen on each agent's runs. */
function latestVersions() {
  const rows = all<{ agent: AgentName; cc_version: string }>('SELECT agent, cc_version, MAX(started_at) FROM runs WHERE cc_version IS NOT NULL GROUP BY agent');
  return new Map(rows.map((r) => [r.agent, r.cc_version]));
}

/** What differs from the reviewed values; nothing is compared until both sides are known. */
export function driftOf(row: Pick<AgentRow, 'model' | 'reviewed_model' | 'reviewed_cc_version'>, version: string | null): ('model' | 'claudeCode')[] {
  const drift: ('model' | 'claudeCode')[] = [];
  if (row.reviewed_model && row.model && row.reviewed_model !== row.model) drift.push('model');
  if (row.reviewed_cc_version && version && row.reviewed_cc_version !== version) drift.push('claudeCode');
  return drift;
}

export function agentViews(): AgentClassView[] {
  const rows = all<AgentRow>('SELECT * FROM agent_classes');
  const versions = latestVersions();
  return AGENT_NAMES.map((name) => {
    const row = rows.find((r) => r.name === name)!;
    return {
      name,
      label: AGENT_INFO[name].label,
      description: AGENT_INFO[name].description,
      model: row.model,
      effort: row.effort,
      billing: row.billing,
      prompt: promptFor(row),
      defaultPrompt: DEFAULT_PROMPTS[name],
      customised: row.prompt !== null,
      defaultBefore: row.prompt !== null && row.prompt_base !== null && row.prompt_base !== DEFAULT_PROMPTS[name] ? row.prompt_base : null,
      defaultUnknown: row.prompt !== null && row.prompt_base === null,
      protocol:
        name === 'task'
          ? taskProtocolText({ branch: 'workshop/task-<id>-<title>', base: '<default branch>', publishes: true, api: Boolean(config.publicUrl), budget: { maxTurns: row.max_turns, deadline: `<run start + ${row.timeout_min} min>` } })
          : protocolText({ branch: 'workshop/<number>-<title>', base: '<default branch>', publishes: publishes(name), review: name === 'code-review' ? 'severe' : undefined, budget: { maxTurns: row.max_turns, deadline: `<run start + ${row.timeout_min} min>` } }),
      maxTurns: row.max_turns,
      timeoutMin: row.timeout_min,
      reviewedModel: row.reviewed_model,
      reviewedClaudeCode: row.reviewed_cc_version,
      claudeCode: versions.get(name) ?? null,
      drift: driftOf(row, versions.get(name) ?? null),
    };
  });
}

export function updateAgent(name: AgentName, patch: Partial<Omit<AgentClassView, 'name'>>) {
  const row = getAgent(name);
  // A prompt identical to the default (or empty) means "use the default", so future default improvements apply.
  const prompt = patch.prompt === undefined ? row.prompt : !patch.prompt.trim() || patch.prompt === DEFAULT_PROMPTS[name] ? null : patch.prompt;
  // Editing the prompt records the default it now starts from. A save that only changes other fields
  // (the form always sends the prompt) keeps the base, so it can't hide an out-of-date flag.
  const base = prompt === null ? null : prompt !== row.prompt ? DEFAULT_PROMPTS[name] : row.prompt_base;
  if (base !== row.prompt_base) clearAlert('prompt-default', name);
  run(
    'UPDATE agent_classes SET model = ?, effort = ?, billing = ?, prompt = ?, prompt_base = ?, max_turns = ?, timeout_min = ? WHERE name = ?',
    patch.model !== undefined ? patch.model : row.model,
    patch.effort !== undefined ? patch.effort : row.effort,
    patch.billing ?? row.billing,
    prompt,
    base,
    patch.maxTurns ?? row.max_turns,
    patch.timeoutMin ?? row.timeout_min,
    name,
  );
  publish('agents');
}

/** Records that a customised prompt was checked against today's default, without changing it. */
export function acceptDefault(name: AgentName) {
  run('UPDATE agent_classes SET prompt_base = ? WHERE name = ? AND prompt IS NOT NULL', DEFAULT_PROMPTS[name], name);
  clearAlert('prompt-default', name);
  publish('agents');
}

/**
 * Compares a Claude run's model and Claude Code version with what the agent was reviewed for. The first run records them;
 * a later difference raises one agent-drift alert per distinct drift, and a match clears it.
 */
export function checkDrift(name: AgentName, model: string, version: string) {
  run('UPDATE agent_classes SET reviewed_model = COALESCE(reviewed_model, ?), reviewed_cc_version = COALESCE(reviewed_cc_version, ?) WHERE name = ?', model, version, name);
  const row = getAgent(name);
  if (row.reviewed_model === model && row.reviewed_cc_version === version) {
    clearAlert('agent-drift', name);
    run('UPDATE agent_classes SET drift_alerted = NULL WHERE name = ?', name);
  } else if (row.drift_alerted !== `${model} ${version}`) {
    raiseAlert(
      'warning',
      'agent-drift',
      `${AGENT_INFO[name].label} ran on ${model} with Claude Code ${version}, but its instructions and limits were last reviewed for ${row.reviewed_model} with Claude Code ${row.reviewed_cc_version}. Check them on the Agents page, then mark them as reviewed.`,
      name,
    );
    run('UPDATE agent_classes SET drift_alerted = ? WHERE name = ?', `${model} ${version}`, name);
  }
  publish('agents');
}

/** Records the configured model and the latest Claude Code version as what the agent's instructions and limits were reviewed for. */
export function markReviewed(name: AgentName) {
  run('UPDATE agent_classes SET reviewed_model = model, reviewed_cc_version = ?, drift_alerted = NULL WHERE name = ?', latestVersions().get(name) ?? null, name);
  clearAlert('agent-drift', name);
  publish('agents');
}

/** Raises one alert per default change for customised prompts based on an older default. Defaults only change on upgrade, so boot is enough. */
export function checkPromptDefaults() {
  for (const row of all<AgentRow>('SELECT * FROM agent_classes WHERE prompt IS NOT NULL AND prompt_base IS NOT NULL')) {
    const current = DEFAULT_PROMPTS[row.name];
    if (!current || row.prompt_base === current || row.prompt_alerted === sha256(current)) continue;
    raiseAlert('warning', 'prompt-default', `Workshop's default instructions for ${AGENT_INFO[row.name].label} have changed since you customised them. Compare them on the Agents page.`, row.name);
    run('UPDATE agent_classes SET prompt_alerted = ? WHERE name = ?', sha256(current), row.name);
  }
}

export function suggestModels() {
  for (const name of AGENT_NAMES) {
    run('UPDATE agent_classes SET model = ? WHERE name = ? AND model IS NULL', SUGGESTED_MODELS[name], name);
  }
  publish('agents');
}
