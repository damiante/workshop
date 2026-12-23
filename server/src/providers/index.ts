import type { ApiCaps, ConnectionKind, ConnectionStatus, ConnectionView, Limits, ProviderInfo } from '../api-types.ts';
import { seal, unseal } from '../crypto.ts';
import { all, one, run } from '../db.ts';
import { publish } from '../events.ts';
import { AnthropicProvider, anthropicInfo, type AnthropicConfig, type AnthropicSecret } from './anthropic/index.ts';
import { CodexProvider, codexInfo, type CodexConfig } from './openai/index.ts';
import { DockerEnvironment, dockerInfo, type DockerConfig, type DockerSecret } from './docker/index.ts';
import { GitHubApp, githubInfo, githubIssuesInfo, type GitHubConfig, type GitHubSecret } from './github/index.ts';
import type { FoundModels, ModelProvider, TicketSource } from './types.ts';

export const PROVIDERS: ProviderInfo[] = [githubInfo, githubIssuesInfo, dockerInfo, anthropicInfo, codexInfo];

export const providerInfo = (id: string) => PROVIDERS.find((p) => p.id === id);

interface Row {
  id: number;
  kind: ConnectionKind;
  provider: string;
  name: string;
  config: string;
  secret: string | null;
  status: ConnectionStatus;
  checked_at: number | null;
  error: string | null;
  updated_at: number;
  five_hour_max: number;
  five_hour_stop: number;
  weekly_max: number;
  five_hour_auto: number;
  api_run_cap_usd: number;
  api_daily_cap_usd: number;
  paused: number;
  burndown: number;
  burndown_margin: number;
  models: string | null;
  models_checked_at: number | null;
}

export interface Connection<C = Record<string, unknown>, S = Record<string, string>> {
  id: number;
  kind: ConnectionKind;
  provider: string;
  name: string;
  config: C;
  secret: S;
  status: ConnectionStatus;
  checkedAt: number | null;
  error: string | null;
  updatedAt: number;
  /** Usage limits (percentages); only Claude subscriptions use them. */
  limits: Limits;
  /** The 5-hour start limit is worked out from the agents running; `limits.fiveHour` is then only what it goes back to. */
  fiveHourAuto: boolean;
  /** API billing limits; only connections with an API key use them. */
  apiCaps: ApiCaps;
  paused: boolean;
  /** The weekly limit follows the burndown (Claude subscriptions only), and the margin it keeps under 100%. */
  burndown: boolean;
  burndownMargin: number;
  /** The models it was found to offer; null until they have been looked up. */
  models: FoundModels | null;
  modelsCheckedAt: number | null;
}

function fromRow(row: Row): Connection {
  return {
    id: row.id,
    kind: row.kind,
    provider: row.provider,
    name: row.name,
    config: JSON.parse(row.config),
    secret: row.secret ? JSON.parse(unseal(row.secret)) : {},
    status: row.status,
    checkedAt: row.checked_at,
    error: row.error,
    updatedAt: row.updated_at,
    limits: { fiveHour: row.five_hour_max, fiveHourStop: row.five_hour_stop, weekly: row.weekly_max },
    fiveHourAuto: Boolean(row.five_hour_auto),
    apiCaps: { perRunUsd: row.api_run_cap_usd, dailyUsd: row.api_daily_cap_usd },
    paused: Boolean(row.paused),
    burndown: Boolean(row.burndown),
    burndownMargin: row.burndown_margin,
    models: row.models ? JSON.parse(row.models) : null,
    modelsCheckedAt: row.models_checked_at,
  };
}

export function getConnection<C = Record<string, unknown>, S = Record<string, string>>(id: number | null | undefined) {
  if (id === null || id === undefined) return undefined;
  const row = one<Row>('SELECT * FROM connections WHERE id = ?', id);
  return row ? (fromRow(row) as unknown as Connection<C, S>) : undefined;
}

export function listConnections(kind?: ConnectionKind): Connection[] {
  const rows = kind ? all<Row>('SELECT * FROM connections WHERE kind = ? ORDER BY position, id', kind) : all<Row>('SELECT * FROM connections ORDER BY position, id');
  return rows.map(fromRow);
}

export function toView(c: Connection): ConnectionView {
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(c.secret)) if (value) secrets[key] = `…${String(value).trim().slice(-4)}`;
  const offers = c.kind === 'model' ? { models: modelsOf(c).models().map((m) => m.label), modelsCheckedAt: c.modelsCheckedAt } : {};
  return { ...offers, id: c.id, kind: c.kind, provider: c.provider, name: c.name, config: c.config, secrets, status: c.status, checkedAt: c.checkedAt, error: c.error, paused: c.paused };
}

export function createConnection(kind: ConnectionKind, provider: string, name: string, config: object, secret: object): number {
  const now = Date.now();
  const result = run(
    // New connections go last in your order.
    'INSERT INTO connections (kind, provider, name, config, secret, created_at, updated_at, position) VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM connections))',
    kind,
    provider,
    name,
    JSON.stringify(config),
    seal(JSON.stringify(secret)),
    now,
    now,
  );
  publish('connections');
  return Number(result.lastInsertRowid);
}

/** Puts connections in the given order (first is preferred). The caller checks they're every connection of one kind. */
export function reorderConnections(ids: number[]) {
  ids.forEach((id, i) => run('UPDATE connections SET position = ? WHERE id = ?', i + 1, id));
  publish('connections');
}

/** Pauses or resumes a connection without touching its settings; updated_at stays, so its cached client does too. */
export function setConnectionPaused(id: number, paused: boolean) {
  run('UPDATE connections SET paused = ? WHERE id = ?', Number(paused), id);
  publish('connections');
}

/** Merges config; secret keys that are omitted keep their stored value. */
export function updateConnection(id: number, patch: { name?: string; config?: object; secret?: Record<string, string> }) {
  const current = getConnection(id);
  if (!current) throw new Error('Connection not found');
  const secret = { ...current.secret, ...Object.fromEntries(Object.entries(patch.secret ?? {}).filter(([, v]) => v !== '')) };
  run(
    'UPDATE connections SET name = ?, config = ?, secret = ?, updated_at = ? WHERE id = ?',
    patch.name ?? current.name,
    JSON.stringify({ ...current.config, ...patch.config }),
    seal(JSON.stringify(secret)),
    Date.now(),
    id,
  );
  // New credentials may be another account: what the old one offered says nothing about it.
  if (Object.entries(secret).some(([k, v]) => current.secret[k] !== v)) run('UPDATE connections SET models = NULL, models_checked_at = NULL WHERE id = ?', id);
  publish('connections');
}

/** Stores the models a connection was found to offer. `complete` is false when part of the look-up failed, so it is still due. */
export function setModels(id: number, models: FoundModels, complete = true) {
  run('UPDATE connections SET models = ?, models_checked_at = COALESCE(?, models_checked_at) WHERE id = ?', JSON.stringify(models), complete ? Date.now() : null, id);
  publish('connections');
}

/** With `fiveHourAuto`, the start limit is worked out from the agents running and `limits.fiveHour` is kept for when that's off. */
export function setLimits(id: number, limits: Limits, fiveHourAuto = false) {
  run('UPDATE connections SET five_hour_max = ?, five_hour_stop = ?, weekly_max = ?, five_hour_auto = ? WHERE id = ?', limits.fiveHour, limits.fiveHourStop, limits.weekly, Number(fiveHourAuto), id);
  publish('allowance');
}

export function setApiCaps(id: number, caps: ApiCaps) {
  run('UPDATE connections SET api_run_cap_usd = ?, api_daily_cap_usd = ? WHERE id = ?', caps.perRunUsd, caps.dailyUsd, id);
  publish('allowance');
}

export function setBurndown(id: number, on: boolean) {
  run('UPDATE connections SET burndown = ? WHERE id = ?', Number(on), id);
  publish('allowance');
}

export function setBurndownMargin(id: number, margin: number) {
  run('UPDATE connections SET burndown_margin = ? WHERE id = ?', margin, id);
  publish('allowance');
}

export function setConnectionStatus(id: number, status: ConnectionStatus, error: string | null = null) {
  const before = one<{ status: string; error: string | null }>('SELECT status, error FROM connections WHERE id = ?', id);
  run('UPDATE connections SET status = ?, error = ?, checked_at = ? WHERE id = ?', status, error, Date.now(), id);
  if (before?.status !== status || before?.error !== error) publish('connections');
}

const instances = new Map<number, { updatedAt: number; models: string; value: unknown }>();

function cached<T>(c: Connection, make: () => T): T {
  const hit = instances.get(c.id);
  // A model connection's settings count too, so a reused id never answers with a removed connection's list.
  const models = c.kind === 'model' ? JSON.stringify([c.models, c.config]) : '';
  if (hit && hit.updatedAt === c.updatedAt && hit.models === models) return hit.value as T;
  const value = make();
  instances.set(c.id, { updatedAt: c.updatedAt, models, value });
  return value;
}

export function environmentOf(c: Connection) {
  const cfg = c.config as unknown as DockerConfig;
  return cached(c, () =>
    new DockerEnvironment(cfg, c.secret as DockerSecret, (fingerprint) => {
      cfg.hostKey = fingerprint;
      // Persist without bumping updated_at, so this instance (now pinned) stays cached.
      // Only the key, so a newer `available` or schedule written meanwhile isn't overwritten by this cached copy.
      run("UPDATE connections SET config = json_set(config, '$.hostKey', ?) WHERE id = ?", fingerprint, c.id);
    }),
  );
}

export function githubOf(c: Connection) {
  return cached(c, () => new GitHubApp(c.config as unknown as GitHubConfig, c.secret as unknown as GitHubSecret));
}

export function vcsOf(c: Connection) {
  if (c.provider !== 'github') throw new Error(`Unsupported code host: ${c.provider}`);
  return githubOf(c);
}

export function ticketsOf(c: Connection): TicketSource {
  if (c.provider !== 'github-issues') throw new Error(`Unsupported ticket source: ${c.provider}`);
  const app = getConnection(Number((c.config as { appConnectionId?: number }).appConnectionId));
  if (!app) throw new Error(`${c.name}: its GitHub connection was removed.`);
  return githubOf(app);
}

export function modelsOf(c: Connection): ModelProvider {
  if (c.provider === 'openai') return cached(c, () => new CodexProvider(c.config as CodexConfig, c.models));
  return cached(c, () => new AnthropicProvider(c.config as AnthropicConfig, c.secret as AnthropicSecret, c.models));
}

/** A model connection with an API key: its runs can be billed to the key. */
export const hasApiKey = (c: Connection | undefined): c is Connection => Boolean(c && c.kind === 'model' && c.secret.apiKey);

/** A model connection whose runs are counted against a plan's usage: a Claude subscription token, or Codex. */
export const hasSubscription = (c: Connection | undefined): c is Connection => Boolean(c && c.kind === 'model' && (c.secret.oauthToken || c.provider === 'openai'));
