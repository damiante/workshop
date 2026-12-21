import fs from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import type { Billing, ProviderInfo, UsageWindow } from '../../api-types.ts';
import type { FoundModels, ModelInfo, ModelProvider, StepOverride } from '../types.ts';
import { classOf } from '../openai/index.ts';

export interface AnthropicConfig {
  /** Comma-separated extra model IDs. */
  customModels?: string;
}

export interface AnthropicSecret {
  oauthToken?: string;
  apiKey?: string;
}

/** The model a one-off question goes to. */
export const SMALLEST_MODEL = 'claude-haiku-5-5';

/** The models assumed until a connection's own have been looked up, and tried on every subscription besides those Claude Code lists. Smallest first. */
export const KNOWN_MODELS: ModelInfo[] = [
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
  { id: 'claude-fable-5-1', label: 'Claude Fable 5.1' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
];

const FAMILIES = ['haiku', 'sonnet', 'opus', 'fable'];

/** The family and version in an id such as `claude-opus-5-6` or `claude-haiku-4-5-20251001`; null for any other shape. */
function parseId(id: string) {
  const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  return m && FAMILIES.includes(m[1]) ? { family: m[1], major: Number(m[2]), minor: Number(m[3] ?? 0), version: m[3] ? `${m[2]}.${m[3]}` : m[2] } : null;
}

/** A model's name, worked out from its id so that it reads the same whichever connection found it. */
export function modelLabel(id: string, fallback = id): string {
  const p = parseId(id);
  return p ? `Claude ${p.family[0].toUpperCase()}${p.family.slice(1)} ${p.version}` : fallback;
}

/** Model ids best first: large before standard before small, newest first within a family, ids of another shape after the rest of their class. */
export function byQuality(ids: string[]): string[] {
  const rank = ['large', 'standard', 'small'];
  const key = (id: string) => {
    const p = parseId(id);
    return [rank.indexOf(classOf(id)), p ? 0 : 1, p ? -FAMILIES.indexOf(p.family) : 0, p ? -p.major : 0, p ? -p.minor : 0];
  };
  return ids
    .map((id) => ({ id, k: key(id) }))
    .sort((a, b) => a.k.map((n, i) => n - b.k[i]).find((d) => d !== 0) ?? 0)
    .map((x) => x.id);
}

/** The order model lists are shown in: Haiku, Sonnet, Opus, Fable, each oldest first, then other ids. */
function smallestFirst(a: ModelInfo, b: ModelInfo): number {
  const [x, y] = [parseId(a.id), parseId(b.id)];
  if (!x || !y) return Number(!x) - Number(!y);
  return FAMILIES.indexOf(x.family) - FAMILIES.indexOf(y.family) || x.major - y.major || x.minor - y.minor;
}

const MODELS_SCRIPT = fs.readFileSync(new URL('./claude-models.mjs', import.meta.url), 'utf8');

export const anthropicInfo: ProviderInfo = {
  id: 'anthropic',
  kind: 'model',
  name: 'Claude',
  description: 'Runs agents with Claude Code, billed to your Claude subscription, an API key, or either per agent.',
  fields: [
    {
      key: 'oauthToken',
      label: 'Subscription token',
      type: 'password',
      secret: true,
      help: 'Run "claude setup-token" on any computer with a browser, sign in, and paste the token it prints (sk-ant-oat01-…). It lasts about a year.',
    },
    {
      key: 'apiKey',
      label: 'API key',
      type: 'password',
      secret: true,
      help: 'From platform.claude.com → API keys. Billed per token; Workshop limits spend per run and per day; set them under this connection.',
    },
    { key: 'customModels', label: 'Extra model IDs', type: 'text', placeholder: 'claude-sonnet-5', help: 'Optional, comma-separated. Added to the model list.' },
  ],
};

export class AnthropicProvider implements ModelProvider {
  private cfg: AnthropicConfig;
  private secret: AnthropicSecret;
  private found: FoundModels | null;

  constructor(cfg: AnthropicConfig, secret: AnthropicSecret, found: FoundModels | null = null) {
    this.found = found;
    this.cfg = cfg;
    this.secret = secret;
  }

  models(billing?: Billing): ModelInfo[] {
    const modes = billing ? [billing] : this.billing();
    const offered = modes.length ? modes.flatMap((b) => this.found?.[b] ?? KNOWN_MODELS) : KNOWN_MODELS;
    const extra = (this.cfg.customModels ?? '').split(',').map((id) => id.trim()).filter(Boolean);
    return [...new Map([...extra.map((id) => ({ id, label: modelLabel(id) })), ...offered].map((m) => [m.id, m])).values()].sort(smallestFirst);
  }

  /** Claude Code doesn't say what a plan includes, so the step tries each model (see claude-models.mjs). */
  modelsStep(skip: string[]): Omit<StepOverride, 'mounts'> {
    const known = [...KNOWN_MODELS, ...(this.found?.subscription ?? [])].map((m) => m.id);
    return {
      entrypoint: ['bash', '-c'],
      cmd: [`printf '%s' "$MODELS_SCRIPT" > /tmp/claude-models.mjs; unset MODELS_SCRIPT; exec node /tmp/claude-models.mjs`],
      env: { MODELS_SCRIPT, TRY_MODELS: [...new Set(known)].join(','), SKIP_MODELS: skip.join(',') },
    };
  }

  billing(): Billing[] {
    const modes: Billing[] = [];
    if (this.secret.oauthToken) modes.push('subscription');
    if (this.secret.apiKey) modes.push('api');
    return modes;
  }

  /** One turn of Claude Code with no tools, on the smallest Claude model. */
  ask(billing: Billing, system: string, prompt: string): StepOverride {
    return {
      entrypoint: ['bash', '-c'],
      cmd: ['cd /tmp && exec claude -p --model "$MODEL" --system-prompt "$SYSTEM" --tools "" --max-turns 1 --output-format stream-json --verbose --no-session-persistence "$PROMPT"'],
      env: { ...this.launchEnv(billing), MODEL: SMALLEST_MODEL, SYSTEM: system, PROMPT: prompt },
      mounts: [],
    };
  }

  launchEnv(billing: Billing): Record<string, string> {
    // Exactly one credential: with both set, Claude Code would bill the API key.
    if (billing === 'api') {
      if (!this.secret.apiKey) throw new Error('This Claude connection has no API key.');
      return { ANTHROPIC_API_KEY: this.secret.apiKey };
    }
    if (!this.secret.oauthToken) throw new Error('This Claude connection has no subscription token.');
    return { CLAUDE_CODE_OAUTH_TOKEN: this.secret.oauthToken };
  }

  async apiModels(): Promise<ModelInfo[]> {
    const client = new Anthropic({ apiKey: this.secret.apiKey });
    const models: ModelInfo[] = [];
    for await (const m of client.models.list()) models.push({ id: m.id, label: modelLabel(m.id, m.display_name) });
    return models;
  }
}

const toMs = (t: number | undefined) => (t === undefined ? null : t < 1e12 ? t * 1000 : t);

/** Claude Code reports utilization as a fraction (0.45 = 45%) and reset times in epoch seconds. */
function toWindow(w: { utilization?: number; resetsAt?: number } | undefined): UsageWindow | null {
  return w && typeof w.utilization === 'number' ? { pct: Math.round(w.utilization * 1000) / 10, resetsAt: toMs(w.resetsAt) } : null;
}

/** What Workshop learns from a Claude Code stream-json run. */
export interface ClaudeRun {
  sessionId?: string;
  /** The skills (or commands) Claude Code listed in its init message, if it listed any. */
  skills?: string[];
  /** Claude Code's version, from its init message. */
  claudeCodeVersion?: string;
  result?: {
    subtype: string;
    isError: boolean;
    structured?: unknown;
    text?: string;
    errors: string[];
    costUsd?: number;
    inputTokens?: number;
    outputTokens?: number;
    /** How many turns the session took, by Claude's own count. */
    turns?: number;
  };
  /**
   * Tokens used so far, added up from each API response as it arrives, for a session that ends without a result
   * (killed at a limit, paused between turns, out of memory). Input is exact. Output is an estimate from what the
   * agent wrote, because a response's own output count isn't final when it is printed.
   */
  spent?: { inputTokens: number; outputTokens: number; responses: number };
  /** The agent's own API responses so far (not a subagent's): the turn count for a session that prints no result. */
  ownResponses?: number;
  /** Ids of the API responses already counted in `spent`: one response is printed once per content block. */
  counted?: Set<string>;
  /** The subscription's 5-hour and weekly usage, reported with every API response. */
  usage?: { fiveHour: UsageWindow | null; sevenDay: UsageWindow | null };
  /** Set when Claude hit a usage limit or started billing paid overage. */
  limit?: { status: string; resetsAt: number | null };
  /** Latest API error category, e.g. 'rate_limit' or 'authentication_failed' (from retries or the final error). */
  apiError?: string;
  /** Short description of the latest thing the agent did, for dashboards. */
  activity?: string;
  /** Ids of the agent's own tool calls (not a subagent's) that haven't returned a result yet. */
  openTools?: string[];
  /**
   * True right after a line that ended a turn: every tool call has returned and its result is in the session,
   * so stopping the agent here loses nothing. False after any other line.
   */
  boundary?: boolean;
  /** Ids of the background tasks (commands, subagents) the latest `background_tasks_changed` listed as still running. */
  backgroundTasks?: string[];
  /**
   * True once another turn has started after the latest result (a background task finishing wakes the agent),
   * until that turn reports. The result still stands if none follows, but the session isn't done.
   */
  superseded?: boolean;
}

type Block = { type: string; id?: string; tool_use_id?: string; text?: string; name?: string; input?: Record<string, unknown> };

/**
 * Characters of visible output per output token, measured over finished runs. It is this low because thinking is
 * billed as output but printed empty; treat the result as a rough figure.
 */
const CHARS_PER_OUTPUT_TOKEN = 1.1;

const inputOf = (u: Record<string, number | undefined>) => (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);

/** Adds one printed assistant message to the running count: its response's input once, and what it wrote. */
function countResponse(run: ClaudeRun, message: { id?: string; usage?: Record<string, number | undefined> }, content: Block[]) {
  if (!message.usage) return;
  const spent = (run.spent ??= { inputTokens: 0, outputTokens: 0, responses: 0 });
  const counted = (run.counted ??= new Set());
  if (message.id && !counted.has(message.id)) {
    counted.add(message.id);
    spent.inputTokens += inputOf(message.usage);
    spent.responses++;
  }
  let chars = 0;
  for (const block of content) {
    if (block.type === 'text') chars += block.text?.length ?? 0;
    else if (block.type === 'tool_use') chars += (block.name?.length ?? 0) + JSON.stringify(block.input ?? {}).length;
  }
  spent.outputTokens += Math.round(chars / CHARS_PER_OUTPUT_TOKEN);
}

/** Every model's tokens in a result's `modelUsage`, which also covers requests the session made on the side. */
function modelTotals(modelUsage: unknown): { inputTokens: number; outputTokens: number } | null {
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  const models = Object.values(modelUsage as Record<string, Record<string, number | undefined>>);
  if (!models.length) return null;
  return {
    inputTokens: models.reduce((n, m) => n + (m.inputTokens ?? 0) + (m.cacheCreationInputTokens ?? 0) + (m.cacheReadInputTokens ?? 0), 0),
    outputTokens: models.reduce((n, m) => n + (m.outputTokens ?? 0), 0),
  };
}

function describeBlock(block: Block): string | undefined {
  if (block.type === 'text' && block.text?.trim()) return block.text.trim().split('\n')[0];
  if (block.type === 'tool_use') {
    const input = block.input ?? {};
    const detail = input.command ?? input.file_path ?? input.pattern ?? input.description ?? input.url ?? '';
    return `${block.name}${detail ? `: ${String(detail).split('\n')[0]}` : ''}`;
  }
  return undefined;
}

/** Folds one stdout line from `claude -p --output-format stream-json` into the run summary. */
export function readClaudeLine(run: ClaudeRun, line: string): ClaudeRun {
  let event: Record<string, any>;
  try {
    event = JSON.parse(line);
  } catch {
    return run;
  }
  run.boundary = false;
  // Subagent traffic carries the id of the Task call it belongs to; only the agent's own turns count.
  const topLevel = !event.parent_tool_use_id;
  const content: Block[] = Array.isArray(event.message?.content) ? event.message.content : [];
  switch (event.type) {
    case 'system':
      if (event.subtype === 'init') {
        run.sessionId = event.session_id;
        // Skills show up as `skills`, and as slash commands.
        const listed = [event.skills, event.slash_commands].find((l) => Array.isArray(l) && l.every((s) => typeof s === 'string'));
        if (listed) run.skills = listed;
        if (typeof event.claude_code_version === 'string') run.claudeCodeVersion = event.claude_code_version;
        if (run.result) run.superseded = true;
      }
      if (event.subtype === 'api_retry') run.apiError = event.error;
      if (event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks)) run.backgroundTasks = event.tasks.map((t: { task_id?: string }) => String(t?.task_id));
      break;
    case 'assistant':
      // A request that failed outright (e.g. "Not logged in") arrives as an assistant message with `error`.
      if (event.error) run.apiError = event.error;
      if (topLevel && run.result) run.superseded = true;
      // Subagents' responses too: they are usage like any other.
      if (event.message) {
        const before = run.spent?.responses ?? 0;
        countResponse(run, event.message, content);
        if (topLevel && (run.spent?.responses ?? 0) > before) run.ownResponses = (run.ownResponses ?? 0) + 1;
      }
      for (const block of content) {
        run.activity = describeBlock(block)?.slice(0, 200) ?? run.activity;
        if (topLevel && block.type === 'tool_use' && block.id) run.openTools = [...(run.openTools ?? []), block.id];
      }
      break;
    case 'user':
      if (!topLevel) break;
      for (const block of content) if (block.type === 'tool_result') run.openTools = (run.openTools ?? []).filter((id) => id !== block.tool_use_id);
      run.boundary = !run.openTools?.length;
      break;
    case 'rate_limit_event': {
      const info = event.rate_limit_info ?? {};
      const windows = info.unifiedWindows;
      if (windows) run.usage = { fiveHour: toWindow(windows.five_hour), sevenDay: toWindow(windows.seven_day) };
      // 'allowed_warning' is ignored: its utilization is already in unifiedWindows, which Workshop's own thresholds judge.
      if (info.status === 'rejected') run.limit = { status: info.status, resetsAt: toMs(info.resetsAt) };
      // Past the plan's limits with extra usage enabled: still allowed, but now costs money.
      if (info.isUsingOverage) run.limit = { status: 'overage', resetsAt: toMs(info.resetsAt) };
      break;
    }
    case 'result': {
      const usage = event.usage ?? {};
      run.sessionId = event.session_id ?? run.sessionId;
      // A session can go on after the agent reports (a background task finishing, a ScheduleWakeup firing),
      // and those turns needn't return a result. The latest one reported stands.
      const reported = run.result?.structured;
      // `usage` counts the agent's own turns; `modelUsage` adds what the session spent besides (subagents,
      // compaction), and is what `total_cost_usd` is the price of.
      const totals = modelTotals(event.modelUsage);
      run.superseded = false;
      run.result = {
        subtype: event.subtype,
        isError: Boolean(event.is_error) && reported === undefined,
        structured: event.structured_output ?? reported,
        text: event.result,
        errors: event.errors ?? [],
        costUsd: event.total_cost_usd,
        inputTokens: totals?.inputTokens ?? inputOf(usage),
        outputTokens: totals?.outputTokens ?? usage.output_tokens,
        turns: typeof event.num_turns === 'number' ? event.num_turns : undefined,
      };
      break;
    }
  }
  return run;
}

/** True when the run stopped because the subscription (or API rate) limit was hit, so it should pause, not fail. */
export function hitUsageLimit(run: ClaudeRun): boolean {
  if (run.result?.structured !== undefined) return false; // already reported: nothing left to resume
  if (run.limit?.status === 'rejected') return true;
  if (!run.result?.isError) return false;
  return run.apiError === 'rate_limit' || run.result.errors.some((e) => /usage limit|rate limit|limit reached/i.test(e));
}
