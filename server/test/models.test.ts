import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepSpec } from '../src/providers/types.ts';

// The real providers and connection rows, with a fake agent host that prints a scripted answer per subscription token.
const host = vi.hoisted(() => ({ started: [] as any[], answers: {} as Record<string, unknown> }));
vi.mock('../src/providers/docker/index.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  DockerEnvironment: class {
    ensureImage = async () => {};
    remove = async () => {};
    start = async (spec: StepSpec) => String(host.started.push(spec) - 1);
    follow = async (id: string, _skip: number, onLine: (l: { stream: 'stdout'; text: string }) => void) => {
      const answer = host.answers[host.started[Number(id)].env.CLAUDE_CODE_OAUTH_TOKEN ?? 'codex'];
      onLine({ stream: 'stdout', text: 'npm notice' });
      if (answer) onLine({ stream: 'stdout', text: JSON.stringify({ type: 'workshop_models', ...(answer as object) }) });
    };
  },
}));

const { initCrypto } = await import('../src/crypto.ts');
const { initDb, run } = await import('../src/db.ts');
const { createConnection, getConnection, modelsOf, toView, updateConnection } = await import('../src/providers/index.ts');
const { refreshDueModels, refreshModels, forgetModels } = await import('../src/scheduler/models.ts');
// @ts-expect-error a plain script that also runs inside the agent container
const { verdict } = await import('../src/providers/anthropic/claude-models.mjs');

const yes = (...ids: string[]) => ids.map((id) => ({ id, is: 'yes' }));
const ids = (id: number) => modelsOf(getConnection(id)!).models().map((m) => m.id);
const DAY = 24 * 3600_000;

describe('looking up models', () => {
  let max: number;
  let pro: number;
  beforeEach(() => {
    initCrypto('k');
    initDb(':memory:');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    host.started = [];
    createConnection('environment', 'docker', 'box', { mode: 'socket' }, {});
    max = createConnection('model', 'anthropic', 'Max', {}, { oauthToken: 'max' });
    pro = createConnection('model', 'anthropic', 'Pro', { customModels: 'my-model' }, { oauthToken: 'pro' });
    host.answers = {
      max: { models: yes('claude-haiku-5-5', 'claude-opus-5-6', 'claude-fable-5-2') },
      pro: { models: [...yes('claude-haiku-5-5', 'claude-opus-5-6'), { id: 'claude-fable-5-2', is: 'credits' }, { id: 'claude-opus-5-5', is: 'no' }] },
    };
  });
  afterEach(() => {
    [max, pro].forEach(forgetModels);
    vi.restoreAllMocks();
  });

  it('keeps a list per subscription, with the same name for a model both have', async () => {
    await refreshDueModels(Date.now());
    expect(ids(max)).toEqual(['claude-haiku-5-5', 'claude-opus-5-6', 'claude-fable-5-2']);
    expect(ids(pro)).toEqual(['claude-haiku-5-5', 'claude-opus-5-6', 'my-model']);
    expect(toView(getConnection(max)!).models).toContain('Claude Opus 5.6');
    expect(toView(getConnection(pro)!).models).toContain('Claude Opus 5.6');
  });

  it('looks again after a day, not before, and leaves paused connections alone', async () => {
    await refreshDueModels(Date.now());
    await refreshDueModels(Date.now() + DAY - 60_000);
    expect(host.started).toHaveLength(2);
    run('UPDATE connections SET paused = 1 WHERE id = ?', pro);
    host.answers.max = { models: yes('claude-haiku-5-5', 'claude-opus-6') };
    await refreshDueModels(Date.now() + DAY + 60_000);
    expect(host.started).toHaveLength(3);
    expect(ids(max)).toEqual(['claude-haiku-5-5', 'claude-opus-6']);
  });

  it("tries a model that costs extra only when you ask", async () => {
    await refreshModels(pro);
    await refreshModels(pro);
    expect(host.started.at(-1).env.SKIP_MODELS).toBe('claude-fable-5-2');
    expect(getConnection(pro)!.models!.credits).toEqual(['claude-fable-5-2']);
    await refreshModels(pro, true);
    expect(host.started.at(-1).env.SKIP_MODELS).toBe('');
  });

  it('keeps the list when a look-up fails, and tries again an hour later', async () => {
    host.answers.max = { error: 'Overloaded' };
    const { notes } = await refreshModels(max);
    expect(notes).toEqual(["Couldn't look up the subscription's models, so its list stays as it was: Overloaded"]);
    expect(ids(max)).toContain('claude-sonnet-5-5'); // the built-in list
    host.started = [];
    run('UPDATE connections SET paused = 1 WHERE id = ?', pro);
    await refreshDueModels(Date.now() + 30 * 60_000);
    expect(host.started).toHaveLength(0);
    await refreshDueModels(Date.now() + 61 * 60_000);
    expect(host.started).toHaveLength(1);
  });

  it("keeps a model's place when it couldn't be told this time", async () => {
    await refreshModels(max);
    host.answers.max = { models: [...yes('claude-haiku-5-5'), { id: 'claude-opus-5-6', is: 'unknown' }, { id: 'claude-sonnet-5-6', is: 'unknown' }] };
    await refreshModels(max);
    expect(ids(max)).toEqual(['claude-haiku-5-5', 'claude-opus-5-6']);
  });

  it('forgets the list when the token changes, since it may be another account', async () => {
    await refreshModels(max);
    updateConnection(max, { name: 'Renamed' });
    expect(getConnection(max)!.models).not.toBeNull();
    updateConnection(max, { secret: { oauthToken: 'other' } });
    expect(getConnection(max)!.models).toBeNull();
  });

  it("keeps an API key's models apart from the subscription's on the same connection", async () => {
    const both = createConnection('model', 'anthropic', 'Both', {}, { oauthToken: 'pro', apiKey: 'sk' });
    const provider = modelsOf(getConnection(both)!);
    vi.spyOn(provider, 'apiModels').mockResolvedValue([{ id: 'claude-fable-5-2', label: 'Claude Fable 5.2' }]);
    await refreshModels(both);
    const now = modelsOf(getConnection(both)!);
    expect(now.models('api').map((m) => m.id)).toEqual(['claude-fable-5-2']);
    expect(now.models('subscription').map((m) => m.id)).toEqual(['claude-haiku-5-5', 'claude-opus-5-6']);
    expect(now.models()).toHaveLength(3);
  });

  it('stays due when only half of a look-up worked', async () => {
    const both = createConnection('model', 'anthropic', 'Both', {}, { oauthToken: 'broken', apiKey: 'sk' });
    vi.spyOn(modelsOf(getConnection(both)!), 'apiModels').mockResolvedValue([{ id: 'claude-opus-5-6', label: 'Claude Opus 5.6' }]);
    await refreshModels(both);
    expect(getConnection(both)).toMatchObject({ models: { api: [{ id: 'claude-opus-5-6' }] }, modelsCheckedAt: null });
    expect(modelsOf(getConnection(both)!).models('api')).toHaveLength(1);
    forgetModels(both);
  });

  it("reads a Codex plan's own list", async () => {
    const codex = createConnection('model', 'openai', 'Codex', {}, {});
    host.answers.codex = { models: [{ id: 'gpt-7-astra', is: 'yes', label: 'GPT-7-Astra' }] };
    await refreshModels(codex);
    expect(modelsOf(getConnection(codex)!).models()).toContainEqual({ id: 'gpt-7-astra', label: 'GPT-7-Astra' });
    expect(host.started[0].mounts).toEqual([{ volume: 'workshop-codex-home', target: '/codex' }]);
  });
});

// Shapes as Claude Code 2.1.296 printed them against a stand-in API.
describe("one model's answer", () => {
  const ok = (model: string) => [{ type: 'assistant', message: { model } }, { type: 'result', subtype: 'success', is_error: false, result: 'OK' }];
  const failed = (error: string, result = '') => [{ type: 'assistant', error, message: { model: '<synthetic>' } }, { type: 'result', subtype: 'success', is_error: true, result }];
  const limit = (info: object) => ({ type: 'rate_limit_event', rate_limit_info: info });
  const of = (events: object[]) => verdict('claude-fable-5-2', events).is;

  it('counts a model that answered as part of the plan', () => {
    expect(of(ok('claude-fable-5-2'))).toBe('yes');
    expect(of(ok('claude-fable-5-2-20261101'))).toBe('yes');
  });
  it("doesn't count another model answering in its place", () => expect(of(ok('claude-opus-5-6'))).toBe('no'));
  it('tells extra usage from a window of the plan that is used up', () => {
    expect(of([limit({ isUsingOverage: true, rateLimitType: 'overage' }), ...ok('claude-fable-5-2')])).toBe('credits');
    expect(of([limit({ isUsingOverage: true, rateLimitType: 'seven_day_opus' }), ...ok('claude-fable-5-2')])).toBe('unknown');
  });
  it('tells a refusal from a passing problem', () => {
    expect(of(failed('model_not_found'))).toBe('no');
    expect(of(failed('rate_limit', 'Fable 5.2 requires usage credits.'))).toBe('no');
    expect(of(failed('rate_limit', "You've hit your limit"))).toBe('unknown');
    expect(of(failed('overloaded'))).toBe('unknown');
    expect(of([])).toBe('unknown');
  });
});
