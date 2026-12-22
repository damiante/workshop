import { Router } from 'express';
import type { ApiTokenView, NewApiToken } from '../api-types.ts';
import { randomToken, sha256 } from '../crypto.ts';
import { all, one, run } from '../db.ts';
import { publish } from '../events.ts';
import { check, int } from './util.ts';

interface TokenRow {
  id: number;
  name: string;
  scope: ApiTokenView['scope'];
  created_at: number;
  last_used_at: number | null;
  expires_at: number | null;
  run_id: string | null;
}

const view = (t: TokenRow): ApiTokenView => ({ id: t.id, name: t.name, scope: t.scope, createdAt: t.created_at, lastUsedAt: t.last_used_at, expiresAt: t.expires_at, runId: t.run_id });

/** Deletes tokens that expired more than 24 hours ago; until then the list shows them as expired. */
export function sweepExpiredTokens(now = Date.now()) {
  if (run('DELETE FROM api_tokens WHERE expires_at < ?', now - 86400_000).changes) publish('tokens');
}

/** Stores a new token's hash. The token itself is only ever returned here. */
function createToken(p: { name: string; scope: ApiTokenView['scope']; expiresAt?: number | null; runId?: string }): NewApiToken {
  const token = `wks_${randomToken()}`;
  const { lastInsertRowid } = run(
    'INSERT INTO api_tokens (name, token_hash, scope, created_at, expires_at, run_id) VALUES (?, ?, ?, ?, ?, ?)',
    p.name,
    sha256(token),
    p.scope,
    Date.now(),
    p.expiresAt ?? null,
    p.runId ?? null,
  );
  publish('tokens');
  return { token, view: view(one<TokenRow>('SELECT * FROM api_tokens WHERE id = ?', Number(lastInsertRowid))!) };
}

/** A read-only token for one run's agent, replacing any it had. It works until `revokeRunToken`. */
export function issueRunToken(runId: string, name: string): string {
  revokeRunToken(runId);
  return createToken({ name, scope: 'read', runId }).token;
}

export function revokeRunToken(runId: string) {
  if (run('DELETE FROM api_tokens WHERE run_id = ?', runId).changes) publish('tokens');
}

export const tokensRouter = Router();

tokensRouter.get('/tokens', (_req, res) => {
  res.json(all<TokenRow>('SELECT id, name, scope, created_at, last_used_at, expires_at, run_id FROM api_tokens ORDER BY created_at DESC, id DESC').map(view));
});

tokensRouter.post('/tokens', (req, res) => {
  const { name, scope, expiresInMinutes } = (req.body ?? {}) as { name?: unknown; scope?: unknown; expiresInMinutes?: unknown };
  const trimmed = typeof name === 'string' ? name.trim() : '';
  check(trimmed.length >= 1 && trimmed.length <= 60, 'Give the token a name of up to 60 characters.');
  check(scope === 'read' || scope === 'write', 'Scope must be read or write.');
  const minutes = expiresInMinutes === undefined || expiresInMinutes === null ? null : int(expiresInMinutes, 'Lifetime in minutes', 5, 525_600);
  res.status(201).json(createToken({ name: trimmed, scope, expiresAt: minutes === null ? null : Date.now() + minutes * 60_000 }));
});

tokensRouter.delete('/tokens/:id', (req, res) => {
  const { changes } = run('DELETE FROM api_tokens WHERE id = ?', int(req.params.id, 'Token id', 1, Number.MAX_SAFE_INTEGER));
  check(changes, 'Token not found.', 404);
  publish('tokens');
  res.json({ ok: true });
});
