import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, onTestFinished, describe, expect, it, vi } from 'vitest';
import { checkPromptDefaults, seedAgents } from '../src/agents.ts';
import { raiseAlert } from '../src/alerts.ts';
import { createApp } from '../src/app.ts';
import { initCrypto, totp } from '../src/crypto.ts';
import { DatabaseSync } from 'node:sqlite';
import { all, initDb, MIGRATIONS, one, run } from '../src/db.ts';
import { mediaDir } from '../src/media.ts';
import { createConnection, getConnection } from '../src/providers/index.ts';
import { publish } from '../src/events.ts';
import { appendLog, readLog } from '../src/runs.ts';
import { getSettings, saveSettings } from '../src/settings.ts';
import { getTicket, setLinks } from '../src/tickets.ts';
import { apiRouter, waitingSummary } from '../src/http/api.ts';
import { OPENAPI } from '../src/http/openapi.ts';
import { issueRunToken, revokeRunToken, sweepExpiredTokens } from '../src/http/tokens.ts';

// The ticket source is faked, so label edits can be recorded or made to fail, and the code host's branch rules.
const fakeTickets = vi.hoisted(() => ({ setLabels: null as any, createTicket: null as any, ensureLabels: null as any }));
const fakeVcs = vi.hoisted(() => ({ mergeRules: null as any, contributors: null as any, findUser: null as any, listPullRequests: null as any, pullRequest: null as any }));
const started = vi.hoisted(() => [] as string[]);
vi.mock('../src/batches.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), startLoad: (id: string) => (started.push(id), Promise.resolve()) }));
vi.mock('../src/providers/index.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ticketsOf: () => fakeTickets,
  vcsOf: () => fakeVcs,
}));

// Counts priority graph builds: each one runs implicitPriority once.
const graphBuilds = vi.hoisted(() => ({ count: 0 }));
vi.mock('../src/scheduler/gates.ts', async (importOriginal) => {
  const gates = await importOriginal<typeof import('../src/scheduler/gates.ts')>();
  return { ...gates, implicitPriority: (...args: Parameters<typeof gates.implicitPriority>) => (graphBuilds.count++, gates.implicitPriority(...args)) };
});

const PASSWORD = 'correct horse battery'; // see vitest.config.ts
const app = (() => {
  initCrypto('test-secret-key');
  initDb(':memory:');
  seedAgents();
  return createApp();
})();

let cookie = '';
const code = (secret: string) => totp(secret, Math.floor(Date.now() / 30_000));

describe('sign-in', () => {
  it('protects the API', async () => {
    expect((await request(app).get('/api/overview')).status).toBe(401);
  });

  it('enrols an authenticator on first sign-in, then issues a session', async () => {
    expect((await request(app).post('/api/auth/login').send({ password: 'nope' })).status).toBe(401);
    const first = await request(app).post('/api/auth/login').send({ password: PASSWORD });
    expect(first.body.enroll.uri).toMatch(/^otpauth:\/\/totp\/Workshop\?secret=/);
    const secret = first.body.enroll.secret;
    // The same pending secret is offered until enrolment completes, so a reload doesn't invalidate a scan.
    expect((await request(app).post('/api/auth/login').send({ password: PASSWORD })).body.enroll.secret).toBe(secret);

    const done = await request(app).post('/api/auth/login').send({ password: PASSWORD, code: code(secret) });
    expect(done.body).toEqual({ ok: true });
    cookie = done.headers['set-cookie'][0].split(';')[0];
    expect(done.headers['set-cookie'][0]).toMatch(/HttpOnly; SameSite=Lax/);

    // The code just used can't be replayed.
    expect((await request(app).post('/api/auth/login').send({ password: PASSWORD, code: code(secret) })).status).toBe(401);
    expect((await request(app).get('/api/auth/state').set('cookie', cookie)).body).toMatchObject({ authenticated: true, enrolled: true });
  });
});

describe('authenticated API', () => {
  it('starts paused with nothing queued', async () => {
    const res = await request(app).get('/api/overview').set('cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ mode: 'paused', queue: [], queueWaiting: [], running: [], hosts: [] });
  });

  // Regression: the overview showed only the first 8 queued tickets, all dependency holds, which hid that every
  // other ticket was waiting on a failing usage check.
  it("summarises why the whole queue waits, not only the rows the overview shows", () => {
    const queue = [
      ...Array.from({ length: 8 }, (_, i) => ({ blockedBy: `Depends on #${i + 1}` })),
      ...Array.from({ length: 20 }, () => ({ blockedBy: 'Checking allowance' })),
      { blockedBy: null },
    ];
    expect(waitingSummary(queue)).toEqual([
      { reason: 'Checking allowance', count: 20 },
      { reason: 'Depends on other tickets', count: 8 },
      { reason: null, count: 1 },
    ]);
  });

  it('validates settings', async () => {
    const bad = await request(app).put('/api/settings').set('cookie', cookie).send({ timezone: 'Mars/Olympus' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/isn't a time zone/);
    const scheduled = await request(app).put('/api/settings').set('cookie', cookie).send({ mode: 'scheduled' });
    expect(scheduled.status).toBe(400);
    expect(scheduled.body.error).toBe('Unknown operation mode.');
    const hours = await request(app).put('/api/settings').set('cookie', cookie).send({ start: '22:00' });
    expect(hours.status).toBe(400);
    expect(hours.body.error).toBe('Operating hours are set per agent host now: PUT /api/hosts/:id/schedule.');
    const ok = await request(app).put('/api/settings').set('cookie', cookie).send({ mode: 'always', authors: ['@Damiante'] });
    expect(ok.body).toMatchObject({ mode: 'always', authors: ['Damiante'] });
    const got = (await request(app).get('/api/settings').set('cookie', cookie)).body;
    for (const key of ['days', 'start', 'end']) expect(got).not.toHaveProperty(key);
  });

  it('validates and saves the ticket order', async () => {
    const bad = await request(app).put('/api/settings').set('cookie', cookie).send({ ticketOrder: 'random' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('Unknown ticket order.');
    const ok = await request(app).put('/api/settings').set('cookie', cookie).send({ ticketOrder: 'created-desc' });
    expect(ok.body.ticketOrder).toBe('created-desc');
    expect((await request(app).get('/api/settings').set('cookie', cookie)).body.ticketOrder).toBe('created-desc');
  });

  it('validates and saves the alert limit for opened tickets', async () => {
    expect((await request(app).get('/api/settings').set('cookie', cookie)).body.raiseAlertPerHour).toBe(10);
    for (const bad of [0, 2.5, 'many']) {
      const res = await request(app).put('/api/settings').set('cookie', cookie).send({ raiseAlertPerHour: bad });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Alert limit for opened tickets must be a whole number from 1 to 1000.');
    }
    const ok = await request(app).put('/api/settings').set('cookie', cookie).send({ raiseAlertPerHour: 25 });
    expect(ok.body.raiseAlertPerHour).toBe(25);
    expect((await request(app).get('/api/settings').set('cookie', cookie)).body.raiseAlertPerHour).toBe(25);
    expect(ok.body.splitTickets).toBe(true);
    expect((await request(app).put('/api/settings').set('cookie', cookie).send({ splitTickets: 'no' })).status).toBe(400);
    expect((await request(app).put('/api/settings').set('cookie', cookie).send({ splitTickets: false })).body.splitTickets).toBe(false);
    expect(ok.body.summaries).toBe(false);
    expect((await request(app).put('/api/settings').set('cookie', cookie).send({ summaries: 'yes' })).status).toBe(400);
    expect((await request(app).put('/api/settings').set('cookie', cookie).send({ summaries: true })).body.summaries).toBe(true);
  });

  it('treats a prompt equal to the default as not customised', async () => {
    const agents = (await request(app).get('/api/agents').set('cookie', cookie)).body;
    const classifier = agents.find((a: { name: string }) => a.name === 'classifier');
    const custom = await request(app).put('/api/agents/classifier').set('cookie', cookie).send({ prompt: 'Be brief.' });
    expect(custom.body).toMatchObject({ prompt: 'Be brief.', customised: true });
    const reset = await request(app).put('/api/agents/classifier').set('cookie', cookie).send({ prompt: classifier.defaultPrompt });
    expect(reset.body.customised).toBe(false);
  });

  it('lists the Build agent, with the budget in its instructions, and lets you edit it (#231)', async () => {
    const find = async () => (await request(app).get('/api/agents').set('cookie', cookie)).body.find((x: { name: string }) => x.name === 'build');
    const build = await find();
    expect(build).toMatchObject({ label: 'Build', maxTurns: 300, timeoutMin: 180 });
    expect(build.protocol).toContain('## Budget');
    expect(build.protocol).toContain('300 turns');
    expect(build.defaultPrompt).toContain('design doc');
    expect(build.defaultPrompt).toContain('the path given in the task');
    const saved = one<{ model: string | null; prompt: string | null; max_turns: number }>("SELECT model, prompt, max_turns FROM agent_classes WHERE name = 'build'")!;
    try {
      const res = await request(app).put('/api/agents/build').set('cookie', cookie).send({ model: 'claude-opus-5-5', maxTurns: 250, prompt: 'Be brief.' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ model: 'claude-opus-5-5', maxTurns: 250, prompt: 'Be brief.' });
      expect(one<{ max_turns: number }>("SELECT max_turns FROM agent_classes WHERE name = 'build'")!.max_turns).toBe(250);
    } finally {
      run("UPDATE agent_classes SET model = ?, prompt = ?, max_turns = ? WHERE name = 'build'", saved.model, saved.prompt, saved.max_turns);
    }
  });

  it('flags a customised prompt whose default has changed since it was saved', async () => {
    const base = () => one<{ prompt_base: string | null }>("SELECT prompt_base FROM agent_classes WHERE name = 'classifier'")!.prompt_base;
    const view = async () => (await request(app).get('/api/agents').set('cookie', cookie)).body.find((a: { name: string }) => a.name === 'classifier');
    const flag = () => run("UPDATE agent_classes SET prompt_base = 'Old default.' WHERE name = 'classifier'");

    const saved = await request(app).put('/api/agents/classifier').set('cookie', cookie).send({ prompt: 'Be brief.' });
    const { defaultPrompt } = saved.body;
    expect(base()).toBe(defaultPrompt);
    expect(saved.body).toMatchObject({ customised: true, defaultBefore: null, defaultUnknown: false });

    flag();
    expect(await view()).toMatchObject({ defaultBefore: 'Old default.', defaultUnknown: false });

    // A save that only changes the model keeps the flag; editing the prompt clears it.
    await request(app).put('/api/agents/classifier').set('cookie', cookie).send({ model: 'claude-haiku-5-5', prompt: 'Be brief.' });
    expect((await view()).defaultBefore).toBe('Old default.');
    await request(app).put('/api/agents/classifier').set('cookie', cookie).send({ prompt: 'Be very brief.' });
    expect((await view()).defaultBefore).toBe(null);
    expect(base()).toBe(defaultPrompt);

    // Dismissing records today's default and keeps the prompt.
    flag();
    const accepted = await request(app).post('/api/agents/classifier/accept-default').set('cookie', cookie);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ prompt: 'Be very brief.', customised: true, defaultBefore: null });

    // Resetting to the default clears it.
    flag();
    const reset = await request(app).put('/api/agents/classifier').set('cookie', cookie).send({ prompt: defaultPrompt });
    expect(reset.body).toMatchObject({ customised: false, defaultBefore: null, defaultUnknown: false });
    expect(base()).toBe(null);
  });

  it("notes prompts customised before Workshop kept their base, without flagging them", async () => {
    run("UPDATE agent_classes SET prompt = 'Legacy.', prompt_base = NULL WHERE name = 'merge'");
    const merge = async () => (await request(app).get('/api/agents').set('cookie', cookie)).body.find((a: { name: string }) => a.name === 'merge');
    expect(await merge()).toMatchObject({ customised: true, defaultBefore: null, defaultUnknown: true });
    checkPromptDefaults();
    expect(one("SELECT id FROM alerts WHERE kind = 'prompt-default' AND ref = 'merge'")).toBeUndefined();
    await request(app).post('/api/agents/merge/accept-default').set('cookie', cookie);
    expect(await merge()).toMatchObject({ prompt: 'Legacy.', defaultBefore: null, defaultUnknown: false });
    run("UPDATE agent_classes SET prompt = NULL, prompt_base = NULL WHERE name = 'merge'");
  });

  it('raises one alert per default change', async () => {
    const open = () => all<{ id: number }>("SELECT id FROM alerts WHERE kind = 'prompt-default' AND ref = 'design' AND ack_at IS NULL");
    run("UPDATE agent_classes SET prompt = 'Mine.', prompt_base = 'Old default.', prompt_alerted = NULL WHERE name = 'design'");
    checkPromptDefaults();
    checkPromptDefaults();
    expect(open()).toHaveLength(1);
    run("UPDATE alerts SET ack_at = 1 WHERE kind = 'prompt-default' AND ref = 'design'");
    checkPromptDefaults();
    expect(open()).toHaveLength(0);

    // A later default change alerts again; dismissing acknowledges it.
    run("UPDATE agent_classes SET prompt_alerted = 'older' WHERE name = 'design'");
    checkPromptDefaults();
    expect(open()).toHaveLength(1);
    await request(app).post('/api/agents/design/accept-default').set('cookie', cookie);
    expect(open()).toHaveLength(0);
    run("UPDATE agent_classes SET prompt = NULL, prompt_base = NULL, prompt_alerted = NULL WHERE name = 'design'");
  });

  describe('instructions per pipeline shape (#254)', () => {
    const agent = async (name: string) => (await request(app).get('/api/agents').set('cookie', cookie)).body.find((a: { name: string }) => a.name === name);
    const put = (name: string, body: object) => request(app).put(`/api/agents/${name}`).set('cookie', cookie).send(body);
    const accept = (name: string, body?: object) => request(app).post(`/api/agents/${name}/accept-default`).set('cookie', cookie).send(body);
    const stored = one<Record<string, null>>("SELECT * FROM agent_classes WHERE name = 'classifier'");
    afterAll(() => {
      run("UPDATE agent_classes SET prompt = NULL, prompt_base = NULL, prompt_alerted = NULL, build_prompt = NULL, build_prompt_base = NULL, build_prompt_alerted = NULL WHERE name = 'classifier'");
      run("UPDATE agent_classes SET model = ? WHERE name = 'classifier'", stored?.model ?? null);
      run("DELETE FROM alerts WHERE kind = 'prompt-default'");
    });

    it('says which shapes run each agent, with a build profile only for the shared ones', async () => {
      expect(await agent('classifier')).toMatchObject({ shapes: ['staged', 'build'], build: { customised: false } });
      const { description, defaultPrompt, build } = await agent('classifier');
      expect(build.description).not.toBe(description);
      expect(build.defaultPrompt).not.toBe(defaultPrompt);
      expect(await agent('design')).toMatchObject({ shapes: ['staged'], build: null });
      expect(await agent('build')).toMatchObject({ shapes: ['build'], build: null });
      expect(await agent('task')).toMatchObject({ shapes: [], build: null });
    });

    it('saves and resets one shape without touching the other, and shares the other settings', async () => {
      await put('classifier', { prompt: 'Staged one.', shape: 'staged' });
      const saved = (await put('classifier', { prompt: 'Build one.', model: 'claude-opus-5-5', shape: 'build' })).body;
      expect(saved).toMatchObject({ prompt: 'Staged one.', customised: true, model: 'claude-opus-5-5', build: { prompt: 'Build one.', customised: true, defaultBefore: null, defaultUnknown: false } });
      // Without a shape, it's the agent's own prompt.
      expect((await put('classifier', { prompt: 'Staged two.' })).body).toMatchObject({ prompt: 'Staged two.', build: { prompt: 'Build one.' } });
      const reset = (await put('classifier', { prompt: saved.build.defaultPrompt, shape: 'build' })).body;
      expect(reset).toMatchObject({ prompt: 'Staged two.', customised: true, build: { customised: false } });
      // The staged default is a customisation in the build shape.
      expect((await put('classifier', { prompt: saved.defaultPrompt, shape: 'build' })).body.build.customised).toBe(true);
    });

    it('flags, alerts and dismisses a changed default for one shape', async () => {
      const open = () => all<{ ref: string; message: string }>("SELECT ref, message FROM alerts WHERE kind = 'prompt-default' AND ack_at IS NULL AND ref LIKE 'classifier%'");
      await put('classifier', { prompt: 'Staged one.' });
      await put('classifier', { prompt: 'Build one.', shape: 'build' });
      run("UPDATE agent_classes SET build_prompt_base = 'Old default.' WHERE name = 'classifier'");
      checkPromptDefaults();
      checkPromptDefaults();
      expect(open()).toEqual([{ ref: 'classifier:build', message: expect.stringContaining('Classifier in the Build pipeline shape') }]);
      expect(await agent('classifier')).toMatchObject({ defaultBefore: null, build: { defaultBefore: 'Old default.' } });
      await accept('classifier');
      expect(open()).toHaveLength(1);
      expect((await accept('classifier', { shape: 'build' })).body.build).toMatchObject({ prompt: 'Build one.', defaultBefore: null });
      expect(open()).toHaveLength(0);
    });

    it("refuses a shape the agent isn't part of", async () => {
      const wrong = await put('design', { prompt: 'x', shape: 'build' });
      expect(wrong.status).toBe(400);
      expect(wrong.body.error).toBe('Shape must be staged for this agent.');
      expect((await put('classifier', { shape: 'tasks' })).body.error).toBe('Shape must be staged or build for this agent.');
      expect((await accept('task', { shape: 'staged' })).status).toBe(400);
      expect((await agent('design')).customised).toBe(false);
      expect((await put('build', { prompt: 'Mine.', shape: 'build' })).body).toMatchObject({ prompt: 'Mine.', customised: true });
      expect((await put('build', { prompt: '', shape: 'build' })).body.customised).toBe(false);
    });
  });

  it('refuses to accept the default for an unknown agent', async () => {
    const res = await request(app).post('/api/agents/nobody/accept-default').set('cookie', cookie);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Unknown agent.');
  });

  describe('what an agent was reviewed for (#227)', () => {
    const agent = async (name = 'code-review') => (await request(app).get('/api/agents').set('cookie', cookie)).body.find((a: { name: string }) => a.name === name);

    it('has nothing recorded on a fresh agent', async () => {
      expect(await agent()).toMatchObject({ reviewedModel: null, reviewedClaudeCode: null, claudeCode: null, drift: [] });
    });

    it('flags a configured model that differs from the reviewed one', async () => {
      run("UPDATE agent_classes SET model = 'claude-opus-5-5', reviewed_model = 'claude-sonnet-5-5', reviewed_cc_version = '2.1.1' WHERE name = 'code-review'");
      expect(await agent()).toMatchObject({ reviewedModel: 'claude-sonnet-5-5', reviewedClaudeCode: '2.1.1', drift: ['model'] });
    });

    it("marks the configured model and the latest run's version as reviewed", async () => {
      run('PRAGMA foreign_keys = OFF');
      run("INSERT INTO runs (id, ticket_id, repo_id, agent, mode, attempt, model, billing, status, started_at, cc_version) VALUES ('drift-run', 999999, 1, 'code-review', 'normal', 1, 'm', 'subscription', 'succeeded', 1, '2.2.0')");
      run('PRAGMA foreign_keys = ON');
      raiseAlert('warning', 'agent-drift', 'Drifted.', 'code-review');
      expect(await agent()).toMatchObject({ claudeCode: '2.2.0', drift: ['model', 'claudeCode'] });
      const res = await request(app).post('/api/agents/code-review/mark-reviewed').set('cookie', cookie);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ reviewedModel: 'claude-opus-5-5', reviewedClaudeCode: '2.2.0', drift: [] });
      expect(one("SELECT id FROM alerts WHERE kind = 'agent-drift' AND ack_at IS NULL")).toBeUndefined();
      run("DELETE FROM runs WHERE id = 'drift-run'");
    });

    it('refuses to mark an unknown agent', async () => {
      const res = await request(app).post('/api/agents/nobody/mark-reviewed').set('cookie', cookie);
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Unknown agent.');
    });
  });

  it('refuses cross-site writes', async () => {
    const res = await request(app).put('/api/settings').set('cookie', cookie).set('origin', 'https://evil.example').send({ mode: 'always' });
    expect(res.status).toBe(403);
  });

  it('validates connection forms against the provider fields', async () => {
    const res = await request(app).post('/api/connections').set('cookie', cookie).send({ provider: 'docker', values: { mode: 'ssh', host: 'box' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/SSH user is required/);
  });
});

describe('API tokens', () => {
  let write = '';
  let read = '';
  let writeId = 0;
  const create = (body: object) => request(app).post('/api/tokens').set('cookie', cookie).send(body);

  it('shows a new token once and never lists it', async () => {
    const made = await create({ name: ' Home ', scope: 'write' });
    expect(made.status).toBe(201);
    expect(made.body.token).toMatch(/^wks_/);
    expect(made.body.view).toMatchObject({ name: 'Home', scope: 'write', lastUsedAt: null });
    write = made.body.token;
    writeId = made.body.view.id;
    read = (await create({ name: 'Dash', scope: 'read' })).body.token;
    const list = await request(app).get('/api/tokens').set('cookie', cookie);
    expect(list.body.map((t: { name: string }) => t.name)).toEqual(['Dash', 'Home']);
    expect(JSON.stringify(list.body)).not.toContain(write);
  });

  it('validates name and scope', async () => {
    expect((await create({ name: '', scope: 'read' })).status).toBe(400);
    expect((await create({ name: 'x'.repeat(61), scope: 'read' })).status).toBe(400);
    const bad = await create({ name: 'ok', scope: 'admin' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('Scope must be read or write.');
  });

  it('lets a write token use the API and records its use', async () => {
    expect((await request(app).get('/api/overview').set('authorization', `Bearer ${write}`)).status).toBe(200);
    const put = await request(app).put('/api/settings').set('authorization', `Bearer ${write}`).send({ mode: 'always' });
    expect(put.body.mode).toBe('always');
    expect(one<{ last_used_at: number }>('SELECT last_used_at FROM api_tokens WHERE id = ?', writeId)?.last_used_at).toBeGreaterThan(0);
  });

  it('keeps a read token to GET', async () => {
    const put = await request(app).put('/api/settings').set('authorization', `Bearer ${read}`).send({ mode: 'paused' });
    expect(put.status).toBe(403);
    expect(put.body.error).toBe('This API token is read-only.');
    expect((await request(app).get('/api/usage').set('authorization', `Bearer ${read}`)).status).toBe(200);
    expect((await request(app).get('/api/usage/lifetime').set('authorization', `Bearer ${read}`)).status).toBe(200);
    const history = await request(app).get('/api/usage/history').set('authorization', `Bearer ${read}`);
    expect(history.status).toBe(200);
    expect(history.body).toMatchObject({ range: '30d', bucket: 'day' });
    expect(history.body.buckets).toHaveLength(30);
  });

  it('answers an unknown token with JSON 401, not a redirect', async () => {
    const res = await request(app).get('/api/overview').set('accept', 'text/html').set('authorization', 'Bearer wks_nope');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('That API token is wrong or was revoked.');
  });

  it("can't reach connections or tokens, which still work with the session", async () => {
    const auth = { authorization: `Bearer ${write}` };
    for (const res of [
      await request(app).get('/api/connections').set(auth),
      await request(app).post('/api/tokens').set(auth).send({ name: 'x', scope: 'read' }),
      await request(app).delete(`/api/tokens/${writeId}`).set(auth),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/can't manage connections or tokens/);
    }
    expect((await request(app).get('/api/connections').set('cookie', cookie)).status).toBe(200);
  });

  it('stops a revoked token and 404s an unknown id', async () => {
    expect((await request(app).delete(`/api/tokens/${writeId}`).set('cookie', cookie)).status).toBe(200);
    expect((await request(app).get('/api/overview').set('authorization', `Bearer ${write}`)).status).toBe(401);
    expect((await request(app).delete(`/api/tokens/${writeId}`).set('cookie', cookie)).status).toBe(404);
  });

  it("lets a task agent's token read until its run's token is revoked", async () => {
    const token = issueRunToken('run-9', 'Task 9: Task agent');
    const auth = { authorization: `Bearer ${token}` };
    expect((await request(app).get('/api/status').set(auth)).status).toBe(200);
    expect((await request(app).put('/api/settings').set(auth).send({ mode: 'paused' })).status).toBe(403);
    expect((await request(app).get('/api/connections').set(auth)).status).toBe(403);
    const list = (await request(app).get('/api/tokens').set('cookie', cookie)).body as { name: string; runId: string | null }[];
    expect(list.find((t) => t.name === 'Task 9: Task agent')).toMatchObject({ scope: 'read', expiresAt: null, runId: 'run-9' });
    expect(list.find((t) => t.name === 'Dash')!.runId).toBeNull();
    revokeRunToken('run-9');
    expect((await request(app).get('/api/status').set(auth)).status).toBe(401);
    expect((await request(app).get('/api/overview').set('authorization', `Bearer ${read}`)).status).toBe(200);
  });

  it('stores a lifetime, and never expires without one', async () => {
    const timed = (await create({ name: 'Timed', scope: 'read', expiresInMinutes: 60 })).body;
    expect(timed.view.expiresAt - timed.view.createdAt).toBe(3_600_000);
    const forever = (await create({ name: 'Forever', scope: 'read', expiresInMinutes: null })).body;
    expect(forever.view.expiresAt).toBeNull();
    expect((await request(app).get('/api/overview').set('authorization', `Bearer ${timed.token}`)).status).toBe(200);
    const list = (await request(app).get('/api/tokens').set('cookie', cookie)).body as { name: string; expiresAt: number | null }[];
    expect(list.find((t) => t.name === 'Timed')?.expiresAt).toBe(timed.view.expiresAt);
    expect(list.find((t) => t.name === 'Forever')?.expiresAt).toBeNull();
  });

  it('refuses an expired token without recording its use', async () => {
    const made = (await create({ name: 'Brief', scope: 'read', expiresInMinutes: 5 })).body;
    run('UPDATE api_tokens SET expires_at = ? WHERE id = ?', Date.now() - 1, made.view.id);
    const res = await request(app).get('/api/overview').set('authorization', `Bearer ${made.token}`);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('That API token has expired. Create a new one in Settings.');
    expect(one<{ last_used_at: number | null }>('SELECT last_used_at FROM api_tokens WHERE id = ?', made.view.id)?.last_used_at).toBeNull();
  });

  it('validates the lifetime', async () => {
    for (const expiresInMinutes of [1, 'abc', 525_601, 60.5]) {
      const res = await create({ name: 'x', scope: 'read', expiresInMinutes });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Lifetime in minutes must be a whole number from 5 to 525600.');
    }
  });

  it('sweeps tokens a day after they expire', async () => {
    const ids = [];
    for (const [name, ago] of [['Old', 25], ['Recent', 23], ['Endless', null]] as const) {
      const id = (await create({ name, scope: 'read', expiresInMinutes: ago === null ? null : 60 })).body.view.id as number;
      if (ago !== null) run('UPDATE api_tokens SET expires_at = ? WHERE id = ?', Date.now() - ago * 3600_000, id);
      ids.push(id);
    }
    sweepExpiredTokens();
    const left = (id: number) => Boolean(one('SELECT id FROM api_tokens WHERE id = ?', id));
    expect(ids.map(left)).toEqual([false, true, true]);
  });
});

describe('usage history', () => {
  it('refuses an unknown range', async () => {
    const res = await request(app).get('/api/usage/history?range=1y').set('cookie', cookie);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Range must be 24h, 7d, 30d, 90d or all.');
    expect((await request(app).get('/api/usage/history?range=7d&range=30d').set('cookie', cookie)).status).toBe(400);
  });

  it('answers each range', async () => {
    for (const [range, n] of [['7d', 7], ['90d', 90]] as const) {
      const res = await request(app).get(`/api/usage/history?range=${range}`).set('cookie', cookie);
      expect(res.body.buckets).toHaveLength(n);
    }
  });

  it('includes burn rates and the backlog projection', async () => {
    const res = await request(app).get('/api/usage/history?range=7d').set('cookie', cookie);
    expect(res.body.projection.backlog).toMatchObject({ tickets: expect.any(Number), byStage: expect.any(Array), basis: expect.any(Number) });
    expect(res.body.projection.subscription.burn).toMatchObject({ fiveHours: { usd: 0, tokens: 0 } });
    for (const a of res.body.allowance) expect(a.burn).toHaveProperty('perDay');
  });
});

describe('pipeline shapes', () => {
  it('refuses an unknown range', async () => {
    const res = await request(app).get('/api/pipeline-shapes?range=1y').set('cookie', cookie);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Range must be 24h, 7d, 30d, 90d or all.');
  });

  it('answers staged then build, with the retention period', async () => {
    const res = await request(app).get('/api/pipeline-shapes').set('cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.range).toBe('30d');
    expect(res.body.shapes.map((s: { shape: string }) => s.shape)).toEqual(['staged', 'build']);
    expect(res.body.retentionDays).toEqual(expect.any(Number));
  });
});

describe('lifetime usage', () => {
  const ins = (run_id: string, ts: string, model: string, billing: string, i: number, o: number, c: number, repo: string | null = null) =>
    run('INSERT INTO spend (run_id, ts, model, billing, input_tokens, output_tokens, cost_usd, repo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', run_id, Date.parse(ts), model, billing, i, o, c, repo);

  it('is empty before anything is recorded', async () => {
    const res = await request(app).get('/api/usage/lifetime').set('cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.since).toBeNull();
    expect(res.body.total).toEqual({ runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 });
    expect(res.body.byModel).toEqual([]);
    expect(res.body.byProject).toEqual([]);
  });

  it('groups by project, with spend of unknown origin under null', async () => {
    run('DELETE FROM spend');
    ins('a', '2026-10-01T00:00:00Z', 'opus', 'subscription', 100, 10, 1, 'me/app');
    ins('a', '2026-10-02T00:00:00Z', 'opus', 'subscription', 50, 5, 0.5, 'me/app'); // resumed
    ins('b', '2026-10-03T00:00:00Z', 'sonnet', 'api', 20, 2, 2, 'me/other');
    ins('c', '2026-10-04T00:00:00Z', 'sonnet', 'subscription', 10, 1, 0.1);
    const b = (await request(app).get('/api/usage/lifetime').set('cookie', cookie)).body;
    expect(b.byProject.map((p: { project: string | null }) => p.project)).toEqual(['me/other', 'me/app', null]);
    expect(b.byProject[1]).toMatchObject({ runs: 1, inputTokens: 150 });
    expect(b.byProject[2]).toMatchObject({ runs: 1, inputTokens: 10 });
    const sum = (k: 'runs' | 'inputTokens') => b.byProject.reduce((n: number, p: Record<string, number>) => n + p[k], 0);
    expect(sum('runs')).toBe(b.total.runs);
    expect(sum('inputTokens')).toBe(b.total.inputTokens);
    run('DELETE FROM spend');
  });

  it('totals by billing, model and month in the settings time zone', async () => {
    run('DELETE FROM spend');
    saveSettings({ timezone: 'Australia/Sydney' });
    ins('a', '2026-09-30T20:00:00Z', 'opus', 'subscription', 100, 10, 1); // 1 Oct in Sydney
    ins('a', '2026-10-02T00:00:00Z', 'opus', 'subscription', 50, 5, 0.5); // same run, resumed
    ins('b', '2026-10-03T00:00:00Z', 'sonnet', 'api', 20, 2, 0.25);
    ins('c', '2026-08-15T00:00:00Z', 'sonnet', 'subscription', 10, 1, 0.1);
    const res = await request(app).get('/api/usage/lifetime').set('cookie', cookie);
    const b = res.body;
    expect(b.since).toBe(Date.parse('2026-08-15T00:00:00Z'));
    expect(b.total).toMatchObject({ runs: 3, inputTokens: 180, outputTokens: 18 });
    expect(b.total.costUsd).toBeCloseTo(1.85);
    expect(b.subscription).toMatchObject({ runs: 2, inputTokens: 160 });
    expect(b.api).toMatchObject({ runs: 1, inputTokens: 20, costUsd: 0.25 });
    expect(b.byModel.map((m: { model: string }) => m.model)).toEqual(['opus', 'sonnet']);
    expect(b.byModel[0]).toMatchObject({ runs: 1, inputTokens: 150 });
    expect(b.byMonth.map((m: { month: string }) => m.month)).toEqual(['2026-10', '2026-08']);
    expect(b.byMonth[0]).toMatchObject({ runs: 2, inputTokens: 170 });
    run('DELETE FROM spend');
    saveSettings({ timezone: 'UTC' });
  });
});

describe('usage limits per subscription', () => {
  let sub: number;
  beforeAll(() => {
    sub = createConnection('model', 'anthropic', 'Claude', {}, { oauthToken: 'sk-ant-oat01-x' });
  });
  afterAll(() => {
    run('DELETE FROM connections WHERE id = ?', sub);
  });

  it('lists each subscription with its limits', async () => {
    const res = await request(app).get('/api/usage').set('cookie', cookie);
    expect(res.body.allowance).toEqual([
      expect.objectContaining({ connectionId: sub, limits: { fiveHour: 81, fiveHourStop: 85, weekly: 80 }, autoStart: { limit: 81, running: 0, throttled: 0, perAgent: 4, fixed: 70 } }),
    ]);
    expect((await request(app).get('/api/overview').set('cookie', cookie)).body.allowance[0].limits).toEqual({ fiveHour: 81, fiveHourStop: 85, weekly: 80 });
  });

  it('works out the start limit until you set one, and again when you ask', async () => {
    const put = async (body: object) => (await request(app).put(`/api/usage/limits/${sub}`).set('cookie', cookie).send(body)).body;
    // Other limits leave it on, and a pause limit under the old fixed start limit is fine while it is.
    expect(await put({ fiveHourStop: 60 })).toMatchObject({ limits: { fiveHour: 56, fiveHourStop: 60 }, autoStart: { fixed: 70 } });
    expect((await put({ fiveHourAuto: false })).error).toMatch(/^Running agents can't pause below/);
    expect(await put({ fiveHourStop: 85, fiveHourAuto: false })).toMatchObject({ limits: { fiveHour: 70, fiveHourStop: 85 }, autoStart: null });
    expect(await put({ fiveHourAuto: true })).toMatchObject({ limits: { fiveHour: 81 }, autoStart: { fixed: 70 } });
    expect((await put({ fiveHourAuto: 'yes' })).error).toBe('Say whether Workshop should work out the 5-hour start limit for this subscription.');
    // A script that only knows the fixed limit still gets one.
    expect(await put({ fiveHour: 70 })).toMatchObject({ limits: { fiveHour: 70 }, autoStart: null });
  });

  it('saves the limits you send and keeps the rest', async () => {
    const res = await request(app).put(`/api/usage/limits/${sub}`).set('cookie', cookie).send({ fiveHour: 50 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ connectionId: sub, connectionName: 'Claude', limits: { fiveHour: 50, fiveHourStop: 85, weekly: 80 } });
    await request(app).put(`/api/usage/limits/${sub}`).set('cookie', cookie).send({ weekly: 90.5 });
    expect((await request(app).get('/api/usage').set('cookie', cookie)).body.allowance[0].limits).toEqual({ fiveHour: 50, fiveHourStop: 85, weekly: 90.5 });
  });

  it('sets where running agents pause, which is never below where new ones stop starting', async () => {
    const put = (body: object) => request(app).put(`/api/usage/limits/${sub}`).set('cookie', cookie).send(body);
    expect((await put({ fiveHour: 75, fiveHourStop: 90 })).body.limits).toMatchObject({ fiveHour: 75, fiveHourStop: 90 });
    for (const body of [{ fiveHourStop: 74 }, { fiveHour: 91 }]) {
      const res = await put(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/^Running agents can't pause below where new ones stop starting\. Set the 5-hour pause limit to \d+% or more/);
    }
    expect((await request(app).get('/api/usage').set('cookie', cookie)).body.allowance[0].limits).toMatchObject({ fiveHour: 75, fiveHourStop: 90 });
    expect((await put({ fiveHour: 80, fiveHourStop: 80 })).status).toBe(200); // the same for both is one limit, as before
  });

  it('turns the weekly burndown on and off, and keeps it when the body leaves it out', async () => {
    const res = await request(app).put(`/api/usage/limits/${sub}`).set('cookie', cookie).send({ burndown: true });
    expect(res.status).toBe(200);
    expect(res.body.burndown).toMatchObject({ enabled: true, target: 97 });
    await request(app).put(`/api/usage/limits/${sub}`).set('cookie', cookie).send({ weekly: 100 });
    const after = (await request(app).get('/api/usage').set('cookie', cookie)).body.allowance[0];
    expect(after.burndown.enabled).toBe(true);
    expect(after.limits.weekly).toBe(100);
    const bad = await request(app).put(`/api/usage/limits/${sub}`).set('cookie', cookie).send({ burndown: 'yes', weekly: 50 });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('Say whether this subscription should follow the weekly burndown.');
    expect((await request(app).get('/api/usage').set('cookie', cookie)).body.allowance[0].limits.weekly).toBe(100);
    expect((await request(app).put(`/api/usage/limits/${sub}`).set('cookie', cookie).send({ burndown: false, weekly: 80 })).body.burndown.enabled).toBe(false);
  });

  it('validates the limits', async () => {
    for (const body of [{ fiveHour: 101 }, { fiveHourStop: 101 }, { weekly: -1 }, { fiveHour: 'lots' }]) {
      const res = await request(app).put(`/api/usage/limits/${sub}`).set('cookie', cookie).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/limit must be between 0 and 100/);
    }
  });

  it('only sets limits on Claude subscriptions', async () => {
    const host = createConnection('environment', 'docker', 'box', { mode: 'socket', slots: 1 }, {});
    const apiKey = createConnection('model', 'anthropic', 'API', {}, { apiKey: 'sk-ant-api-x' });
    try {
      for (const id of [host, apiKey, 9999]) {
        const res = await request(app).put(`/api/usage/limits/${id}`).set('cookie', cookie).send({ fiveHour: 50 });
        expect(res.status).toBe(404);
        expect(res.body.error).toBe("That isn't a Claude subscription connection.");
      }
    } finally {
      run('DELETE FROM connections WHERE id IN (?, ?)', host, apiKey);
    }
  });

  it('refuses a read-only token', async () => {
    const token = (await request(app).post('/api/tokens').set('cookie', cookie).send({ name: 'limits', scope: 'read' })).body.token;
    expect((await request(app).put(`/api/usage/limits/${sub}`).set('authorization', `Bearer ${token}`).send({ fiveHour: 10 })).status).toBe(403);
  });

  it('points old scripts that set global limits to the new route', async () => {
    for (const body of [{ fiveHourMax: 50 }, { weeklyMax: 60 }]) {
      const res = await request(app).put('/api/settings').set('cookie', cookie).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Usage limits are set per subscription now: PUT /api/usage/limits/:connectionId.');
    }
    expect((await request(app).get('/api/settings').set('cookie', cookie)).body).not.toHaveProperty('fiveHourMax');
  });

  it('migrates the global limits onto every connection', () => {
    const limits = MIGRATIONS.findIndex((m) => m.includes('ADD COLUMN five_hour_max'));
    const migrate = (settings: object | null) => {
      const db = new DatabaseSync(':memory:');
      for (const m of MIGRATIONS.slice(0, limits)) db.exec(m);
      db.exec("INSERT INTO connections (kind, provider, name, config, created_at, updated_at) VALUES ('model', 'anthropic', 'c', '{}', 0, 0)");
      if (settings) db.prepare("INSERT INTO settings (key, value) VALUES ('settings', ?)").run(JSON.stringify(settings));
      db.exec(MIGRATIONS[limits]);
      const conn = db.prepare('SELECT five_hour_max, weekly_max FROM connections').get();
      const stored = db.prepare("SELECT value FROM settings WHERE key = 'settings'").get() as { value: string } | undefined;
      db.close();
      return { conn: { ...conn }, settings: stored ? JSON.parse(stored.value) : null };
    };
    expect(migrate({ mode: 'always', fiveHourMax: 55, weeklyMax: 65 })).toEqual({ conn: { five_hour_max: 55, weekly_max: 65 }, settings: { mode: 'always' } });
    expect(migrate(null)).toEqual({ conn: { five_hour_max: 70, weekly_max: 80 }, settings: null });
    expect(migrate({ mode: 'paused' })).toEqual({ conn: { five_hour_max: 70, weekly_max: 80 }, settings: { mode: 'paused' } });
  });

  it('migrates a 5-hour limit to the range around it', () => {
    const at = MIGRATIONS.findIndex((m) => m.includes('ADD COLUMN five_hour_stop'));
    const db = new DatabaseSync(':memory:');
    for (const m of MIGRATIONS.slice(0, at)) db.exec(m);
    const old = [80, 70, 90, 98, 3, 0, 100];
    for (const pct of old) db.prepare("INSERT INTO connections (kind, provider, name, config, created_at, updated_at, five_hour_max) VALUES ('model', 'anthropic', 'c', '{}', 0, 0, ?)").run(pct);
    db.exec(MIGRATIONS[at]);
    const rows = db.prepare('SELECT five_hour_max AS start, five_hour_stop AS stop FROM connections ORDER BY id').all() as { start: number; stop: number }[];
    db.close();
    expect(rows.map((r) => [r.start, r.stop])).toEqual([[75, 90], [65, 80], [85, 95], [93, 98], [0, 13], [0, 0], [100, 100]]);
  });

  it('migrates to a start limit it works out, except where 0 or 100 was set', () => {
    const at = MIGRATIONS.findIndex((m) => m.includes('ADD COLUMN five_hour_auto'));
    const db = new DatabaseSync(':memory:');
    for (const m of MIGRATIONS.slice(0, at)) db.exec(m);
    for (const pct of [70, 0, 100, 25]) db.prepare("INSERT INTO connections (kind, provider, name, config, created_at, updated_at, five_hour_max) VALUES ('model', 'anthropic', 'c', '{}', 0, 0, ?)").run(pct);
    db.exec(MIGRATIONS[at]);
    const rows = db.prepare('SELECT five_hour_max AS start, five_hour_auto AS auto FROM connections ORDER BY id').all() as { start: number; auto: number }[];
    db.close();
    expect(rows.map((r) => [r.start, r.auto])).toEqual([[70, 1], [0, 0], [100, 0], [25, 1]]);
  });

  it('migrates the global hours onto every agent host', () => {
    const at = MIGRATIONS.findIndex((m) => m.includes("'$.mode', 'always'"));
    const own = { days: [3], start: '08:00', end: '09:00', timezone: 'UTC' };
    const migrate = (settings: object | null) => {
      const db = new DatabaseSync(':memory:');
      for (const m of MIGRATIONS.slice(0, at)) db.exec(m);
      const add = db.prepare("INSERT INTO connections (kind, provider, name, config, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)");
      add.run('environment', 'docker', 'bare', '{}');
      add.run('environment', 'docker', 'own', JSON.stringify({ schedule: own }));
      add.run('model', 'anthropic', 'model', '{}');
      if (settings) db.prepare("INSERT INTO settings (key, value) VALUES ('settings', ?)").run(JSON.stringify(settings));
      db.exec(MIGRATIONS[at]);
      const configs = Object.fromEntries((db.prepare('SELECT name, config FROM connections').all() as { name: string; config: string }[]).map((c) => [c.name, JSON.parse(c.config)]));
      const stored = db.prepare("SELECT value FROM settings WHERE key = 'settings'").get() as { value: string } | undefined;
      db.close();
      return { configs, settings: stored ? JSON.parse(stored.value) : null };
    };
    const hours = { days: [1, 2], start: '22:00', end: '06:00' };
    expect(migrate({ mode: 'scheduled', ...hours })).toEqual({
      configs: { bare: { schedule: { ...hours, timezone: null } }, own: { schedule: own }, model: {} },
      settings: { mode: 'always' },
    });
    expect(migrate({ mode: 'scheduled' }).configs.bare).toEqual({ schedule: { days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '00:00', timezone: null } });
    expect(migrate({ mode: 'always', ...hours })).toEqual({ configs: { bare: {}, own: { schedule: own }, model: {} }, settings: { mode: 'always' } });
    expect(migrate({ mode: 'paused', ...hours })).toEqual({ configs: { bare: {}, own: { schedule: own }, model: {} }, settings: { mode: 'paused' } });
    expect(migrate(null)).toEqual({ configs: { bare: {}, own: { schedule: own }, model: {} }, settings: null });
  });
});

describe('API billing limits per key', () => {
  let key: number;
  let sub: number;
  beforeAll(() => {
    key = createConnection('model', 'anthropic', 'Key', {}, { apiKey: 'sk-ant-api-x' });
    sub = createConnection('model', 'anthropic', 'Sub', {}, { oauthToken: 'sk-ant-oat01-y' });
  });
  afterAll(() => {
    run('DELETE FROM connections WHERE id IN (?, ?)', key, sub);
  });
  const put = (id: number, body: object) => request(app).put(`/api/usage/api-caps/${id}`).set('cookie', cookie).send(body);

  it('lists the limits only for connections with an API key', async () => {
    const res = await request(app).get('/api/usage').set('cookie', cookie);
    expect(res.body.apiCaps).toEqual([{ connectionId: key, connectionName: 'Key', caps: { perRunUsd: 5, dailyUsd: 20 }, spentTodayUsd: 0 }]);
    expect(res.body).not.toHaveProperty('apiRunCapUsd');
  });

  it('saves the limits you send and keeps the rest', async () => {
    const res = await put(key, { perRunUsd: 2.5 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ connectionId: key, caps: { perRunUsd: 2.5, dailyUsd: 20 } });
    expect((await put(key, { dailyUsd: 50 })).body.caps).toEqual({ perRunUsd: 2.5, dailyUsd: 50 });
    expect(getConnection(key)!.apiCaps).toEqual({ perRunUsd: 2.5, dailyUsd: 50 });
  });

  it('checks the ranges', async () => {
    for (const body of [{ perRunUsd: -1 }, { perRunUsd: 1001 }, { dailyUsd: 10001 }, { dailyUsd: 'lots' }]) {
      const res = await put(key, body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Limit per (run|day) must be/);
    }
  });

  it('only sets limits on connections with an API key', async () => {
    const host = createConnection('environment', 'docker', 'box', { mode: 'socket', slots: 1 }, {});
    try {
      for (const id of [host, sub, 9999]) {
        const res = await put(id, { dailyUsd: 5 });
        expect(res.status).toBe(404);
        expect(res.body.error).toBe("That isn't a Claude connection with an API key.");
      }
    } finally {
      run('DELETE FROM connections WHERE id = ?', host);
    }
  });

  it('refuses a read-only token', async () => {
    const token = (await request(app).post('/api/tokens').set('cookie', cookie).send({ name: 'caps', scope: 'read' })).body.token;
    expect((await request(app).put(`/api/usage/api-caps/${key}`).set('authorization', `Bearer ${token}`).send({ dailyUsd: 1 })).status).toBe(403);
  });

  it('points old scripts that set the global caps to the new route', async () => {
    for (const body of [{ apiRunCapUsd: 3 }, { apiDailyCapUsd: 9 }]) {
      const res = await request(app).put('/api/settings').set('cookie', cookie).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('API billing limits are set per connection now: PUT /api/usage/api-caps/:connectionId.');
    }
  });

  it('migrates the global caps onto every connection', () => {
    const at = MIGRATIONS.findIndex((m) => m.includes('ADD COLUMN api_run_cap_usd'));
    const migrate = (settings: object | null) => {
      const db = new DatabaseSync(':memory:');
      for (const m of MIGRATIONS.slice(0, at)) db.exec(m);
      db.exec("INSERT INTO connections (kind, provider, name, config, created_at, updated_at) VALUES ('model', 'anthropic', 'c', '{}', 0, 0)");
      if (settings) db.prepare("INSERT INTO settings (key, value) VALUES ('settings', ?)").run(JSON.stringify(settings));
      db.exec(MIGRATIONS[at]);
      const conn = db.prepare('SELECT api_run_cap_usd, api_daily_cap_usd FROM connections').get();
      const stored = db.prepare("SELECT value FROM settings WHERE key = 'settings'").get() as { value: string } | undefined;
      db.close();
      return { conn: { ...conn }, settings: stored ? JSON.parse(stored.value) : null };
    };
    expect(migrate({ mode: 'always', apiRunCapUsd: 3, apiDailyCapUsd: 12 })).toEqual({ conn: { api_run_cap_usd: 3, api_daily_cap_usd: 12 }, settings: { mode: 'always' } });
    expect(migrate(null)).toEqual({ conn: { api_run_cap_usd: 5, api_daily_cap_usd: 20 }, settings: null });
  });
});

describe('code reviewer migration', () => {
  it("gives existing installs a Code reviewer with the Design adversary's model and billing", () => {
    const db = new DatabaseSync(':memory:');
    const at = MIGRATIONS.findIndex((m) => m.includes("SELECT 'code-review'"));
    for (const m of MIGRATIONS.slice(0, at)) db.exec(m);
    db.exec("INSERT INTO connections (kind, provider, name, config, created_at, updated_at) VALUES ('model', 'anthropic', 'c', '{}', 0, 0)");
    db.exec("INSERT INTO agent_classes (name, model, model_connection_id, effort, billing, max_turns, timeout_min) VALUES ('design-review', 'claude-opus-5-5', 1, 'high', 'api', 80, 45)");
    db.exec(MIGRATIONS[at]);
    const row = { ...db.prepare("SELECT * FROM agent_classes WHERE name = 'code-review'").get() };
    const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all('tickets').map((c) => c.name);
    db.close();
    expect(row).toEqual({ name: 'code-review', model: 'claude-opus-5-5', model_connection_id: 1, effort: 'high', billing: 'api', prompt: null, max_turns: 150, timeout_min: 60 });
    expect(columns).toEqual(expect.arrayContaining(['handoff', 'rework']));
  });

  it('adds no row to a fresh database, so seeding gives the defaults', () => {
    const db = new DatabaseSync(':memory:');
    for (const m of MIGRATIONS) db.exec(m);
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_classes WHERE name = 'code-review'").get()).toEqual({ n: 0 });
    db.close();
  });
});

describe('usage and launch', () => {
  it('reports usage with the caps', async () => {
    const res = await request(app).get('/api/usage').set('cookie', cookie);
    expect(res.body).toMatchObject({ allowance: [], apiSpendTodayUsd: 0 });
    expect(res.body).not.toHaveProperty('thresholds');
    expect(res.body.apiCaps).toEqual([]);
    const s = (await request(app).get('/api/settings').set('cookie', cookie)).body;
    expect(s).not.toHaveProperty('apiRunCapUsd');
    expect(s).not.toHaveProperty('apiDailyCapUsd');
  });

  const progressShape = {
    state: expect.stringMatching(/^(idle|requested|waiting|running)$/),
    kind: expect.stringMatching(/^(sync|refresh|scheduled)$/),
    done: expect.any(Number),
    total: expect.any(Number),
  };

  it('reports the sync progress', async () => {
    const res = await request(app).get('/api/sync').set('cookie', cookie);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['done', 'kind', 'lastError', 'lastFinishedAt', 'phase', 'repo', 'requestedAt', 'state', 'total']);
    expect(res.body).toMatchObject(progressShape);
  });

  it('accepts a sync and a refresh, which a read token may not ask for, and answers with the progress', async () => {
    for (const path of ['/api/sync', '/api/refresh']) {
      const res = await request(app).post(path).set('cookie', cookie);
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject(progressShape);
      expect(res.body.requestedAt).toEqual(expect.any(Number));
    }
    const token = (await request(app).post('/api/tokens').set('cookie', cookie).send({ name: 'refresh', scope: 'read' })).body.token;
    expect((await request(app).post('/api/refresh').set('authorization', `Bearer ${token}`)).status).toBe(403);
    expect((await request(app).post('/api/sync').set('authorization', `Bearer ${token}`)).status).toBe(403);
    expect((await request(app).get('/api/sync').set('authorization', `Bearer ${token}`)).status).toBe(200);
  });

  it('refuses to launch what cannot run', async () => {
    const post = (id: number) => request(app).post(`/api/tickets/${id}/launch`).set('cookie', cookie);
    expect((await post(999)).status).toBe(404);

    const conn = createConnection('vcs', 'github', 'GitHub', { appId: 1, slug: 'bot', installations: [1] }, { privateKey: 'x' });
    run("INSERT INTO repos (vcs_connection_id, ticket_connection_id, full_name, default_branch, url, enabled) VALUES (?, ?, 'me/app', 'main', 'u', 1)", conn, conn);
    const repo = one<{ id: number }>('SELECT id FROM repos')!.id;
    const ticket = (labels: string[]) =>
      Number(run("INSERT INTO tickets (repo_id, number, title, body, url, author, state, labels, updated_at) VALUES (?, ?, 't', '', 'u', 'Damiante', 'open', ?, '2026-10-13T00:00:00Z')", repo, Math.floor(Math.random() * 1e6), JSON.stringify(labels)).lastInsertRowid);
    await request(app).put('/api/settings').set('cookie', cookie).send({ mode: 'paused' });

    const done = await post(ticket(['workshop/size:s', 'workshop/stage:pr-review']));
    expect(done.status).toBe(409);
    expect(done.body.error).toBe("There's nothing for an agent to do on this ticket right now.");

    // Paused doesn't matter; the missing agent host still does.
    const ready = await post(ticket(['workshop/size:s', 'workshop/stage:implement']));
    expect(ready.status).toBe(409);
    expect(ready.body.error).toMatch(/^Can't start an agent yet: /);
    expect(ready.body.error).not.toMatch(/paused/i);
  });
});

describe('repository priority', () => {
  it('is set through the repo settings and validated', async () => {
    const id = Number(run("INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled) VALUES (1, 'me/prio', 'main', 'u', 1)").lastInsertRowid);
    const put = (priority: unknown) => request(app).put(`/api/repos/${id}`).set('cookie', cookie).send({ priority });
    const ok = await put(3);
    expect(ok.status).toBe(200);
    expect(ok.body.priority).toBe(3);
    for (const bad of [1.5, 500]) {
      const res = await put(bad);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Priority must be a whole number from -100 to 100.');
    }
  });
});

describe('repository list order', () => {
  it('lists connected repositories first, then by priority, then by name', async () => {
    const add = (name: string, enabled: number, priority: number) =>
      run("INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled, priority) VALUES (1, ?, 'main', 'u', ?, ?)", name, enabled, priority);
    add('zz-order/off-high', 0, 50);
    add('zz-order/on-low-b', 1, 1);
    add('zz-order/on-low-a', 1, 1);
    add('zz-order/on-high', 1, 40);
    const res = await request(app).get('/api/repos').set('cookie', cookie);
    const names = res.body.map((r: { fullName: string }) => r.fullName).filter((n: string) => n.startsWith('zz-order/'));
    expect(names).toEqual(['zz-order/on-high', 'zz-order/on-low-a', 'zz-order/on-low-b', 'zz-order/off-high']);
  });
});

describe('repository settings', () => {
  it('saves several fields at once, and none of them when one is rejected', async () => {
    const id = Number(run("INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled, selection) VALUES (1, 'me/settings', 'main', 'u', 1, 'nominated')").lastInsertRowid);
    const put = (body: object) => request(app).put(`/api/repos/${id}`).set('cookie', cookie).send(body);
    const ok = await put({ selection: 'all', priority: 2, image: 'ghcr.io/me/agent:1' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ selection: 'all', priority: 2, image: 'ghcr.io/me/agent:1' });

    const bad = await put({ selection: 'nominated', image: 'not an image', priority: 5 });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('The image must be a Docker image reference.');
    const badPriority = await put({ selection: 'nominated', image: '', priority: 500 });
    expect(badPriority.status).toBe(400);
    const row = one<{ selection: string; priority: number; image: string | null }>('SELECT selection, priority, image FROM repos WHERE id = ?', id)!;
    expect(row).toEqual({ selection: 'all', priority: 2, image: 'ghcr.io/me/agent:1' });
  });
});

describe('send back for rework on', () => {
  it('defaults to severe, saves a lower threshold and rejects anything else with a readable error', async () => {
    const id = Number(run("INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled) VALUES (1, 'me/rework', 'main', 'u', 1)").lastInsertRowid);
    const put = (body: object) => request(app).put(`/api/repos/${id}`).set('cookie', cookie).send(body);
    const repos = await request(app).get('/api/repos').set('cookie', cookie);
    expect(repos.body.find((r: { id: number }) => r.id === id)).toMatchObject({ reworkOn: 'severe' });

    const ok = await put({ reworkOn: 'moderate' });
    expect(ok.status).toBe(200);
    expect(ok.body.reworkOn).toBe('moderate');

    for (const bad of ['sometimes', 3, null]) {
      const res = await put({ reworkOn: bad, priority: 4 });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Choose severe, moderate or minor for "Send back for rework on".');
    }
    expect(one('SELECT rework_on, priority FROM repos WHERE id = ?', id)).toEqual({ rework_on: 'moderate', priority: 0 });
  });
});

describe('pipeline shape', () => {
  it('defaults to staged, saves build and rejects anything else with a readable error', async () => {
    const conn = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('tickets', 'github', 'Issues shape', '{}', '', 'ok', 0, 0)").lastInsertRowid);
    const id = Number(run("INSERT INTO repos (vcs_connection_id, ticket_connection_id, full_name, default_branch, url, enabled) VALUES (1, ?, 'me/shape', 'main', 'u', 1)", conn).lastInsertRowid);
    const put = (body: object) => request(app).put(`/api/repos/${id}`).set('cookie', cookie).send(body);
    const repos = await request(app).get('/api/repos').set('cookie', cookie);
    expect(repos.body.find((r: { id: number }) => r.id === id)).toMatchObject({ pipelineShape: 'staged' });

    fakeTickets.ensureLabels = vi.fn().mockResolvedValue(undefined);
    const ok = await put({ pipelineShape: 'build' });
    expect(ok.status).toBe(200);
    expect(ok.body.pipelineShape).toBe('build');
    expect(fakeTickets.ensureLabels).toHaveBeenCalledTimes(1);
    expect(fakeTickets.ensureLabels.mock.calls[0][1].map((l: { name: string }) => l.name)).toContain('workshop/stage:build');

    for (const bad of ['sometimes', 3, null]) {
      const res = await put({ pipelineShape: bad, priority: 4 });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Choose staged or build for "Pipeline shape".');
    }
    expect(one('SELECT pipeline_shape, priority FROM repos WHERE id = ?', id)).toEqual({ pipeline_shape: 'build', priority: 0 });
  });

  it('shows on a ticket once it is sized, and reads as staged when the ticket has none stored', async () => {
    const id = Number(run("INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled) VALUES (1, 'me/shape2', 'main', 'u', 1)").lastInsertRowid);
    const t = Number(run("INSERT INTO tickets (repo_id, number, title, url, author, state, labels, updated_at) VALUES (?, 1, 't', 'u', 'me', 'open', '[]', 'x')", id).lastInsertRowid);
    const get = () => request(app).get(`/api/tickets/${t}`).set('cookie', cookie);
    expect((await get()).body.ticket.pipelineShape).toBeNull();
    run("UPDATE tickets SET labels = '[\"workshop/size:m\"]' WHERE id = ?", t);
    expect((await get()).body.ticket.pipelineShape).toBe('staged');
    run("UPDATE tickets SET pipeline_shape = 'build' WHERE id = ?", t);
    expect((await get()).body.ticket.pipelineShape).toBe('build');
  });
});

describe('design adversary', () => {
  it('defaults to large, saves label and rejects anything else with a readable error', async () => {
    const conn = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('tickets', 'github', 'Issues adv', '{}', '', 'ok', 0, 0)").lastInsertRowid);
    const id = Number(run("INSERT INTO repos (vcs_connection_id, ticket_connection_id, full_name, default_branch, url, enabled) VALUES (1, ?, 'me/adv', 'main', 'u', 1)", conn).lastInsertRowid);
    const put = (body: object) => request(app).put(`/api/repos/${id}`).set('cookie', cookie).send(body);
    const repos = await request(app).get('/api/repos').set('cookie', cookie);
    expect(repos.body.find((r: { id: number }) => r.id === id)).toMatchObject({ designAdversary: 'large' });

    fakeTickets.ensureLabels = vi.fn().mockResolvedValue(undefined);
    const ok = await put({ designAdversary: 'label' });
    expect(ok.status).toBe(200);
    expect(ok.body.designAdversary).toBe('label');
    expect(fakeTickets.ensureLabels).toHaveBeenCalledTimes(1);
    expect(fakeTickets.ensureLabels.mock.calls[0][1].map((l: { name: string }) => l.name)).toContain('workshop/adversary');

    for (const bad of ['sometimes', 3, null]) {
      const res = await put({ designAdversary: bad, priority: 4 });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Choose large, label or off for "Design adversary".');
    }
    expect(one('SELECT design_adversary, priority FROM repos WHERE id = ?', id)).toEqual({ design_adversary: 'label', priority: 0 });
  });
});

describe('Set up agent image', () => {
  it('opens a ticket for an agent, nominated when the repository needs that, and only one at a time', async () => {
    const conn = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('tickets', 'github', 'Issues img', '{}', '', 'ok', 0, 0)").lastInsertRowid);
    const id = Number(run("INSERT INTO repos (vcs_connection_id, ticket_connection_id, full_name, default_branch, url, enabled, selection) VALUES (1, ?, 'me/android', 'main', 'u', 0, 'nominated')", conn).lastInsertRowid);
    fakeTickets.createTicket = vi.fn(async () => ({ number: 21, url: 'https://github.com/me/android/issues/21' }));
    const post = () => request(app).post(`/api/repos/${id}/image-ticket`).set('cookie', cookie).send({});

    expect((await post()).body.error).toBe('Turn the repository on first.');
    run('UPDATE repos SET enabled = 1 WHERE id = ?', id);
    const ok = await post();
    expect(ok.body).toEqual({ number: 21, url: 'https://github.com/me/android/issues/21' });
    const [, ticket] = fakeTickets.createTicket.mock.calls[0];
    expect(ticket).toMatchObject({ title: 'Set up a Workshop agent image for this repository', labels: ['workshop/nominated'] });
    expect(ticket.body).toContain('FROM ${WORKSHOP_BASE}');

    run("INSERT INTO tickets (repo_id, number, title, body, url, author, state, labels, updated_at) VALUES (?, 21, ?, '', 'u', 'bot[bot]', 'open', '[]', 'x')", id, ticket.title);
    const again = await post();
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('Ticket #21 already asks for an agent image.');
  });
});

describe('pull requests from other people', () => {
  const SHA = 'a'.repeat(40);
  const MERGE = 'workshop/stage:merge';
  let repoId = 0;
  const pull = (over: object = {}) => ({
    number: 40,
    title: 'Fix a typo',
    body: 'Typo.',
    author: 'friend',
    url: 'https://github.com/me/prs/pull/40',
    labels: [] as string[],
    updatedAt: '2026-10-13T01:00:00Z',
    headRef: 'fix-typo',
    headRepo: 'friend/prs' as string | null | undefined,
    headSha: SHA,
    maintainerCanModify: true,
    draft: false,
    state: 'open',
    ...over,
  });
  const serve = (p: object | null) => {
    fakeVcs.pullRequest = vi.fn(async () => p);
  };
  const approve = (body: object = { sha: SHA }, number = 40) => request(app).post(`/api/repos/${repoId}/pull-requests/${number}/approve`).set('cookie', cookie).send(body);
  const unapprove = (number = 40) => request(app).post(`/api/repos/${repoId}/pull-requests/${number}/unapprove`).set('cookie', cookie).send({});
  const rows = () => all<any>("SELECT * FROM tickets WHERE repo_id = ? AND kind = 'pr'", repoId);

  beforeAll(() => {
    const conn = one<{ id: number }>("SELECT id FROM connections WHERE kind = 'vcs'")!.id;
    const tickets = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('tickets', 'github', 'Issues prs', '{}', '', 'ok', 0, 0)").lastInsertRowid);
    repoId = Number(run("INSERT INTO repos (vcs_connection_id, ticket_connection_id, full_name, default_branch, url, enabled) VALUES (?, ?, 'me/prs', 'main', 'u', 1)", conn, tickets).lastInsertRowid);
  });
  beforeEach(() => {
    run("DELETE FROM tickets WHERE kind = 'pr'");
    fakeTickets.setLabels = vi.fn().mockResolvedValue(undefined);
    serve(pull());
  });

  it('approves the commit you saw: the row, the label and the view', async () => {
    const res = await approve();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kind: 'pr', number: 40, approvedSha: SHA, approvedInWorkshop: true, approvedBy: null, headRepo: 'friend/prs', author: 'friend' });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ approved_sha: SHA, approved_here: 1, approved_by: null, branch: 'fix-typo', head_repo: 'friend/prs', pr_number: 40 });
    expect(fakeTickets.setLabels).toHaveBeenCalledTimes(1);
    expect(fakeTickets.setLabels).toHaveBeenCalledWith(expect.anything(), 40, [MERGE], []);
  });

  it('answers the same approval again without a second label edit', async () => {
    await approve();
    const again = await approve({ sha: SHA.toUpperCase() });
    expect(again.status).toBe(200);
    expect(rows()).toHaveLength(1);
    expect(fakeTickets.setLabels).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['closed', { state: 'closed' }, 409, 'Pull request #40 is closed.'],
    ['merged', { state: 'merged' }, 409, 'Pull request #40 is already merged.'],
    ['a draft', { draft: true }, 409, "Pull request #40 is a draft. Approve it once it's ready for review."],
    ["Workshop's own", { headRef: 'workshop/3-x', headRepo: null }, 409, 'Workshop opened this pull request itself. It follows it through its ticket.'],
    ['from a deleted fork', { headRepo: undefined }, 409, "The fork this pull request came from was deleted, so Workshop can't merge it."],
    ['moved on', { headSha: 'b'.repeat(40) }, 409, 'Pull request #40 has new commits since you looked. Review them, then approve again.'],
  ])('refuses a pull request that is %s', async (_name, over, status, error) => {
    serve(pull(over));
    const res = await approve();
    expect(res.status).toBe(status);
    expect(res.body.error).toBe(error);
    expect(rows()).toEqual([]);
    expect(fakeTickets.setLabels).not.toHaveBeenCalled();
  });

  it('refuses a missing sha, an unknown pull request and a repository that is off', async () => {
    for (const body of [{}, { sha: 'abc' }]) expect((await approve(body)).status).toBe(400);
    serve(null);
    const gone = await approve();
    expect(gone.status).toBe(404);
    expect(gone.body.error).toBe("Pull request #40 wasn't found in me/prs.");
    serve(pull());
    run('UPDATE repos SET enabled = 0 WHERE id = ?', repoId);
    const off = await approve();
    run('UPDATE repos SET enabled = 1 WHERE id = ?', repoId);
    expect(off.body.error).toBe('Turn the repository on first.');
    expect(rows()).toEqual([]);
    expect(fakeTickets.setLabels).not.toHaveBeenCalled();
  });

  it("doesn't let an API token approve code", async () => {
    const token = (await request(app).post('/api/tokens').set('cookie', cookie).send({ name: 'Approver', scope: 'write' })).body.token;
    const res = await request(app).post(`/api/repos/${repoId}/pull-requests/40/approve`).set('authorization', `Bearer ${token}`).send({ sha: SHA });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("API tokens can't approve code. Sign in to Workshop to approve a pull request.");
    expect(rows()).toEqual([]);
    expect(fakeTickets.setLabels).not.toHaveBeenCalled();
  });

  it('keeps the approval and says so when the label edit fails', async () => {
    fakeTickets.setLabels = vi.fn().mockRejectedValue(new Error('rate limited'));
    const res = await approve();
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/recorded your approval but couldn't add the label on GitHub: rate limited/);
    expect(rows()).toHaveLength(1);
  });

  it('unapproves: the row goes and the merge label comes off', async () => {
    await approve();
    fakeTickets.setLabels.mockClear();
    const res = await unapprove();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(rows()).toEqual([]);
    expect(fakeTickets.setLabels).toHaveBeenCalledWith(expect.anything(), 40, [], [MERGE]);
  });

  it('refuses to unapprove what is not followed, a GitHub approval, or a pull request an agent works on', async () => {
    const none = await unapprove();
    expect(none.status).toBe(404);
    expect(none.body.error).toBe("Workshop isn't following pull request #40.");
    run(
      `INSERT INTO tickets (repo_id, number, title, body, url, author, state, labels, updated_at, kind, branch, pr_number, head_repo, approved_sha, approved_by, approved_here)
       VALUES (?, 40, 'T', '', 'u', 'friend', 'open', ?, 'x', 'pr', 'fix-typo', 40, 'friend/prs', ?, 'me', 0)`,
      repoId,
      JSON.stringify([MERGE]),
      SHA,
    );
    const github = await unapprove();
    expect(github.status).toBe(409);
    expect(github.body.error).toBe('me approved this pull request on GitHub. Request changes there to stop Workshop merging it.');
    const id = rows()[0].id;
    run('UPDATE tickets SET approved_here = 1 WHERE id = ?', id);
    run("INSERT INTO runs (id, repo_id, ticket_id, agent, mode, attempt, model, billing, status, started_at) VALUES ('pr-run', ?, ?, 'merge', 'normal', 1, 'm', 'subscription', 'running', 1)", repoId, id);
    const busy = await unapprove();
    run("DELETE FROM runs WHERE id = 'pr-run'");
    expect(busy.status).toBe(409);
    expect(busy.body.error).toBe('An agent is working on this pull request. Stop its run first.');
    expect(rows()).toHaveLength(1);
    expect(fakeTickets.setLabels).not.toHaveBeenCalled();
  });

  it("lists other people's open pull requests with their approval, in the documented shape", async () => {
    await approve();
    fakeVcs.listPullRequests = vi.fn(async () => [
      pull(),
      pull({ number: 41, headRef: 'topic', headRepo: null, headSha: 'c'.repeat(40), draft: true }),
      pull({ number: 42, headRef: 'workshop/9-x', headRepo: null }),
      pull({ number: 43, headRepo: undefined }),
    ]);
    const res = await request(app).get(`/api/repos/${repoId}/pull-requests`).set('cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.map((p: any) => p.number)).toEqual([41, 40]);
    expect(res.body[1]).toMatchObject({ number: 40, author: 'friend', headRepo: 'friend/prs', approvedInWorkshop: true, approvedBy: null, ticketId: rows()[0].id });
    expect(res.body[0]).toMatchObject({ draft: true, headRepo: null, approvedInWorkshop: null, ticketId: null });
    const schema = OPENAPI.components.schemas.OutsidePullView as { properties: object };
    for (const p of res.body) expect(Object.keys(p).sort()).toEqual(Object.keys(schema.properties).sort());
    expect(rows()).toHaveLength(1); // nothing is stored for the unapproved ones
  });

  it('shows a moved head as not approved', async () => {
    await approve();
    fakeVcs.listPullRequests = vi.fn(async () => [pull({ headSha: 'b'.repeat(40) })]);
    const res = await request(app).get(`/api/repos/${repoId}/pull-requests`).set('cookie', cookie);
    expect(res.body[0]).toMatchObject({ approvedInWorkshop: null, ticketId: null });
  });

  it('says so when GitHub cannot list them', async () => {
    fakeVcs.listPullRequests = vi.fn().mockRejectedValue(new Error('bad credentials'));
    const res = await request(app).get(`/api/repos/${repoId}/pull-requests`).set('cookie', cookie);
    expect(res.status).toBe(502);
    expect(res.body.error).toBe("Workshop couldn't list the pull requests: bad credentials");
    expect((await request(app).get('/api/repos/99999/pull-requests').set('cookie', cookie)).status).toBe(404);
  });
});

describe('media', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
  let ticketId = 0;

  beforeAll(() => {
    const conn = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('vcs', 'github', 'GH media', '{}', '', 'ok', 0, 0)").lastInsertRowid);
    const repo = Number(run("INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled) VALUES (?, 'me/media', 'main', 'u', 1)", conn).lastInsertRowid);
    ticketId = Number(run("INSERT INTO tickets (repo_id, number, title, body, url, author, state, labels, updated_at) VALUES (?, 5, 'Dark mode', '', 'u', 'Damiante', 'open', '[]', '2026-10-13T00:00:00Z')", repo).lastInsertRowid);
    fs.mkdirSync(mediaDir(ticketId), { recursive: true });
    fs.writeFileSync(path.join(mediaDir(ticketId), 'after.png'), PNG);
    run("INSERT INTO media (ticket_id, name, source, run_id, caption, size, created_at) VALUES (?, 'after.png', 'Implementation', 'r1', 'Dark', ?, 5)", ticketId, PNG.length);
  });

  it('needs sign-in', async () => {
    expect((await request(app).get(`/api/tickets/${ticketId}/media`)).status).toBe(401);
    expect((await request(app).get(`/api/tickets/${ticketId}/media/after.png`)).status).toBe(401);
  });

  it('lists the items', async () => {
    const res = await request(app).get(`/api/tickets/${ticketId}/media`).set('cookie', cookie);
    expect(res.body).toMatchObject({ ticketId, ticket: 'me/media#5', title: 'Dark mode' });
    expect(res.body.items).toEqual([{ name: 'after.png', source: 'Implementation', runId: 'r1', caption: 'Dark', size: PNG.length, createdAt: 5, url: `/api/tickets/${ticketId}/media/after.png` }]);
    expect((await request(app).get('/api/tickets/99999/media').set('cookie', cookie)).status).toBe(404);
    expect((await request(app).get('/api/tickets/abc/media').set('cookie', cookie)).status).toBe(400);
    const view = (await request(app).get('/api/tickets').set('cookie', cookie)).body.find((t: { id: number }) => t.id === ticketId);
    expect(view.mediaCount).toBe(1);
  });

  it('serves the file with its own type and safe headers', async () => {
    const res = await request(app).get(`/api/tickets/${ticketId}/media/after.png`).set('cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-disposition']).toMatch(/^inline/);
    expect(res.headers['cache-control']).toBe('private, no-cache'); // a replaced screenshot keeps its URL
    expect(res.headers['content-security-policy']).toContain('sandbox');
    expect(res.body.equals(PNG)).toBe(true);
  });

  it('rejects bad names and unknown files', async () => {
    for (const name of ['a..png', '..%2Fx.png', '%2e%2e%2f%2e%2e%2fetc%2fpasswd', 'x.svg.png.']) {
      const res = await request(app).get(`/api/tickets/${ticketId}/media/${name}`).set('cookie', cookie);
      expect([400, 404]).toContain(res.status);
      expect(res.headers['content-type']).toMatch(/json/);
    }
    expect((await request(app).get(`/api/tickets/${ticketId}/media/a..png`).set('cookie', cookie)).status).toBe(400);
    expect((await request(app).get(`/api/tickets/${ticketId}/media/..%2Fx.png`).set('cookie', cookie)).status).toBe(400);
    expect((await request(app).get(`/api/tickets/${ticketId}/media/other.png`).set('cookie', cookie)).status).toBe(404);
  });
});

describe('ticket lifecycle', () => {
  let ticketId = 0;

  beforeAll(() => {
    const conn = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('vcs', 'github', 'GH life', '{}', '', 'ok', 0, 0)").lastInsertRowid);
    const repo = Number(run("INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled) VALUES (?, 'me/life', 'main', 'u', 1)", conn).lastInsertRowid);
    ticketId = Number(run("INSERT INTO tickets (repo_id, number, title, body, url, author, state, labels, updated_at) VALUES (?, 9, 'Lifecycle', '', 'u', 'Damiante', 'closed', '[]', '2026-10-13T00:00:00Z')", repo).lastInsertRowid);
    const ins = "INSERT INTO runs (id, ticket_id, repo_id, agent, mode, attempt, model, billing, status, summary, started_at) VALUES (?, ?, (SELECT repo_id FROM tickets WHERE id = ?2), ?, ?, 1, 'm', 'subscription', 'succeeded', ?, ?)";
    run(ins, 'l-3', ticketId, 'classifier', 'delta', 'Sized S', 30);
    run(ins, 'l-1', ticketId, 'classifier', 'normal', 'Sized M', 10);
    run(ins, 'l-2', ticketId, 'implement', 'normal', 'Built it', 20);
    run("INSERT INTO media (ticket_id, name, source, run_id, caption, size, created_at) VALUES (?, 'shot.png', 'Implementation', 'l-2', NULL, 3, 5)", ticketId);
  });

  it('needs sign-in', async () => {
    expect((await request(app).get(`/api/tickets/${ticketId}`)).status).toBe(401);
  });

  it('returns a closed ticket with its runs oldest first and its media', async () => {
    const res = await request(app).get(`/api/tickets/${ticketId}`).set('cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.ticket).toMatchObject({ id: ticketId, state: 'closed', mediaCount: 1 });
    expect(res.body.runs.map((r: { id: string }) => r.id)).toEqual(['l-1', 'l-2', 'l-3']);
    expect(res.body.runs.map((r: { agent: string; mode: string; summary: string }) => [r.agent, r.mode, r.summary])).toEqual([
      ['classifier', 'normal', 'Sized M'],
      ['implement', 'normal', 'Built it'],
      ['classifier', 'delta', 'Sized S'],
    ]);
    expect(res.body.media).toMatchObject([{ name: 'shot.png', runId: 'l-2' }]);
    expect(Object.keys(res.body).sort()).toEqual(Object.keys((OPENAPI.components.schemas.TicketLifecycle as { properties: object }).properties).sort());
  });

  it('rejects bad and unknown ids', async () => {
    expect((await request(app).get('/api/tickets/abc').set('cookie', cookie)).status).toBe(400);
    expect((await request(app).get('/api/tickets/99999').set('cookie', cookie)).status).toBe(404);
  });
});

describe('dependencies', () => {
  const graphOf = (body: { repo: string }[], repo: string) => body.find((g) => g.repo === repo) as any;

  beforeAll(() => {
    const conn = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('vcs', 'github', 'GH deps', '{}', '', 'ok', 0, 0)").lastInsertRowid);
    const addRepo = (name: string) => Number(run("INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled) VALUES (?, ?, 'main', 'u', 1)", conn, name).lastInsertRowid);
    const deps = addRepo('me/deps');
    const lib = addRepo('me/lib');
    addRepo('me/nolinks');
    const addTicket = (repo: number, n: number, title: string, state = 'open') =>
      Number(run("INSERT INTO tickets (repo_id, number, title, body, url, author, state, labels, updated_at) VALUES (?, ?, ?, '', ?, 'me', ?, '[]', 'x')", repo, n, title, `https://github.com/x/${n}`, state).lastInsertRowid);
    const one2 = addTicket(deps, 1, 'Build the API', 'closed');
    const two = addTicket(deps, 2, 'Use the API');
    run(`UPDATE tickets SET blocked_by = '["me/lib#5"]' WHERE id = ?`, two);
    addTicket(lib, 5, 'Shared parser', 'closed');
    const link = (ticket: number, repo: string, n: number, state: string, title: string | null = null) =>
      run('INSERT INTO ticket_links (ticket_id, blocker_repo, blocker_number, blocker_title, blocker_url, blocker_state) VALUES (?, ?, ?, ?, ?, ?)', ticket, repo, n, title, `https://github.com/${repo}/issues/${n}`, state);
    link(two, 'me/deps', 1, 'open'); // stale: the ticket row says closed
    link(two, 'Me/Lib', 5, 'open');
    link(two, 'me/lib', 5, 'open'); // the same link, spelled differently: shown once
    link(one2, 'stranger/tool', 7, 'closed', 'Fix the tool');
    publish('tickets');
  });

  it('builds the priority graph once per request, and again only after tickets or repos change', async () => {
    await new Promise((r) => setTimeout(r, 600)); // let allocation passes that earlier writes kick() (500 ms later) finish
    publish('tickets');
    graphBuilds.count = 0;
    expect((await request(app).get('/api/dependencies').set('cookie', cookie)).status).toBe(200);
    expect(graphBuilds.count).toBe(1);
    await request(app).get('/api/dependencies').set('cookie', cookie);
    await request(app).get('/api/tickets').set('cookie', cookie);
    expect(graphBuilds.count).toBe(1);
    publish('runs');
    await request(app).get('/api/dependencies').set('cookie', cookie);
    expect(graphBuilds.count).toBe(1);
    publish('tickets');
    await request(app).get('/api/dependencies').set('cookie', cookie);
    expect(graphBuilds.count).toBe(2);
    publish('repos');
    await request(app).get('/api/dependencies').set('cookie', cookie);
    expect(graphBuilds.count).toBe(3);
  });

  it('needs sign-in', async () => {
    expect((await request(app).get('/api/dependencies')).status).toBe(401);
  });

  it('returns both ends of every link, with Workshop tickets in any enabled repo', async () => {
    const res = await request(app).get('/api/dependencies').set('cookie', cookie);
    expect(res.status).toBe(200);
    const g = graphOf(res.body, 'me/deps');
    expect(g.edges).toEqual([
      { blocker: 'stranger/tool#7', ticket: '#1' },
      { blocker: '#1', ticket: '#2' },
      { blocker: 'me/lib#5', ticket: '#2' },
    ]);
    expect(g.nodes.map((n: { ref: string }) => n.ref)).toEqual(['#1', '#2', 'me/lib#5', 'stranger/tool#7']);
    const node = (ref: string) => g.nodes.find((n: { ref: string }) => n.ref === ref);
    expect(node('#1')).toMatchObject({ state: 'closed', title: 'Build the API', ticket: { number: 1, repo: 'me/deps' } });
    expect(node('me/lib#5')).toMatchObject({ state: 'closed', ticket: { repo: 'me/lib', number: 5 } });
    expect(node('stranger/tool#7')).toEqual({ ref: 'stranger/tool#7', number: 7, title: 'Fix the tool', url: 'https://github.com/stranger/tool/issues/7', state: 'closed', held: false, ticket: null });
    expect(node('#2')).toMatchObject({ held: true });
    expect(Object.keys(g).sort()).toEqual(Object.keys((OPENAPI.components.schemas.DependencyGraph as { properties: object }).properties).sort());
    expect(Object.keys(node('#1')).sort()).toEqual(Object.keys((OPENAPI.components.schemas.DependencyNode as { properties: object }).properties).sort());
  });

  it('keeps only web addresses as link URLs', async () => {
    const id = one<{ id: number }>("SELECT t.id FROM tickets t JOIN repos r ON r.id = t.repo_id WHERE r.full_name = 'me/lib' AND t.number = 5")!.id;
    expect(setLinks(getTicket(id)!, [{ repo: 'evil/repo', number: 3, state: 'open', url: 'javascript:alert(1)' }])).toBe(true);
    expect(setLinks(getTicket(id)!, [{ repo: 'evil/repo', number: 3, state: 'open', url: 'javascript:alert(1)' }])).toBe(false);
    const res = await request(app).get('/api/dependencies').set('cookie', cookie);
    expect(graphOf(res.body, 'me/lib').nodes.find((n: { ref: string }) => n.ref === 'evil/repo#3').url).toBe('https://github.com/evil/repo/issues/3');
    setLinks(getTicket(id)!, []);
  });

  it('lists a repo without links with empty arrays', async () => {
    const res = await request(app).get('/api/dependencies').set('cookie', cookie);
    expect(graphOf(res.body, 'me/nolinks')).toMatchObject({ nodes: [], edges: [] });
    expect(graphOf(res.body, 'me/lib')).toMatchObject({ nodes: [], edges: [] });
  });
});

describe('OpenAPI', () => {
  const routes = (apiRouter.stack as unknown as { route?: { path: string; methods: Record<string, boolean> } }[])
    .filter((l) => l.route)
    .flatMap((l) => Object.keys(l.route!.methods).map((m) => `${m} ${l.route!.path.replace(/:(\w+)/g, '{$1}')}`));
  const documented = Object.entries(OPENAPI.paths).flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m} ${path}`));

  it('documents every route and nothing else', () => {
    expect(documented.sort()).toEqual(routes.sort());
  });

  it('is served', async () => {
    const res = await request(app).get('/api/openapi.json').set('cookie', cookie);
    expect(res.body.openapi).toBe('3.1.0');
  });

  it.each([
    ['/overview', 'Overview'],
    ['/status', 'StatusSummary'],
    ['/settings', 'Settings'],
    ['/usage', 'Usage'],
    ['/usage/lifetime', 'LifetimeSpend'],
    ['/tasks', 'TasksView'],
    ['/usage/history?range=all', 'UsageHistory'],
  ])('%s matches its schema fields', async (path, name) => {
    const res = await request(app).get(`/api${path}`).set('cookie', cookie);
    const props = Object.keys((OPENAPI.components.schemas[name] as { properties: object }).properties);
    expect(Object.keys(res.body).sort()).toEqual(props.sort());
  });

  it('describes the ticket state request body', () => {
    const op = OPENAPI.paths['/tickets/{id}/state'].put as { requestBody: { content: Record<string, { schema: unknown }> } };
    expect(Object.values(op.requestBody.content)[0].schema).toEqual({ $ref: '#/components/schemas/TicketStatePatch' });
    const patch = OPENAPI.components.schemas.TicketStatePatch as { properties: object; required: string[] };
    expect(Object.keys(patch.properties).sort()).toEqual(['failed', 'needsInfo', 'size', 'skip', 'stage']);
    expect(patch.required).toEqual([]);
  });

  it('/agents matches its schema fields', async () => {
    const res = await request(app).get('/api/agents').set('cookie', cookie);
    const props = Object.keys((OPENAPI.components.schemas.AgentClassView as { properties: object }).properties);
    expect(Object.keys(res.body[0]).sort()).toEqual(props.sort());
  });
});

describe('tasks', () => {
  let repo = 0;
  let task = 0;
  let closedTask = 0;
  const post = (body: object) => request(app).post('/api/tasks').set('cookie', cookie).send(body);
  const follow = (id: number, body: object) => request(app).post(`/api/tasks/${id}/runs`).set('cookie', cookie).send(body);
  const close = (id: number, body: object) => request(app).put(`/api/tasks/${id}/closed`).set('cookie', cookie).send(body);

  beforeAll(() => {
    const conn = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('vcs', 'github', 'GH tasks', '{}', '', 'ok', 0, 0)").lastInsertRowid);
    repo = Number(run("INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled) VALUES (?, 'me/tasks', 'main', 'https://github.com/me/tasks', 0)", conn).lastInsertRowid);
    task = Number(
      run("INSERT INTO tasks (repo_id, title, body, branch, pushed, created_at, updated_at) VALUES (?, 'Look into the slow sync', 'It takes minutes.', 'workshop/task-x-look', 1, 1, 10)", repo).lastInsertRowid,
    );
    closedTask = Number(run("INSERT INTO tasks (repo_id, title, body, branch, closed_at, created_at, updated_at) VALUES (?, 'Old', 'Done.', 'workshop/task-y-old', 5, 1, 20)", repo).lastInsertRowid);
    const ins = `INSERT INTO runs (id, task_id, repo_id, prompt, agent, attempt, model, billing, status, result, summary, started_at, ended_at) VALUES (?, ?, ?, ?, ?, 1, 'm', 'subscription', ?, ?, ?, ?, ?)`;
    run(ins, 'task-run-2', task, repo, 'Fix it.', 'implement', 'running', null, null, 7, null);
    run(ins, 'task-run-1', task, repo, null, 'task', 'succeeded', JSON.stringify({ outcome: 'needs_info', summary: 'It polls.', questions: ['Webhooks?'] }), 'It polls.', 5, 6);
  });

  it('refuses a model no connection offers when starting another agent', async () => {
    const res = await follow(task, { agent: 'implement', model: 'no-such-model' });
    expect([res.status, res.body.error]).toEqual([400, 'No connection offers the model "no-such-model". Choose one from the list.']);
    const bad = await follow(task, { agent: 'implement', model: 7 });
    expect([bad.status, bad.body.error]).toEqual([400, 'model must be text.']);
  });

  it('lists repositories, agents and tasks, open ones first', async () => {
    const res = await request(app).get('/api/tasks').set('cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.repos).toContainEqual({ id: repo, fullName: 'me/tasks' });
    expect(res.body.agents).toEqual(['task', 'design', 'design-review', 'implement', 'build', 'code-review']);
    expect(res.body.tasks.map((t: { id: number }) => t.id)).toEqual([task, closedTask]);
    expect(res.body.tasks[0]).toMatchObject({
      id: task,
      repo: 'me/tasks',
      title: 'Look into the slow sync',
      closed: false,
      branch: 'workshop/task-x-look',
      branchUrl: 'https://github.com/me/tasks/tree/workshop/task-x-look',
      runs: 2,
      latest: { id: 'task-run-2', agent: 'implement', prompt: 'Fix it.', result: null },
    });
    expect(res.body.tasks[1]).toMatchObject({ closed: true, branchUrl: null, runs: 0, latest: null });
    expect(Object.keys(res.body.tasks[0]).sort()).toEqual(Object.keys((OPENAPI.components.schemas.TaskSummary as { properties: object }).properties).sort());
  });

  it('sets and removes the ignore-limits flag, and refuses it on a closed task', async () => {
    const bypass = (id: number, body: object) => request(app).put(`/api/tasks/${id}/bypass-limits`).set('cookie', cookie).send(body);
    expect((await bypass(task, { bypassLimits: 'yes' })).status).toBe(400);
    expect((await bypass(99999, { bypassLimits: true })).status).toBe(404);
    const on = await bypass(task, { bypassLimits: true });
    expect(on.status).toBe(200);
    expect(on.body.bypassLimits).toBe(true);
    expect((await request(app).get(`/api/tasks/${task}`).set('cookie', cookie)).body.bypassLimits).toBe(true);
    const off = await bypass(task, { bypassLimits: false });
    expect(off.body.bypassLimits).toBe(false);

    const refused = await bypass(closedTask, { bypassLimits: true });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('Reopen this task first.');
    run('UPDATE tasks SET bypass_limits = 1 WHERE id = ?', closedTask);
    const removed = await bypass(closedTask, { bypassLimits: false });
    expect(removed.status).toBe(200);
    expect(removed.body.bypassLimits).toBe(false);
  });

  it('lists the skills Workshop ships, and lets a task choose them', async () => {
    const list = await request(app).get('/api/tasks').set('cookie', cookie);
    expect(list.body.skills).toEqual([{ name: 'example', description: 'An example skill for tests.' }]);
    expect(list.body.tasks[0].skills).toEqual([]);
    const before = Number(one<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n);
    const nope = await post({ repoId: repo, body: 'Do it', skills: ['example', 'nope'] });
    expect([nope.status, nope.body.error]).toEqual([400, 'Workshop has no skill called "nope". Available skills: example.']);
    for (const skills of ['example', [1], Array(21).fill('example')]) {
      const bad = await post({ repoId: repo, body: 'Do it', skills });
      expect([bad.status, bad.body.error]).toEqual([400, 'skills must be a list of skill names.']);
    }
    expect(Number(one<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n)).toBe(before);
  });

  it('shows one task with its runs oldest first, each with its outcome and no ticket fields', async () => {
    const res = await request(app).get(`/api/tasks/${task}`).set('cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: task, body: 'It takes minutes.', latest: { id: 'task-run-2' } });
    expect(Object.keys(res.body).sort()).toEqual(Object.keys((OPENAPI.components.schemas.TaskView as { properties: object }).properties).sort());
    expect(res.body.runs.map((r: { id: string }) => r.id)).toEqual(['task-run-1', 'task-run-2']);
    expect(res.body.runs[0]).toMatchObject({
      ticketId: null,
      ticket: null,
      ticketTitle: null,
      ticketUrl: null,
      repo: 'me/tasks',
      task: { id: task, title: 'Look into the slow sync' },
      prompt: null,
      result: { outcome: 'needs_info', summary: 'It polls.', questions: ['Webhooks?'], tests: null, findings: [] },
    });
    expect(Object.keys(res.body.runs[0]).sort()).toEqual(Object.keys((OPENAPI.components.schemas.RunView as { properties: object }).properties).sort());
    // Task runs show among the runs too.
    expect((await request(app).get('/api/runs').set('cookie', cookie)).body.map((r: { id: string }) => r.id)).toContain('task-run-1');
    const missing = await request(app).get('/api/tasks/99999').set('cookie', cookie);
    expect([missing.status, missing.body.error]).toEqual([404, 'Task not found.']);
  });

  it.each([
    [{ body: 'Do it' }, 'Repository id must be a whole number'],
    [{ repoId: 'x', body: 'Do it' }, 'Repository id must be a whole number'],
    [{ repoId: 1 }, 'Describe the task for the agent.'],
    [{ repoId: 1, body: '   ' }, 'Describe the task for the agent.'],
    [{ repoId: 1, body: 'x'.repeat(20_001) }, 'Describe the task in under 20,000 characters.'],
    [{ repoId: 1, body: 7 }, 'Describe the task for the agent.'],
    [{ repoId: 1, body: 'Do it', title: 'x'.repeat(201) }, 'Keep the title under 200 characters.'],
    [{ repoId: 1, body: 'Do it', title: 3 }, 'title must be text.'],
    [{ repoId: 1, body: 'Do it', browser: 'yes' }, 'Say whether the agent gets a browser: browser must be true or false.'],
    [{ repoId: 1, body: 'Do it', openPullRequest: 'yes' }, 'Say whether to open a pull request: openPullRequest must be true or false.'],
    [{ repoId: 1, body: 'Do it', agent: 'nobody' }, 'Choose one of these agents: Task, Design, Design adversary, Implementation, Build, Code reviewer.'],
    [{ repoId: 1, body: 'Do it', agent: 'classifier' }, 'Choose one of these agents'],
  ])('refuses to create %j', async (body, message) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain(message);
  });

  it('refuses an unknown repository, and says why it cannot start one now, storing nothing', async () => {
    const before = one<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n;
    const unknown = await post({ repoId: 99_999, body: 'Do it' });
    expect([unknown.status, unknown.body.error]).toEqual([404, 'Repository not found.']);
    const refused = await post({ repoId: repo, body: 'Do it', browser: true });
    expect([refused.status, refused.body.error]).toEqual([409, "Can't start the agent yet: Choose a model for Task on the Agents page."]);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n).toBe(before);
  });

  it.each([
    [{}, 'Choose one of these agents'],
    [{ agent: 'merge' }, 'Choose one of these agents'],
    [{ agent: 'task', prompt: 5 }, 'prompt must be text.'],
    [{ agent: 'task', prompt: 'x'.repeat(20_001) }, 'Keep the instructions under 20,000 characters.'],
    [{ agent: 'task', browser: 1 }, 'Say whether the agent gets a browser: browser must be true or false.'],
  ])('refuses to start a run with %j', async (body, message) => {
    const res = await follow(task, body);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain(message);
  });

  it('refuses a run on an unknown, busy or closed task', async () => {
    expect((await follow(99_999, { agent: 'task' })).status).toBe(404);
    const busy = await follow(task, { agent: 'implement', prompt: 'Again' });
    expect([busy.status, busy.body.error]).toEqual([409, 'An agent is already working on this task.']);
    const closed = await follow(closedTask, { agent: 'task' });
    expect([closed.status, closed.body.error]).toEqual([409, 'Reopen this task to start another agent.']);
  });

  it('closes and reopens a task, but not while an agent works on it', async () => {
    const bad = await close(closedTask, { closed: 'yes' });
    expect([bad.status, bad.body.error]).toEqual([400, 'Say whether the task is closed: closed must be true or false.']);
    expect((await close(99_999, { closed: true })).status).toBe(404);
    const busy = await close(task, { closed: true });
    expect([busy.status, busy.body.error]).toEqual([409, 'Stop the running agent before closing this task.']);
    const reopened = await close(closedTask, { closed: false });
    expect(reopened.status).toBe(200);
    expect(reopened.body).toMatchObject({ id: closedTask, closed: false });
    const again = await close(closedTask, { closed: true });
    expect(again.body.closed).toBe(true);
  });

  it('lists a task under Needs you once its agent finishes, until another starts or you close it (#249)', async () => {
    const needsYou = async () => (await request(app).get('/api/overview').set('cookie', cookie)).body.needsYouTasks as { id: number; latest: { id: string } }[];
    const ids = async () => (await needsYou()).map((t) => t.id);
    const fresh = Number(run("INSERT INTO tasks (repo_id, title, body, branch, created_at, updated_at) VALUES (?, 'Review me', 'Now.', 'workshop/task-z-review', 1, 1)", repo).lastInsertRowid);
    const ins = "INSERT INTO runs (id, task_id, repo_id, agent, attempt, model, billing, status, started_at) VALUES (?, ?, ?, 'task', 1, 'm', 'subscription', ?, ?)";
    const set = (id: string, status: string) => run('UPDATE runs SET status = ? WHERE id = ?', status, id);
    try {
      expect(await ids()).toEqual([]); // no agent has run on it, and an agent is working on the other task
      run(ins, 'review-1', fresh, repo, 'running', 1);
      for (const status of ['queued', 'starting', 'running', 'publishing', 'paused']) {
        set('review-1', status);
        expect(await ids(), status).toEqual([]);
      }
      for (const status of ['failed', 'cancelled', 'lost', 'succeeded']) {
        set('review-1', status);
        expect(await ids(), status).toEqual([fresh]);
      }
      expect(Object.keys((await needsYou())[0]).sort()).toEqual(Object.keys((OPENAPI.components.schemas.TaskSummary as { properties: object }).properties).sort());

      // Relaunched: it leaves while the new agent is queued or working, and comes back with that agent's outcome.
      run(ins, 'review-2', fresh, repo, 'queued', 2);
      expect(await ids()).toEqual([]);
      set('review-2', 'succeeded');
      expect(await needsYou()).toMatchObject([{ id: fresh, latest: { id: 'review-2' } }]);

      expect((await close(fresh, { closed: true })).status).toBe(200);
      expect(await ids()).toEqual([]);
    } finally {
      run('DELETE FROM runs WHERE task_id = ?', fresh);
      run('DELETE FROM tasks WHERE id = ?', fresh);
    }
  });

  it('queues a run when no host is free and answers 202 with it', async () => {
    const key = createConnection('model', 'anthropic', 'Tasks key', {}, { apiKey: 'sk-ant-api-tasks' });
    const savedAgent = one<{ model: string | null; billing: string }>("SELECT model, billing FROM agent_classes WHERE name = 'task'")!;
    run("UPDATE agent_classes SET model = 'claude-opus-5-5', billing = 'api' WHERE name = 'task'");
    const hosts = all<{ id: number; status: string }>("SELECT id, status FROM connections WHERE kind = 'environment'");
    run("UPDATE connections SET status = 'error' WHERE kind = 'environment'");
    const host = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('environment', 'docker', 'Offline box', '{}', '', 'error', 0, 0)").lastInsertRowid);
    const fresh = Number(run("INSERT INTO tasks (repo_id, title, body, branch, created_at, updated_at) VALUES (?, 'Wait for a host', 'Later.', 'workshop/task-z-wait', 1, 1)", repo).lastInsertRowid);
    try {
      // With no host connected at all, nothing could ever start it, so it's refused.
      run('DELETE FROM connections WHERE id = ?', host);
      const none = all<{ id: number }>("SELECT id FROM connections WHERE kind = 'environment'").length === 0;
      if (none) {
        const refused = await follow(fresh, { agent: 'task' });
        expect([refused.status, refused.body.error]).toEqual([409, "Can't start the agent yet: No agent hosts connected."]);
      }
      run("INSERT INTO connections (id, kind, provider, name, config, secret, status, created_at, updated_at) VALUES (?, 'environment', 'docker', 'Offline box', '{}', '', 'error', 0, 0)", host);
      const res = await follow(fresh, { agent: 'task', prompt: 'Go.' });
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ status: 'queued', queueReason: 'Every agent host is busy or offline', environment: null, prompt: 'Go.' });
      expect(Object.keys(res.body).sort()).toEqual(Object.keys((OPENAPI.components.schemas.RunView as { properties: object }).properties).sort());
      const overview = await request(app).get('/api/overview').set('cookie', cookie);
      expect(overview.body.queuedRuns.map((r: { id: string }) => r.id)).toEqual([res.body.id]);
      expect(Object.keys(overview.body).sort()).toEqual(Object.keys((OPENAPI.components.schemas.Overview as { properties: object }).properties).sort());
      const again = await follow(fresh, { agent: 'task' });
      expect([again.status, again.body.error]).toEqual([409, 'An agent is already working on this task.']);
      const paused = await request(app).post(`/api/runs/${res.body.id}/pause`).set('cookie', cookie).send({});
      expect([paused.status, paused.body.error]).toEqual([409, "This agent hasn't started yet. Cancel it instead."]);
      // Closing the task cancels the queued run.
      expect((await close(fresh, { closed: true })).status).toBe(200);
      expect(one<{ status: string }>('SELECT status FROM runs WHERE id = ?', res.body.id)!.status).toBe('cancelled');
    } finally {
      for (const h of hosts) run('UPDATE connections SET status = ? WHERE id = ?', h.status, h.id);
      run('UPDATE agent_classes SET model = ?, billing = ? WHERE name = ?', savedAgent.model, savedAgent.billing, 'task');
      run('DELETE FROM runs WHERE task_id = ?', fresh);
      run('DELETE FROM tasks WHERE id = ?', fresh);
      run('DELETE FROM connections WHERE id IN (?, ?)', key, host);
    }
  });

  it('starts the Build agent on a task (#231)', async () => {
    const savedAgent = one<{ model: string | null; billing: string }>("SELECT model, billing FROM agent_classes WHERE name = 'build'")!;
    run("UPDATE agent_classes SET model = 'claude-opus-5-5', billing = 'api' WHERE name = 'build'");
    const key = createConnection('model', 'anthropic', 'Build key', {}, { apiKey: 'sk-ant-api-build' });
    const hosts = all<{ id: number; status: string }>("SELECT id, status FROM connections WHERE kind = 'environment'");
    run("UPDATE connections SET status = 'error' WHERE kind = 'environment'");
    const host = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('environment', 'docker', 'Offline box', '{}', '', 'error', 0, 0)").lastInsertRowid);
    const fresh = Number(run("INSERT INTO tasks (repo_id, title, body, branch, created_at, updated_at) VALUES (?, 'Build it', 'Later.', 'workshop/task-z-build', 1, 1)", repo).lastInsertRowid);
    try {
      const res = await follow(fresh, { agent: 'build', prompt: 'Go.' });
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ agent: 'build', status: 'queued' });
      expect((await close(fresh, { closed: true })).status).toBe(200);
    } finally {
      for (const h of hosts) run('UPDATE connections SET status = ? WHERE id = ?', h.status, h.id);
      run('UPDATE agent_classes SET model = ?, billing = ? WHERE name = ?', savedAgent.model, savedAgent.billing, 'build');
      run('DELETE FROM runs WHERE task_id = ?', fresh);
      run('DELETE FROM tasks WHERE id = ?', fresh);
      run('DELETE FROM connections WHERE id IN (?, ?)', key, host);
    }
  });

  it('turns a task\'s pull request on and off', async () => {
    const put = (id: number, body: object) => request(app).put(`/api/tasks/${id}/open-pull-request`).set('cookie', cookie).send(body);
    const bad = await put(closedTask, { openPullRequest: 'yes' });
    expect([bad.status, bad.body.error]).toEqual([400, 'Say whether to open a pull request: openPullRequest must be true or false.']);
    expect((await put(99_999, { openPullRequest: true })).status).toBe(404);
    const on = await put(closedTask, { openPullRequest: true });
    expect([on.status, on.body.openPullRequest, on.body.pullRequestUrl]).toEqual([200, true, null]);
    expect(one<{ open_pr: number }>('SELECT open_pr FROM tasks WHERE id = ?', closedTask)!.open_pr).toBe(1);
    expect((await put(closedTask, { openPullRequest: false })).body.openPullRequest).toBe(false);
  });

  it('accepts openPullRequest on create (the flag is stored in the pipeline tests)', async () => {
    // The gate refuses (no model), so the body got past validation.
    const res = await post({ repoId: repo, body: 'Do it', openPullRequest: true });
    expect(res.status).toBe(409);
  });

  it('keeps a read-only token to reading', async () => {
    const token = (await request(app).post('/api/tokens').set('cookie', cookie).send({ name: 'tasks', scope: 'read' })).body.token;
    const auth = { authorization: `Bearer ${token}` };
    expect((await request(app).post('/api/tasks').set(auth).send({ repoId: repo, body: 'Do it' })).status).toBe(403);
    expect((await request(app).post(`/api/tasks/${task}/runs`).set(auth).send({ agent: 'task' })).status).toBe(403);
    expect((await request(app).put(`/api/tasks/${task}/closed`).set(auth).send({ closed: true })).status).toBe(403);
    expect((await request(app).put(`/api/tasks/${task}/open-pull-request`).set(auth).send({ openPullRequest: true })).status).toBe(403);
    expect((await request(app).get('/api/tasks').set(auth)).status).toBe(200);
    expect((await request(app).get(`/api/tasks/${task}`).set(auth)).status).toBe(200);
  });

  describe('loading a ticket batch', () => {
    const tickets = JSON.stringify([{ id: 'a', title: 'A', body: 'Do a', deps: [] }]);
    const url = (id: string, taskId = task) => `/api/tasks/${taskId}/runs/${id}/tickets`;
    const go = (id: string, taskId = task) => request(app).post(url(id, taskId)).set('cookie', cookie);
    const batch = (id: string, errors: string | null = null, status = 'idle') => run('INSERT OR REPLACE INTO run_batches (run_id, tickets, errors, load_status, created_at) VALUES (?, ?, ?, ?, 1)', id, tickets, errors, status);

    beforeEach(() => {
      started.length = 0;
      run('DELETE FROM run_batches');
    });

    it('refuses an unknown task, an unknown run and a run from another task', async () => {
      batch('task-run-1');
      expect((await go('task-run-1', 99999)).status).toBe(404);
      expect((await go('nope')).status).toBe(404);
      expect((await go('task-run-1', closedTask)).body.error).toBe('Run not found.');
    });

    it('refuses a run that is still going', async () => {
      batch('task-run-2');
      const res = await go('task-run-2');
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('The run is still going. Load its tickets once it finishes.');
    });

    it('refuses a run with no batch, and a batch with errors', async () => {
      let res = await go('task-run-1');
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('This run left no ticket batch.');
      batch('task-run-1', JSON.stringify(['a: unknown dependency z']));
      res = await go('task-run-1');
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/has errors/);
      expect(started).toEqual([]);
    });

    it('refuses a batch that is loading or loaded', async () => {
      batch('task-run-1', null, 'loading');
      expect((await go('task-run-1')).body.error).toBe('The tickets are already loading.');
      expect((await go('task-run-1')).status).toBe(409);
      batch('task-run-1', null, 'loaded');
      const res = await go('task-run-1');
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('These tickets are already on GitHub.');
      expect(started).toEqual([]);
    });

    it('refuses a read-only token', async () => {
      batch('task-run-1');
      const token = (await request(app).post('/api/tokens').set('cookie', cookie).send({ name: 'load', scope: 'read' })).body.token;
      const res = await request(app).post(url('task-run-1')).set({ authorization: `Bearer ${token}` });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('This API token is read-only.');
      expect(started).toEqual([]);
    });

    it('starts the load of a valid batch, and again after a failure', async () => {
      batch('task-run-1');
      const res = await go('task-run-1');
      expect(res.status).toBe(202);
      expect(res.body.batch).toMatchObject({ status: 'idle', errors: [], error: null, waitingUntil: null });
      batch('task-run-1', null, 'failed');
      expect((await go('task-run-1')).status).toBe(202);
      expect(started).toEqual(['task-run-1', 'task-run-1']);
    });
  });
});

describe('lockout', () => {
  it('locks sign-in after 5 failures', async () => {
    for (let i = 0; i < 5; i++) await request(app).post('/api/auth/login').send({ password: 'wrong' });
    const res = await request(app).post('/api/auth/login').send({ password: PASSWORD, code: '000000' });
    expect(res.status).toBe(429);
    expect(res.body.error).toMatch(/Try again in 15 minutes/);
  });
});

describe('pushing a ticket by hand', () => {
  const push = (id: number | string, scope?: string) => request(app).post(`/api/tickets/${id}/push`).set('cookie', cookie).send({ scope });

  it('validates, refuses what cannot run, then sets and cancels a push', async () => {
    const { run } = await import('../src/db.ts');
    run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('vcs', 'github', 'GitHub', '{}', '', 'ok', 0, 0)");
    run("INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled) VALUES (1, 'me/pushed', 'main', 'u', 1)");
    await request(app).put('/api/settings').set('cookie', cookie).send({ authors: ['me'] });
    run("INSERT INTO tickets (repo_id, number, title, body, url, author, state, labels, updated_at) VALUES (1, 4, 'T', '', 'u', 'me', 'open', '[\"workshop/stage:implement\"]', 'x')");
    const id = (await import('../src/db.ts')).one<{ id: number }>('SELECT id FROM tickets WHERE number = 4')!.id;

    expect((await push(id, 'sideways')).status).toBe(400);
    expect((await push(9999, 'stage')).status).toBe(404);

    const ok = await push(id, 'lifecycle');
    expect(ok.status).toBe(200);
    expect(ok.body.push).toBe('lifecycle');

    const cleared = await request(app).delete(`/api/tickets/${id}/push`).set('cookie', cookie);
    expect(cleared.body.push).toBeNull();

    run("UPDATE tickets SET labels = '[\"workshop/stage:pr-review\"]' WHERE id = ?", id);
    const refused = await push(id, 'stage');
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/waiting for your review/);
  });
});

describe('agent host availability', () => {
  it('switches a host off and on, and reports it in the overview', async () => {
    const { run, one } = await import('../src/db.ts');
    run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('environment', 'docker', 'Box', '{\"slots\":2}', '', 'ok', 0, 0)");
    const id = one<{ id: number }>("SELECT id FROM connections WHERE name = 'Box'")!.id;
    const put = (body: object, c: string | null = cookie) => request(app).put(`/api/hosts/${id}`).set('cookie', c ?? '').send(body);

    const hosts = async () => (await request(app).get('/api/overview').set('cookie', cookie)).body.hosts;
    expect(await hosts()).toMatchObject([{ id, available: true, slots: 2 }]);

    const off = await put({ available: false });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ id, available: false, status: 'ok', slots: 2 });
    expect(await hosts()).toMatchObject([{ id, available: false }]);
    expect((await put({ available: true })).body.available).toBe(true);

    expect((await put({ available: 'no' })).status).toBe(400);
    expect((await request(app).put('/api/hosts/9999').set('cookie', cookie).send({ available: false })).status).toBe(404);
    expect((await request(app).put('/api/hosts/1').set('cookie', cookie).send({ available: false })).status).toBe(404);
  });
});

describe('agent host schedules', () => {
  it('sets, reads and removes a schedule and keeps the host switch', async () => {
    const { run, one } = await import('../src/db.ts');
    run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('environment', 'docker', 'Night box', '{\"slots\":1}', '', 'ok', 0, 0)");
    const id = one<{ id: number }>("SELECT id FROM connections WHERE name = 'Night box'")!.id;
    const url = `/api/hosts/${id}/schedule`;
    const put = (body: object) => request(app).put(url).set('cookie', cookie).send(body);
    const mine = async (path = '/api/hosts') => {
      const body = (await request(app).get(path).set('cookie', cookie)).body;
      return (Array.isArray(body) ? body : body.hosts).find((h: { id: number }) => h.id === id);
    };

    await request(app).put(`/api/hosts/${id}`).set('cookie', cookie).send({ available: false });
    expect(await mine()).toMatchObject({ schedule: null, inSchedule: true });

    const all = await put({ days: [3, 1, 3], start: '00:00', end: '00:00' });
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({ id, available: false, schedule: { days: [1, 3], start: '00:00', end: '00:00', timezone: null } });
    expect(await mine('/api/overview')).toMatchObject({ schedule: { days: [1, 3] }, available: false });

    const none = await put({ days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '09:01', timezone: 'UTC', extra: 1 });
    expect(none.body.schedule).toEqual({ days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '09:01', timezone: 'UTC' });
    expect(typeof none.body.inSchedule).toBe('boolean');

    const removed = await request(app).delete(url).set('cookie', cookie);
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ schedule: null, inSchedule: true, available: false });
    expect((await request(app).delete(url).set('cookie', cookie)).status).toBe(200);
  });

  it('refuses a bad schedule with a readable message', async () => {
    const { run, one } = await import('../src/db.ts');
    run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('environment', 'docker', 'Box 2', '{}', '', 'ok', 0, 0)");
    const id = one<{ id: number }>("SELECT id FROM connections WHERE name = 'Box 2'")!.id;
    const ok = { days: [1], start: '09:00', end: '17:00' };
    const put = (body: object) => request(app).put(`/api/hosts/${id}/schedule`).set('cookie', cookie).send(body);
    const cases: [object, string][] = [
      [{ ...ok, days: [] }, 'Choose at least one day. To stop new agents on this host, switch it off instead.'],
      [{ ...ok, days: [7] }, 'Days must be numbers from 0 (Sunday) to 6.'],
      [{ ...ok, days: undefined }, 'Days must be numbers from 0 (Sunday) to 6.'],
      [{ ...ok, start: '9:00' }, 'Times must be HH:MM, e.g. 22:00.'],
      [{ ...ok, end: undefined }, 'Times must be HH:MM, e.g. 22:00.'],
      [{ ...ok, timezone: 'Mars/Base' }, '"Mars/Base" isn\'t a time zone. Use a name like Australia/Melbourne.'],
    ];
    for (const [body, error] of cases) {
      const res = await put(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(error);
    }
    expect((await request(app).put('/api/hosts/9999/schedule').set('cookie', cookie).send(ok)).status).toBe(404);
    expect((await request(app).put('/api/hosts/1/schedule').set('cookie', cookie).send(ok)).status).toBe(404);
    expect((await request(app).delete('/api/hosts/9999/schedule').set('cookie', cookie)).status).toBe(404);
    expect((await request(app).put(`/api/hosts/${id}/schedule`).send(ok)).status).toBeGreaterThanOrEqual(401);
    const spec = (await request(app).get('/api/openapi.json').set('cookie', cookie)).body;
    if (spec.paths) expect(Object.keys(spec.paths)).toContain('/hosts/{id}/schedule');
  });
});

describe('AI model order', () => {
  it('puts Claude connections in your order and refuses an incomplete list', async () => {
    const { run, all } = await import('../src/db.ts');
    const add = (name: string, position: number) =>
      Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at, position) VALUES ('model', 'anthropic', ?, '{}', '', 'ok', 0, 0, ?)", name, position).lastInsertRowid);
    const ids = all<{ id: number }>("SELECT id FROM connections WHERE kind = 'model'").map((r) => r.id);
    const a = add('First', 100);
    const b = add('Second', 101);
    const put = (body: object) => request(app).put('/api/connections/order').set('cookie', cookie).send(body);
    const names = async () => ((await request(app).get('/api/connections').set('cookie', cookie)).body as { kind: string; name: string }[]).filter((c) => c.kind === 'model').map((c) => c.name);

    expect((await names()).slice(-2)).toEqual(['First', 'Second']);
    expect((await put({ ids: [b, a, ...ids] })).status).toBe(200);
    expect((await names()).slice(0, 2)).toEqual(['Second', 'First']);
    for (const bad of [[b], [b, a, a, ...ids], [b, a, 9999, ...ids], 'x']) {
      const res = await put({ ids: bad });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('List every AI model connection exactly once.');
    }
    run('DELETE FROM connections WHERE id IN (?, ?)', a, b);
  });
});

describe('models a task can start on', () => {
  it('leaves out paused connections and lists the best model first with ?usable=1', async () => {
    const { run } = await import('../src/db.ts');
    const id = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, paused, created_at, updated_at) VALUES ('model', 'anthropic', 'Idle', '{\"customModels\":\"idle-only-model\"}', '', 'ok', 1, 0, 0)").lastInsertRowid);
    const live = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('model', 'anthropic', 'Live', '{}', '', 'ok', 0, 0)").lastInsertRowid);
    try {
      const get = (q: string) => request(app).get(`/api/models${q}`).set('cookie', cookie);
      const all = (await get('')).body.map((m: { id: string }) => m.id);
      expect(all).toContain('idle-only-model');
      const usable = (await get('?usable=1')).body.map((m: { id: string }) => m.id);
      expect(usable).not.toContain('idle-only-model');
      expect(usable.indexOf('claude-fable-5-2')).toBeLessThan(usable.indexOf('claude-opus-5-5'));
      expect(usable.indexOf('claude-opus-5-5')).toBeLessThan(usable.indexOf('claude-sonnet-5-5'));
      expect(usable.indexOf('claude-sonnet-5-5')).toBeLessThan(usable.indexOf('claude-haiku-5-5'));
    } finally {
      run('DELETE FROM connections WHERE id IN (?, ?)', id, live);
    }
  });
});

describe('pausing an AI model connection', () => {
  it('pauses and resumes a Claude connection, keeping its settings', async () => {
    const { run, one } = await import('../src/db.ts');
    const id = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('model', 'anthropic', 'Spare', '{\"x\":1}', '', 'ok', 0, 0)").lastInsertRowid);
    const put = (target: number, body: object) => request(app).put(`/api/connections/${target}/paused`).set('cookie', cookie).send(body);

    const paused = await put(id, { paused: true });
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ id, paused: true, config: { x: 1 } });
    expect(one<{ paused: number }>('SELECT paused FROM connections WHERE id = ?', id)!.paused).toBe(1);
    expect((await put(id, { paused: false })).body.paused).toBe(false);
    expect((await put(id, { paused: 'yes' })).body.error).toBe('paused must be true or false.');
    const host = one<{ id: number }>("SELECT id FROM connections WHERE kind = 'environment'");
    if (host) expect((await put(host.id, { paused: true })).status).toBe(404);
    expect((await put(999999, { paused: true })).status).toBe(404);
    run('DELETE FROM connections WHERE id = ?', id);
  });
});

describe("changing a ticket's status", () => {
  const put = (id: number | string, body: object) => request(app).put(`/api/tickets/${id}/state`).set('cookie', cookie).send(body);
  const labelsIn = (id: number) => JSON.parse(one<{ labels: string }>('SELECT labels FROM tickets WHERE id = ?', id)!.labels) as string[];
  let id = 0;

  beforeAll(() => {
    run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('tickets', 'github', 'Issues', '{}', '', 'ok', 0, 0)");
    const conn = one<{ id: number }>("SELECT id FROM connections WHERE kind = 'tickets'")!.id;
    run("INSERT INTO repos (vcs_connection_id, ticket_connection_id, full_name, default_branch, url, enabled) VALUES (1, ?, 'me/state', 'main', 'u', 1)", conn);
    const repo = one<{ id: number }>("SELECT id FROM repos WHERE full_name = 'me/state'")!.id;
    run(
      "INSERT INTO tickets (repo_id, number, title, body, url, author, state, labels, failures, updated_at) VALUES (?, 50, 'T', '', 'u', 'me', 'open', ?, 2, 'x')",
      repo,
      JSON.stringify(['bug', 'workshop/stage:design', 'workshop/size:m', 'workshop/failed', 'workshop/running']),
    );
    id = one<{ id: number }>('SELECT id FROM tickets WHERE number = 50')!.id;
  });

  it('validates the body and the ticket', async () => {
    fakeTickets.setLabels = vi.fn();
    expect((await put(id, { stage: 'nowhere' })).status).toBe(400);
    expect((await put(id, { size: 'huge' })).status).toBe(400);
    expect((await put(id, { skip: 'yes' })).status).toBe(400);
    expect((await put(id, {})).status).toBe(400);
    expect((await put(9999, { skip: true })).status).toBe(404);
    expect(fakeTickets.setLabels).not.toHaveBeenCalled();
  });

  it('lists runs waiting to publish apart from the running ones', async () => {
    run("INSERT INTO runs (id, ticket_id, repo_id, agent, attempt, model, billing, status, publish_retry_at, started_at) VALUES ('r-wait', ?, (SELECT repo_id FROM tickets WHERE id = ?1), 'design', 1, 'm', 'subscription', 'publishing', 123, 0)", id);
    try {
      const res = await request(app).get('/api/overview').set('cookie', cookie);
      expect(res.body.running.map((r: { id: string }) => r.id)).not.toContain('r-wait');
      expect(res.body.publishWaiting).toMatchObject([{ id: 'r-wait', publishRetryAt: 123 }]);
    } finally {
      run("DELETE FROM runs WHERE id = 'r-wait'");
    }
  });

  it('refuses while an agent works on the ticket', async () => {
    fakeTickets.setLabels = vi.fn();
    run("INSERT INTO runs (id, ticket_id, repo_id, agent, attempt, model, billing, status, started_at) VALUES ('r-state', ?, (SELECT repo_id FROM tickets WHERE id = ?1), 'design', 1, 'm', 'subscription', 'running', 0)", id);
    const res = await put(id, { skip: true });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/Stop it in the run view first/);
    expect(fakeTickets.setLabels).not.toHaveBeenCalled();
    run("UPDATE runs SET status = 'failed' WHERE id = 'r-state'");
  });

  it('turns a GitHub failure into a readable 502 and changes nothing locally', async () => {
    fakeTickets.setLabels = vi.fn().mockRejectedValue(new Error('rate limited'));
    const before = labelsIn(id);
    const res = await put(id, { skip: true });
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/Couldn't update the labels on GitHub: rate limited/);
    expect(labelsIn(id)).toEqual(before);
  });

  it('changes labels on GitHub, mirrors them, and resets attempts when failed is cleared', async () => {
    fakeTickets.setLabels = vi.fn().mockResolvedValue(undefined);
    const res = await put(id, { stage: 'merge', size: 'l', failed: false });
    expect(res.status).toBe(200);
    const [, number, add, remove] = fakeTickets.setLabels.mock.calls[0];
    expect(number).toBe(50);
    expect([...add].sort()).toEqual(['workshop/size:l', 'workshop/stage:merge']);
    expect([...remove].sort()).toEqual(['workshop/failed', 'workshop/size:m', 'workshop/stage:design']);
    expect(res.body).toMatchObject({ stage: 'merge', size: 'l', failed: false });
    expect(labelsIn(id).sort()).toEqual(['bug', 'workshop/running', 'workshop/size:l', 'workshop/stage:merge']);
    expect(one<{ failures: number }>('SELECT failures FROM tickets WHERE id = ?', id)!.failures).toBe(0);
  });

  it('clears the stored rescue when the ticket leaves reconcile', async () => {
    fakeTickets.setLabels = vi.fn().mockResolvedValue(undefined);
    run("UPDATE tickets SET labels = ?, rescue = '{\"branch\":\"b\"}' WHERE id = ?", JSON.stringify(['workshop/stage:reconcile']), id);
    expect((await put(id, { stage: 'implement' })).status).toBe(200);
    expect(one<{ rescue: string | null }>('SELECT rescue FROM tickets WHERE id = ?', id)!.rescue).toBeNull();
  });

  it('refuses reconcile when there is no saved work to merge', async () => {
    fakeTickets.setLabels = vi.fn().mockResolvedValue(undefined);
    const res = await put(id, { stage: 'reconcile' });
    expect(res.status).toBe(400);
    expect(fakeTickets.setLabels).not.toHaveBeenCalled();
  });

  it('keeps a read-only token out', async () => {
    const made = await request(app).post('/api/tokens').set('cookie', cookie).send({ name: 'RO', scope: 'read' });
    const res = await request(app).put(`/api/tickets/${id}/state`).set('authorization', `Bearer ${made.body.token}`).send({ skip: true });
    expect(res.status).toBe(403);
  });
});

describe('nominating tickets', () => {
  it('validates the setting and refuses tickets that are not nominated', async () => {
    const { run, one } = await import('../src/db.ts');
    const id = one<{ id: number }>('SELECT id FROM tickets WHERE number = 4')!.id;
    run("UPDATE tickets SET labels = '[\"workshop/stage:implement\"]' WHERE id = ?", id);
    const nominate = (body: object) => request(app).put(`/api/tickets/${id}/nominated`).set('cookie', cookie).send(body);

    expect((await request(app).put('/api/repos/1').set('cookie', cookie).send({ selection: 'bad' })).status).toBe(400);
    expect((await nominate({ nominated: 'yes' })).status).toBe(400);
    expect((await nominate({ nominated: true })).status).toBe(409);

    run("UPDATE repos SET selection = 'nominated' WHERE id = 1");
    const refused = await request(app).post(`/api/tickets/${id}/push`).set('cookie', cookie).send({ scope: 'stage' });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/Nominate this ticket first/);
  });
});

describe('dismissing Needs you items', () => {
  it('hides an item until the reason it needs you changes', async () => {
    const { run, one } = await import('../src/db.ts');
    const id = one<{ id: number }>('SELECT id FROM tickets WHERE number = 4')!.id;
    const setLabels = (labels: string[]) => run('UPDATE tickets SET labels = ? WHERE id = ?', JSON.stringify(labels), id);
    const dismiss = (body: object) => request(app).put(`/api/tickets/${id}/dismissed`).set('cookie', cookie).send(body);
    const lists = async () => {
      const o = (await request(app).get('/api/overview').set('cookie', cookie)).body;
      const has = (l: { id: number }[]) => l.some((t) => t.id === id);
      return { needs: has(o.needsYou), dismissed: has(o.dismissed) };
    };
    const addRun = (rid: string, at: number) =>
      run("INSERT INTO runs (id, ticket_id, repo_id, agent, attempt, model, billing, status, started_at) VALUES (?, ?, (SELECT repo_id FROM tickets WHERE id = ?2), 'design', 1, 'm', 'subscription', 'failed', ?)", rid, id, at);

    setLabels(['workshop/stage:implement']);
    expect((await dismiss({ dismissed: true })).status).toBe(409);
    expect((await dismiss({ dismissed: 'yes' })).status).toBe(400);
    expect((await request(app).put('/api/tickets/99999/dismissed').set('cookie', cookie).send({ dismissed: true })).status).toBe(404);
    expect(await lists()).toEqual({ needs: false, dismissed: false });

    setLabels(['workshop/stage:implement', 'workshop/needs-info']);
    expect(await lists()).toEqual({ needs: true, dismissed: false });
    const res = await dismiss({ dismissed: true });
    expect(res.body).toMatchObject({ dismissed: true, attention: 'question' });
    expect(await lists()).toEqual({ needs: false, dismissed: true });
    expect((await dismiss({ dismissed: false })).body.dismissed).toBe(false);
    expect(await lists()).toEqual({ needs: true, dismissed: false });

    // Stays dismissed after an unrelated label edit.
    await dismiss({ dismissed: true });
    setLabels(['workshop/stage:implement', 'workshop/needs-info', 'bug']);
    expect(await lists()).toEqual({ needs: false, dismissed: true });

    // A different reason brings it back.
    setLabels(['workshop/stage:implement', 'workshop/failed']);
    expect(await lists()).toEqual({ needs: true, dismissed: false });

    // A new run brings it back.
    await dismiss({ dismissed: true });
    expect(await lists()).toEqual({ needs: false, dismissed: true });
    addRun('r-dismiss-1', 9_000_000_000_000);
    expect(await lists()).toEqual({ needs: true, dismissed: false });

    // Review: dismissed, then a new revision.
    setLabels(['workshop/stage:pr-review']);
    await dismiss({ dismissed: true });
    expect(await lists()).toEqual({ needs: false, dismissed: true });
    addRun('r-dismiss-2', 9_000_000_000_001);
    expect(await lists()).toEqual({ needs: true, dismissed: false });

    // Leaving Needs you removes it from both lists.
    await dismiss({ dismissed: true });
    setLabels(['workshop/stage:implement']);
    expect(await lists()).toEqual({ needs: false, dismissed: false });
    run("DELETE FROM runs WHERE id LIKE 'r-dismiss-%'");
  });
});

describe('Needs you in the overview', () => {
  it("looks up a ticket's latest run by index, not by scanning every run", () => {
    // A full scan per ticket made the overview, ticket list and ticket totals quadratic and pinned the CPU.
    const plan = all<{ detail: string }>('EXPLAIN QUERY PLAN SELECT id FROM runs WHERE ticket_id = ? ORDER BY started_at DESC LIMIT 1', 1);
    expect(plan.map((p) => p.detail).join('\n')).toContain('USING INDEX runs_ticket');
  });

  it('lists each attention state with the same view as the ticket page', async () => {
    const { run, one } = await import('../src/db.ts');
    const id = one<{ id: number }>('SELECT id FROM tickets WHERE number = 4')!.id;
    const set = (labels: string[], prStatus: string | null = null) =>
      run('UPDATE tickets SET labels = ?, pr_status = ?, dismissed = NULL WHERE id = ?', JSON.stringify(labels), prStatus, id);
    const lists = async () => {
      const o = (await request(app).get('/api/overview').set('cookie', cookie)).body;
      const find = (l: { id: number }[]) => l.find((t) => t.id === id);
      return { needs: find(o.needsYou), dismissed: find(o.dismissed) };
    };
    const ticket = async () => (await request(app).get(`/api/tickets/${id}`).set('cookie', cookie)).body.ticket;
    const expectAttention = async (attention: string | null) => {
      const { needs, dismissed } = await lists();
      expect(dismissed).toBeUndefined();
      if (!attention) return expect(needs).toBeUndefined();
      expect(needs).toMatchObject({ attention, dismissed: false });
      expect(needs).toEqual(await ticket());
    };

    try {
      set(['workshop/stage:implement', 'workshop/needs-info']);
      await expectAttention('question');
      set(['workshop/stage:implement', 'workshop/failed']);
      await expectAttention('failed');
      set(['workshop/stage:pr-review']);
      await expectAttention('review');
      set(['workshop/stage:pr-review'], 'changes_requested');
      await expectAttention(null);
      set(['workshop/stage:implement', 'workshop/needs-info', 'workshop/skip']);
      await expectAttention(null);

      set(['workshop/stage:pr-review']);
      run("INSERT INTO runs (id, ticket_id, repo_id, agent, attempt, model, billing, status, started_at) VALUES ('r-needs-active', ?, (SELECT repo_id FROM tickets WHERE id = ?1), 'review', 1, 'm', 'subscription', 'running', 1)", id);
      await expectAttention(null);
      run("DELETE FROM runs WHERE id = 'r-needs-active'");

      set(['workshop/stage:implement', 'workshop/needs-info']);
      expect((await request(app).put(`/api/tickets/${id}/dismissed`).set('cookie', cookie).send({ dismissed: true })).status).toBe(200);
      const { needs, dismissed } = await lists();
      expect(needs).toBeUndefined();
      expect(dismissed).toMatchObject({ attention: 'question', dismissed: true });
      expect(dismissed).toEqual(await ticket());
    } finally {
      run("DELETE FROM runs WHERE id = 'r-needs-active'");
      set(['workshop/stage:implement']);
    }
  });
});

describe('the overview queue', () => {
  it('returns the front of the queue and counts all of it', async () => {
    const { run, all } = await import('../src/db.ts');
    const ids = Array.from({ length: 10 }, (_, i) =>
      Number(run("INSERT INTO tickets (repo_id, number, title, body, url, author, state, labels, updated_at) VALUES (1, ?, 'T', '', 'u', 'me', 'open', '[\"workshop/stage:design\", \"workshop/nominated\"]', '2026-10-13T00:00:00Z')", 700 + i).lastInsertRowid),
    );
    try {
      const { queueView } = await import('../src/scheduler/loop.ts');
      const full = queueView();
      expect(full.length).toBeGreaterThanOrEqual(10);
      const o = (await request(app).get('/api/overview').set('cookie', cookie)).body;
      expect(o.queue).toHaveLength(8);
      expect(o.queueTotal).toBe(full.length);
      expect(o.queue).toEqual(JSON.parse(JSON.stringify(full.slice(0, 8))));
    } finally {
      run(`DELETE FROM tickets WHERE id IN (${ids.join(', ')})`);
    }
    expect(all('SELECT id FROM tickets WHERE number >= 700 AND number < 710')).toEqual([]);
  });
});

describe('status', () => {
  it('reports the mode and counts open alerts', async () => {
    const { run, one } = await import('../src/db.ts');
    const status = async () => (await request(app).get('/api/status').set('cookie', cookie)).body;
    const before = (await status()).openAlerts;
    expect(before).toBe(one<{ n: number }>('SELECT COUNT(*) AS n FROM alerts WHERE ack_at IS NULL')!.n);
    const a = Number(run("INSERT INTO alerts (level, kind, message, ref, created_at) VALUES ('error', 'status-a', 'm', NULL, 0)").lastInsertRowid);
    const b = Number(run("INSERT INTO alerts (level, kind, message, ref, created_at) VALUES ('error', 'status-b', 'm', NULL, 0)").lastInsertRowid);
    try {
      run('UPDATE alerts SET ack_at = 1 WHERE id = ?', a);
      expect((await status()).openAlerts).toBe(before + 1);
    } finally {
      run('DELETE FROM alerts WHERE id IN (?, ?)', a, b);
    }

    const mode = (await status()).mode;
    for (const m of ['paused', 'always']) {
      await request(app).put('/api/settings').set('cookie', cookie).send({ mode: m });
      expect((await status()).mode).toBe(m);
    }
    await request(app).put('/api/settings').set('cookie', cookie).send({ mode });
  });
});

describe('prioritising a ticket', () => {
  it('sets and removes priority, and refuses closed tickets', async () => {
    const { run, one } = await import('../src/db.ts');
    const id = one<{ id: number }>('SELECT id FROM tickets WHERE number = 4')!.id;
    const prioritise = (body: object, tid: number = id) => request(app).put(`/api/tickets/${tid}/prioritised`).set('cookie', cookie).send(body);

    expect((await prioritise({ prioritised: 'yes' })).status).toBe(400);
    expect((await prioritise({ prioritised: true }, 99999)).status).toBe(404);
    run("UPDATE repos SET selection = 'nominated' WHERE id = 1");
    expect((await prioritise({ prioritised: true })).body.error).toMatch(/Nominate this ticket first/);
    run("UPDATE repos SET selection = 'all' WHERE id = 1");
    const on = await prioritise({ prioritised: true });
    expect(on.status).toBe(200);
    expect(on.body.prioritised).toBe(true);
    const queue = (await request(app).get('/api/overview').set('cookie', cookie)).body.queue as { ticketId: number; prioritised: boolean }[];
    expect(queue.find((q) => q.ticketId === id)?.prioritised ?? true).toBe(true);
    const off = await prioritise({ prioritised: false });
    expect(off.status).toBe(200);
    expect(off.body.prioritised).toBe(false);

    run("UPDATE tickets SET state = 'closed', prioritised = 1 WHERE id = ?", id);
    try {
      const refused = await prioritise({ prioritised: true });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe('This ticket is closed.');
      const removed = await prioritise({ prioritised: false });
      expect(removed.status).toBe(200);
      expect(removed.body.prioritised).toBe(false);
    } finally {
      run("UPDATE tickets SET state = 'open', prioritised = 0 WHERE id = ?", id);
    }
  });

  it('shows what a prioritised ticket depends on, and that those go first for it', async () => {
    const { run } = await import('../src/db.ts');
    const add = (number: number, blockedBy: string[]) =>
      Number(
        run("INSERT INTO tickets (repo_id, number, title, body, url, author, state, labels, blocked_by, updated_at) VALUES (1, ?, 'T', '', 'u', 'me', 'open', '[]', ?, '2026-10-13T00:00:00Z')", number, JSON.stringify(blockedBy)).lastInsertRowid,
      );
    const a = add(50, []);
    const b = add(51, ['#50']);
    try {
      expect((await request(app).put(`/api/tickets/${b}/prioritised`).set('cookie', cookie).send({ prioritised: true })).status).toBe(200);
      const ticket = async (id: number) => (await request(app).get(`/api/tickets/${id}`).set('cookie', cookie)).body.ticket;
      expect((await ticket(a)).prioritisedFor).toEqual([{ ref: '#51', ticketId: b }]);
      expect((await ticket(a)).prioritised).toBe(false);
      expect((await ticket(b)).dependsOn).toEqual([{ ref: '#50', ticketId: a }]);
      expect((await ticket(b)).prioritisedFor).toEqual([]);
      const queue = (await request(app).get('/api/overview').set('cookie', cookie)).body.queue as { ticketId: number; prioritisedFor: string[]; unblocks: number }[];
      expect(queue.some((q) => q.ticketId === a)).toBe(true);
      for (const q of queue) expect(q.prioritisedFor).toEqual(q.ticketId === a ? ['#51'] : []);
      for (const q of queue) expect(q.unblocks).toBe(q.ticketId === a ? 1 : 0);
      expect((await request(app).put(`/api/tickets/${b}/prioritised`).set('cookie', cookie).send({ prioritised: false })).status).toBe(200);
      expect((await ticket(a)).prioritisedFor).toEqual([]);
    } finally {
      run('DELETE FROM tickets WHERE id IN (?, ?)', a, b);
      publish('tickets');
    }
  });
});

describe('ignoring usage limits for a ticket', () => {
  it('sets and removes the flag, and refuses closed tickets', async () => {
    const id = one<{ id: number }>('SELECT id FROM tickets WHERE number = 4')!.id;
    const bypass = (body: object, tid: number = id) => request(app).put(`/api/tickets/${tid}/bypass-limits`).set('cookie', cookie).send(body);

    expect((await bypass({ bypassLimits: 'yes' })).status).toBe(400);
    expect((await bypass({ bypassLimits: true }, 99999)).status).toBe(404);
    run("UPDATE repos SET selection = 'nominated' WHERE id = 1");
    expect((await bypass({ bypassLimits: true })).body.error).toMatch(/Nominate this ticket first/);
    run("UPDATE repos SET selection = 'all' WHERE id = 1");
    const on = await bypass({ bypassLimits: true });
    expect(on.status).toBe(200);
    expect(on.body.bypassLimits).toBe(true);
    const queue = (await request(app).get('/api/overview').set('cookie', cookie)).body.queue as { ticketId: number; bypassLimits: boolean }[];
    expect(queue.find((q) => q.ticketId === id)?.bypassLimits ?? true).toBe(true);
    const off = await bypass({ bypassLimits: false });
    expect(off.status).toBe(200);
    expect(off.body.bypassLimits).toBe(false);

    run("UPDATE tickets SET state = 'closed', bypass_limits = 1 WHERE id = ?", id);
    try {
      const refused = await bypass({ bypassLimits: true });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe('This ticket is closed.');
      const removed = await bypass({ bypassLimits: false });
      expect(removed.status).toBe(200);
      expect(removed.body.bypassLimits).toBe(false);
    } finally {
      run("UPDATE tickets SET state = 'open', bypass_limits = 0 WHERE id = ?", id);
    }
  });
});

describe('alert links', () => {
  it('points run and ticket alerts at a run, and leaves other alerts unlinked', async () => {
    const tid = one<{ id: number }>('SELECT id FROM tickets WHERE number = 4')!.id;
    run("INSERT INTO runs (id, ticket_id, repo_id, agent, attempt, model, billing, status, started_at) VALUES ('r-old', ?, (SELECT repo_id FROM tickets WHERE id = ?1), 'design', 1, 'm', 'subscription', 'failed', 1)", tid);
    run("INSERT INTO runs (id, ticket_id, repo_id, agent, attempt, model, billing, status, started_at) VALUES ('r-new', ?, (SELECT repo_id FROM tickets WHERE id = ?1), 'design', 2, 'm', 'subscription', 'failed', 2)", tid);
    for (const [kind, ref] of [['run-detached', 'run:r-old'], ['ticket-failed', `ticket:${tid}`], ['host-offline', 'host:1'], ['gone', 'run:missing']]) {
      run("INSERT INTO alerts (level, kind, message, ref, created_at) VALUES ('error', ?, 'm', ?, 0)", kind, ref);
    }
    const res = await request(app).get('/api/alerts').set('cookie', cookie);
    const byKind = Object.fromEntries(res.body.map((a: { kind: string; runId: string | null }) => [a.kind, a.runId]));
    expect(byKind).toMatchObject({ 'run-detached': 'r-old', 'ticket-failed': 'r-new', 'host-offline': null, gone: null });
  });
});

describe('live streams', () => {
  let base = '';
  let server: ReturnType<typeof app.listen>;
  let ticket = 0;
  beforeAll(async () => {
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const conn = createConnection('vcs', 'github', 'live', { appId: '1' }, {});
    const repo = Number(run("INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled) VALUES (?, 'me/live', 'main', 'u', 1)", conn).lastInsertRowid);
    ticket = Number(run("INSERT INTO tickets (repo_id, number, title, body, url, author, state, labels, updated_at) VALUES (?, 1, 't', '', 'u', 'Damiante', 'open', '[]', '2026-10-13T00:00:00Z')", repo).lastInsertRowid);
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const addRun = (id: string, status: string, lines: number) => {
    run("INSERT INTO runs (id, ticket_id, repo_id, agent, attempt, model, billing, status, started_at) VALUES (?, ?, (SELECT repo_id FROM tickets WHERE id = ?2), 'design', 1, 'm', 'subscription', ?, 0)", id, ticket, status);
    for (let i = 0; i < lines; i++) appendLog(id, { step: 'run', stream: 'stdout', text: `line ${i}` });
  };
  const open = async (path: string) => {
    const ctl = new AbortController();
    const res = await fetch(base + path, { headers: { cookie }, signal: ctl.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let pending: ReturnType<typeof reader.read> | undefined;
    return {
      res,
      abort: () => ctl.abort(),
      /** Reads until the stream ends or `until` matches; returns what was read. */
      async read(until?: RegExp) {
        let text = '';
        for (;;) {
          pending ??= reader.read(); // a read that timed out is kept, so it doesn't swallow the next chunk
          const part = await Promise.race([pending, new Promise<null>((r) => setTimeout(() => r(null), 300))]);
          if (!part) return { text, ended: false };
          pending = undefined;
          if (part.done) return { text, ended: true };
          text += decoder.decode(part.value);
          if (until?.test(text)) return { text, ended: false };
        }
      },
    };
  };

  it('forbids caching API responses', async () => {
    expect((await request(app).get('/api/overview').set('cookie', cookie)).headers['cache-control']).toBe('no-store');
  });

  it('sends a visible ping when the event stream opens', async () => {
    const s = await open('/events');
    expect(s.res.headers.get('content-type')).toBe('text/event-stream');
    expect(s.res.headers.get('cache-control')).toContain('no-transform');
    expect((await s.read(/event: ping/)).text).toContain('event: ping\ndata: {}');
    publish('runs');
    expect((await s.read(/"runs"/)).text).toContain('data: {"topic":"runs"}');
    s.abort();
  });

  it('replays a finished run log, then ends the stream', async () => {
    addRun('live-done', 'succeeded', 2);
    const s = await open('/runs/live-done/log');
    const { text, ended } = await s.read();
    expect(text).toContain('line 0');
    expect(text).toContain('line 1');
    expect(text.trimEnd().endsWith('data: {}')).toBe(true);
    expect(text).toContain('event: end');
    expect(ended).toBe(true);
  });

  it('exports a run log as a JSON Lines download', async () => {
    const res = await request(app).get('/api/runs/live-done/export').set('cookie', cookie).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('workshop-run-live-done.jsonl');
    const lines = res.body.toString().trim().split('\n').map((l: string) => JSON.parse(l));
    expect(lines.map((l: { text: string }) => l.text)).toEqual(['line 0', 'line 1']);
    expect((await request(app).get('/api/runs/nope/export').set('cookie', cookie)).status).toBe(404);
  });

  it('drops image data from over-long log lines so they stay readable', async () => {
    run("INSERT INTO runs (id, ticket_id, repo_id, agent, attempt, model, billing, status, started_at) VALUES ('live-image', ?, (SELECT repo_id FROM tickets WHERE id = ?1), 'design', 1, 'm', 'subscription', 'done', 0)", ticket);
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(100_000) } };
    const event = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [image] }] }, tool_use_result: { file: { base64: 'B'.repeat(100_000) } } };
    appendLog('live-image', { step: 'run', stream: 'stdout', text: JSON.stringify(event) });
    appendLog('live-image', { step: 'run', stream: 'stdout', text: 'x'.repeat(70_000) });
    const [kept, cut] = readLog('live-image');
    expect(JSON.parse(kept.text)).toMatchObject({ message: { content: [{ content: [{ source: { media_type: 'image/png', data: '' } }] }] }, tool_use_result: { file: { base64: '' } } });
    expect(cut.text).toMatch(/…\[truncated by Workshop\]$/);
  });

  it('resumes from ?after= and Last-Event-ID', async () => {
    const a = await (await open('/runs/live-done/log?after=0')).read();
    expect(a.text).not.toContain('line 0');
    expect(a.text).toContain('line 1');
    const ctl = await fetch(`${base}/runs/live-done/log?after=0`, { headers: { cookie, 'last-event-id': '1' } });
    expect(await ctl.text()).not.toContain('line 1');
    const junk = await (await open('/runs/live-done/log?after=abc')).read();
    expect(junk.text).toContain('line 0');
  });

  it('keeps an active run log open, then ends it when the run finishes', async () => {
    addRun('live-active', 'running', 1);
    const s = await open('/runs/live-active/log');
    const first = await s.read();
    expect(first.text).toContain('line 0');
    expect(first.ended).toBe(false);
    appendLog('live-active', { step: 'run', stream: 'stdout', text: 'tail' });
    run("UPDATE runs SET status = 'succeeded' WHERE id = 'live-active'");
    publish('runs');
    const rest = await s.read();
    expect(rest.text).toContain('tail');
    expect(rest.text).toContain('event: end');
    expect(rest.ended).toBe(true);
  });
});

describe('repository enrolment', () => {
  it('moves disabled repositories to nominated tickets and leaves enabled ones alone', async () => {
    const { MIGRATIONS } = await import('../src/db.ts');
    const add = (name: string, enabled: number) => Number(run('INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled) VALUES (1, ?, ?, ?, ?)', name, 'main', 'u', enabled).lastInsertRowid);
    const off = add('me/off', 0);
    const on = add('me/on', 1);
    run(MIGRATIONS.find((m) => m.startsWith("UPDATE repos SET selection = 'nominated'"))!);
    expect(one<{ selection: string }>('SELECT selection FROM repos WHERE id = ?', off)?.selection).toBe('nominated');
    expect(one<{ selection: string }>('SELECT selection FROM repos WHERE id = ?', on)?.selection).toBe('all');
  });
});

describe('merge without review', () => {
  let id = 0;
  beforeAll(() => {
    const conn = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('vcs', 'github', 'GH merge', '{}', '', 'ok', 0, 0)").lastInsertRowid);
    id = Number(run("INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled) VALUES (?, 'me/overnight', 'main', 'u', 0)", conn).lastInsertRowid);
  });
  const put = (mergeWithoutReview: unknown) => request(app).put(`/api/repos/${id}`).set('cookie', cookie).send({ mergeWithoutReview });
  const row = () => one<{ merge_without_review: number; merge_warning: string | null }>('SELECT merge_without_review, merge_warning FROM repos WHERE id = ?', id)!;
  const rules = (over: object) => vi.fn(async () => ({ reviewRequired: false, checksRequired: true, unknown: [], ...over }));

  it('is refused when an approving review is required', async () => {
    fakeVcs.mergeRules = rules({ reviewRequired: true });
    const res = await put(true);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/^main requires an approving review/);
    expect(res.body.error).toContain('add the App as a bypass actor');
    expect(row().merge_without_review).toBe(0);
  });

  it('is turned on without a warning when the branch requires checks and no review', async () => {
    fakeVcs.mergeRules = rules({});
    const res = await put(true);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ mergeWithoutReview: true, mergeWarning: null });
  });

  it('warns when no status checks are required', async () => {
    fakeVcs.mergeRules = rules({ checksRequired: false });
    const res = await put(true);
    expect(res.status).toBe(200);
    expect(res.body.mergeWithoutReview).toBe(true);
    expect(res.body.mergeWarning).toMatch(/^No status checks are required on main, so failing CI won't stop a merge\./);
    expect(row().merge_warning).toBe(res.body.mergeWarning);
  });

  it('warns about what it couldn\'t check', async () => {
    fakeVcs.mergeRules = rules({ unknown: ["the review settings of main's branch protection"] });
    const res = await put(true);
    expect(res.status).toBe(200);
    expect(res.body.mergeWarning).toBe(
      "Workshop couldn't check the review settings of main's branch protection. If that requires an approving review, pull requests will wait in merge until you approve them.",
    );
  });

  it('warns when the rules can\'t be read at all', async () => {
    fakeVcs.mergeRules = vi.fn(async () => {
      throw new Error('Resource not accessible by integration');
    });
    const res = await put(true);
    expect(res.status).toBe(200);
    expect(res.body.mergeWarning).toMatch(/^Workshop couldn't read the rules for main \(Resource not accessible by integration\)\./);
  });

  it('is turned off without a check, clearing the warning', async () => {
    run("UPDATE repos SET merge_without_review = 1, merge_warning = 'old' WHERE id = ?", id);
    fakeVcs.mergeRules = rules({});
    const res = await put(false);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ mergeWithoutReview: false, mergeWarning: null });
    expect(row()).toEqual({ merge_without_review: 0, merge_warning: null });
    expect(fakeVcs.mergeRules).not.toHaveBeenCalled();
  });

  it('must be true or false', async () => {
    const res = await put('yes');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Say whether to merge without review.');
  });
});

describe('pausing and resuming a run', () => {
  const post = (id: string, action: 'pause' | 'resume') => request(app).post(`/api/runs/${id}/${action}`).set('cookie', cookie);
  let ticket = 0;

  beforeAll(() => {
    run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('tickets', 'github', 'Pause issues', '{}', '', 'ok', 0, 0)");
    const conn = one<{ id: number }>("SELECT id FROM connections WHERE name = 'Pause issues'")!.id;
    run("INSERT INTO repos (vcs_connection_id, ticket_connection_id, full_name, default_branch, url, enabled) VALUES (?, ?, 'me/pause', 'main', 'u', 1)", conn, conn);
    const repo = one<{ id: number }>("SELECT id FROM repos WHERE full_name = 'me/pause'")!.id;
    run("INSERT INTO tickets (repo_id, number, title, body, url, author, state, labels, updated_at) VALUES (?, 60, 'P', '', 'u', 'me', 'open', '[]', 'x')", repo);
    ticket = one<{ id: number }>('SELECT id FROM tickets WHERE repo_id = ? AND number = 60', repo)!.id;
  });

  const add = (id: string, status: string) =>
    run("INSERT INTO runs (id, ticket_id, repo_id, agent, attempt, model, billing, status, started_at) VALUES (?, ?, (SELECT repo_id FROM tickets WHERE id = ?2), 'implement', 1, 'm', 'subscription', ?, 0)", id, ticket, status);

  it('answers 404 for an unknown run', async () => {
    expect((await post('nope', 'pause')).status).toBe(404);
    expect((await post('nope', 'resume')).status).toBe(404);
  });

  it('refuses to pause a run that has ended', async () => {
    add('p-ended', 'succeeded');
    const res = await post('p-ended', 'pause');
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('This run has already ended.');
  });

  it('asks a running agent to pause, and takes it back on resume', async () => {
    add('p-running', 'running');
    const paused = await post('p-running', 'pause');
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ status: 'running', pauseRequested: true });
    const kept = await post('p-running', 'resume');
    expect(kept.status).toBe(200);
    expect(kept.body).toMatchObject({ status: 'running', pauseRequested: false });
    expect((await post('p-running', 'resume')).status).toBe(409);
    run("UPDATE runs SET status = 'cancelled' WHERE id = 'p-running'");
  });

});

describe('whose tickets', () => {
  let id = 0;
  beforeAll(() => {
    const conn = Number(run("INSERT INTO connections (kind, provider, name, config, secret, status, created_at, updated_at) VALUES ('vcs', 'github', 'GH authors', '{}', '', 'ok', 0, 0)").lastInsertRowid);
    id = Number(run("INSERT INTO repos (vcs_connection_id, full_name, default_branch, url, enabled) VALUES (?, 'me/open', 'main', 'u', 0)", conn).lastInsertRowid);
  });
  beforeEach(() => {
    fakeVcs.findUser = vi.fn(async (_repo: unknown, login: string) => (login === 'ghost' ? null : login.toLowerCase() === 'octocat' ? 'Octocat' : login));
  });
  const put = (body: object) => request(app).put(`/api/repos/${id}`).set('cookie', cookie).send(body);
  const row = () => one<{ authors: string; selected_authors: string; synced_at: string | null; priority: number }>('SELECT * FROM repos WHERE id = ?', id)!;

  it('refuses a mode or handle that makes no sense', async () => {
    expect((await put({ authors: 'everyone' })).status).toBe(400);
    expect((await put({ selectedAuthors: ['bad name!'] })).status).toBe(400);
    expect((await put({ selectedAuthors: 'octocat' })).status).toBe(400);
    expect(row().authors).toBe('yours');
  });

  it('writes nothing when a handle is unknown', async () => {
    const res = await put({ authors: 'selected', selectedAuthors: ['ghost'], priority: 5 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('GitHub has no user called "ghost".');
    expect(row()).toMatchObject({ authors: 'yours', selected_authors: '[]', priority: 0 });
  });

  it("reports a failed lookup as a bad gateway", async () => {
    fakeVcs.findUser = vi.fn(async () => {
      throw new Error('rate limited');
    });
    const res = await put({ selectedAuthors: ['octocat'] });
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('Workshop couldn\'t check "octocat" on GitHub: rate limited');
  });

  it("stores handles with GitHub's spelling, skips lookups for saved ones and resets the sync", async () => {
    run('UPDATE repos SET synced_at = ? WHERE id = ?', '2026-10-13T00:00:00Z', id);
    const res = await put({ authors: 'selected', selectedAuthors: ['@octocat', 'OCTOCAT'] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ authors: 'selected', selectedAuthors: ['Octocat'] });
    expect(row().synced_at).toBeNull();
    expect(fakeVcs.findUser).toHaveBeenCalledTimes(1);

    run('UPDATE repos SET synced_at = ? WHERE id = ?', '2026-10-13T00:00:00Z', id);
    await put({ selectedAuthors: ['octocat', 'hubot'] });
    expect(fakeVcs.findUser).toHaveBeenCalledTimes(2);
    expect(fakeVcs.findUser).toHaveBeenLastCalledWith(expect.anything(), 'hubot');
    expect(JSON.parse(row().selected_authors)).toEqual(['Octocat', 'hubot']);

    run('UPDATE repos SET synced_at = ? WHERE id = ?', '2026-10-13T00:00:00Z', id);
    await put({ authors: 'selected' });
    expect(row().synced_at).not.toBeNull();
  });

  it('lists contributors without your ticket authors', async () => {
    const before = getSettings().authors;
    saveSettings({ authors: ['Me'] });
    onTestFinished(() => void saveSettings({ authors: before }));
    fakeVcs.contributors = vi.fn(async () => ['me', 'alice']);
    const res = await request(app).get(`/api/repos/${id}/contributors`).set('cookie', cookie);
    expect(res.body).toEqual({ logins: ['alice'] });
  });

  it('answers 502 when contributors cannot be listed, and 404 for an unknown repository', async () => {
    fakeVcs.contributors = vi.fn(async () => {
      throw new Error('boom');
    });
    const res = await request(app).get(`/api/repos/${id}/contributors`).set('cookie', cookie);
    expect(res.status).toBe(502);
    expect(res.body.error).toBe("Workshop couldn't list the contributors: boom");
    expect((await request(app).get('/api/repos/99999/contributors').set('cookie', cookie)).status).toBe(404);
  });
});
