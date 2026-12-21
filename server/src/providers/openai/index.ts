import fs from 'node:fs';
import type { AgentName, Billing, ProviderInfo } from '../../api-types.ts';
import type { FoundModels, ModelInfo, ModelProvider, StepOverride } from '../types.ts';

/**
 * Codex on a ChatGPT plan, as a side lane: a few agents at a time, for the roles the connection names, whenever
 * it has room. The plan's sign-in is a file Codex rewrites as its tokens refresh, so copies of it go stale; it
 * lives in one Docker volume on the agent host that every Codex run mounts, and they share it under Codex's own lock.
 * Codex itself is installed into that volume the first time, so the agent images stay as they are.
 *
 * A run it takes uses the Codex model of the same class as the agent's own: Haiku's, Sonnet's, or Opus's and Fable's.
 */
export interface CodexConfig {
  /** The Docker volume on the agent host that holds the sign-in (`codex login` with CODEX_HOME there). */
  volume?: string;
  /** The model for each class of the agent's own model. */
  small?: string;
  standard?: string;
  large?: string;
  /** Reasoning effort when the agent sets none Codex knows. */
  effort?: string;
  /** Comma-separated agent names it takes work from. */
  roles?: string;
  /** How many agents it runs at once (1 to 8). */
  slots?: string;
  /** API list prices that replace or add to the built-in ones: `model=input/cached/output` per million tokens, comma-separated. */
  prices?: string;
  /** Comma-separated extra model IDs for the model list. */
  customModels?: string;
}

export const CODEX_VERSION = '0.172.0';
const DEFAULT_VOLUME = 'workshop-codex-home';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const ROLES: AgentName[] = ['classifier', 'design', 'design-review', 'implement', 'build', 'code-review', 'merge'];
/** Every agent, unless the connection names some. */
const DEFAULT_ROLES = ROLES.join(', ');

type ModelClass = 'small' | 'standard' | 'large';
const DEFAULT_CLASS: Record<ModelClass, string> = { small: 'gpt-6-luna', standard: 'gpt-6.2-sol', large: 'gpt-6.2-astra' };

/**
 * The plan's models, with API list prices in US dollars per million tokens (input, cached input, output) as price
 * trackers gave them in November 2026. They only price what a run would have cost; the plan charges nothing per run.
 */
export const KNOWN_MODELS: (ModelInfo & { price: [number, number, number] })[] = [
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra (most capable)', price: [10, 1, 50] },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol (go-to)', price: [2, 0.2, 10] },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra (efficient)', price: [1, 0.05, 5] },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna (fast, easier tasks)', price: [0.1, 0.01, 0.5] },
];

/** The class of a model by its name: Haiku is small, Opus and Fable are large, anything else is standard. */
export function classOf(model: string | null | undefined): ModelClass {
  const id = (model ?? '').toLowerCase();
  if (/haiku|luna/.test(id)) return 'small';
  if (/opus|fable|astra/.test(id)) return 'large';
  return 'standard';
}

export const codexInfo: ProviderInfo = {
  id: 'openai',
  kind: 'model',
  name: 'Codex',
  description:
    "Runs agents with Codex on your ChatGPT plan, beside your Claude agents: it takes the roles you name whenever it has room, on the Codex model of the same class as the agent's own.",
  fields: [
    {
      key: 'volume',
      label: 'Sign-in volume',
      type: 'text',
      placeholder: DEFAULT_VOLUME,
      help: `A Docker volume on the agent host that holds the Codex sign-in. Create it by running "codex login --device-auth" in a container with the volume mounted at /codex and CODEX_HOME=/codex.`,
    },
    { key: 'roles', label: 'Only these agents', type: 'text', placeholder: 'All agents', help: `Optional. Leave empty and Codex takes any agent's run when it is its turn in your order. To hold it to some, name them, comma-separated: ${ROLES.join(', ')}.` },
    { key: 'slots', label: 'Agents at once', type: 'text', placeholder: '1', help: 'Each still takes a slot on the agent host. They share the one sign-in, as agents in the Codex app do.' },
    { key: 'large', label: 'In place of Opus and Fable', type: 'text', placeholder: DEFAULT_CLASS.large },
    { key: 'standard', label: 'In place of Sonnet', type: 'text', placeholder: DEFAULT_CLASS.standard },
    { key: 'small', label: 'In place of Haiku', type: 'text', placeholder: DEFAULT_CLASS.small },
    { key: 'effort', label: 'Reasoning effort', type: 'text', placeholder: 'high', help: `Used when the agent's own effort isn't one of ${EFFORTS.join(', ')}.` },
    {
      key: 'prices',
      label: 'List prices',
      type: 'text',
      placeholder: 'gpt-6.2-sol=2/0.2/10',
      help: 'Optional. Codex reports tokens but no cost, so Workshop works out what each run would cost at API list prices, as it shows for Claude. Replace or add a price as model=input/cached/output in dollars per million tokens, comma-separated.',
    },
    { key: 'customModels', label: 'Extra model IDs', type: 'text', placeholder: 'gpt-6.1-sol', help: 'Optional, comma-separated. Added to the model list.' },
  ],
};

const ADAPTER = fs.readFileSync(new URL('./codex-run.mjs', import.meta.url), 'utf8');

const list = (s: string | undefined) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

export class CodexProvider implements ModelProvider {
  private cfg: CodexConfig;

  private found: FoundModels | null;

  constructor(cfg: CodexConfig, found: FoundModels | null = null) {
    this.found = found;
    this.cfg = cfg;
  }

  /** How many agents it runs at once. They share the one sign-in file in the volume, as agents in the Codex app do. */
  limit(): number {
    const n = Math.floor(Number(this.cfg.slots));
    return n >= 1 ? Math.min(n, 8) : 1;
  }

  /** The Codex model that stands in for an agent's own: the one set for that model's class. */
  model(own?: string | null): string {
    const cls = classOf(own);
    return this.cfg[cls]?.trim() || DEFAULT_CLASS[cls];
  }

  models(): ModelInfo[] {
    const ids = [...new Set([...(['large', 'standard', 'small'] as const).map((c) => this.cfg[c]?.trim() || DEFAULT_CLASS[c]), ...list(this.cfg.customModels)])];
    const offered = this.found?.subscription ?? KNOWN_MODELS;
    // The built-in names say what a model is for, so they win over Codex's own.
    const name = (id: string) => KNOWN_MODELS.find((m) => m.id === id)?.label ?? offered.find((m) => m.id === id)?.label ?? id;
    return [...new Set([...offered.map((m) => m.id), ...ids])].map((id) => ({ id, label: name(id) }));
  }

  billing(): Billing[] {
    return ['subscription'];
  }

  /** The agents whose runs it takes when it has room. */
  roles(): AgentName[] {
    const named = list(this.cfg.roles?.trim() || DEFAULT_ROLES);
    return ROLES.filter((r) => named.includes(r));
  }

  /** List prices by model: the built-in ones, then the connection's own. */
  prices(): Record<string, [number, number, number]> {
    const out: Record<string, [number, number, number]> = Object.fromEntries(KNOWN_MODELS.map((m) => [m.id, m.price]));
    for (const entry of list(this.cfg.prices)) {
      const [id, rates] = entry.split('=').map((x) => x.trim());
      const nums = (rates ?? '').split('/').map(Number);
      if (id && nums.length === 3 && nums.every((n) => Number.isFinite(n) && n >= 0)) out[id] = nums as [number, number, number];
    }
    return out;
  }

  launchEnv(): Record<string, string> {
    const effort = this.cfg.effort?.trim() || 'high';
    return {
      CODEX_HOME: '/codex',
      CODEX_BIN: '/codex/cli/node_modules/.bin/codex',
      CODEX_EFFORT: EFFORTS.includes(effort) ? effort : 'high',
      CODEX_EFFORTS: EFFORTS.join(','),
      CODEX_PRICES: JSON.stringify(this.prices()),
    };
  }

  modelsStep(): StepOverride {
    return this.step('models');
  }

  /** The agent image's entrypoint only knows Claude Code, so a Codex step brings its own. */
  step(kind: 'run' | 'probe' | 'models' | 'ask'): StepOverride {
    const install = `[ -x "$CODEX_BIN" ] || npm install --silent --no-audit --no-fund --prefix /codex/cli @openai/codex@${CODEX_VERSION} >&2`;
    const go = kind === 'run' ? 'cd /work/repo && exec node /tmp/codex-run.mjs' : `cd /tmp && exec node /tmp/codex-run.mjs ${kind}`;
    return {
      entrypoint: ['bash', '-c'],
      // The adapter is passed in the environment: a probe has no volume to put a file on.
      cmd: [`set -e; printf '%s' "$CODEX_ADAPTER" > /tmp/codex-run.mjs; unset CODEX_ADAPTER; ${install}; ${go}`],
      env: { CODEX_ADAPTER: ADAPTER },
      mounts: [{ volume: this.cfg.volume?.trim() || DEFAULT_VOLUME, target: '/codex' }],
    };
  }

  /** One Codex turn that may only read, on the model set in place of Haiku. */
  ask(_billing: Billing, system: string, prompt: string): StepOverride {
    const step = this.step('ask');
    return { ...step, env: { ...this.launchEnv(), ...step.env, MODEL: this.cfg.small?.trim() || DEFAULT_CLASS.small, SYSTEM: system, PROMPT: prompt } };
  }
}
