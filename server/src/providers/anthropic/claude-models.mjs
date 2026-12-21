// Runs inside the agent container: finds which models a Claude subscription includes, and prints them as one
// `workshop_models` line.
//
// Claude Code lists models (its answer to `initialize`), but with a setup token that list is the one built into its
// version, whatever the plan. So each model is tried with the same one-word turn as the usage check, and only what
// the plan answers for counts. Haiku goes first and alone: every plan has it, so if it fails the problem is the
// sign-in, the network or a used-up plan, and nothing can be said about the other models.
import { spawn } from 'node:child_process';

const CLAUDE = process.env.CLAUDE_BIN || 'claude';
const AT_ONCE = 3;
const TURN_MS = 45_000;
const FIRST = 'claude-haiku-5-5';
// With Haiku just answered on the same sign-in and the same request, these are about the model.
const REFUSED = ['model_not_found', 'billing_error', 'invalid_request', 'authentication_failed', 'oauth_org_not_allowed'];

/** Runs Claude Code and calls `onEvent` with each JSON line; `onEvent` returning true stops it. */
function claude(args, input, timeoutMs, onEvent) {
  return new Promise((resolve) => {
    // No fallback: another model answering in its place would look like a yes.
    const child = spawn(CLAUDE, args, { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, CLAUDE_CODE_NO_MODEL_FALLBACK: '1' } });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    let buf = '';
    child.on('error', () => resolve());
    child.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          if (onEvent(JSON.parse(line))) child.kill('SIGKILL');
        } catch {
          // Not JSON: nothing this reads.
        }
      }
    });
  });
}

/** The model ids this Claude Code lists, without context-window suffixes. */
async function listed() {
  let models = [];
  await claude(
    ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--tools', ''],
    `${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`,
    TURN_MS,
    (e) => {
      if (e.type !== 'control_response') return false;
      models = e.response?.response?.models ?? [];
      return true;
    },
  );
  return models.filter((m) => !m.disabled && typeof m.resolvedModel === 'string').map((m) => m.resolvedModel.replace(/\[.*\]$/, ''));
}

/**
 * What one turn's events say about the model: `yes`, `no`, `credits` (it answered, but billed outside the plan) or
 * `unknown` (a limit, an overload, a timeout: ask again another day).
 */
export function verdict(id, events) {
  let served = '';
  let error = '';
  let text = '';
  let info = {};
  let ok = false;
  for (const e of events) {
    if (e.type === 'rate_limit_event') info = { ...info, ...e.rate_limit_info };
    if (e.type === 'assistant') {
      if (e.error) error = e.error;
      else served = e.message?.model ?? served;
    }
    if (e.type === 'result') {
      ok = e.subtype === 'success' && !e.is_error;
      text = [e.result, ...(e.errors ?? [])].filter(Boolean).join(' ');
    }
  }
  if (ok) {
    if (served && !served.startsWith(id)) return { is: 'no', text };
    if (!info.isUsingOverage) return { is: 'yes', text };
    // Over a window of the plan (say, the weekly Opus one): the plan has the model, it is only used up for now.
    return { is: /^(five_hour|seven_day)/.test(info.rateLimitType ?? '') ? 'unknown' : 'credits', text };
  }
  if (info.errorCode === 'credits_required' || /requires usage credits/i.test(text)) return { is: 'no', text };
  return { is: REFUSED.includes(error) ? 'no' : 'unknown', text };
}

async function ask(id) {
  const events = [];
  await claude(
    ['-p', '--model', id, '--system-prompt', 'Reply with the single word OK.', '--tools', '', '--max-turns', '1', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', 'OK'],
    '',
    TURN_MS,
    (e) => {
      events.push(e);
      return false;
    },
  );
  return verdict(id, events);
}

async function main() {
  const out = (o) => process.stdout.write(`${JSON.stringify({ type: 'workshop_models', ...o })}\n`);
  const words = (s) => (s ?? '').split(',').filter(Boolean);
  const skip = words(process.env.SKIP_MODELS);
  const [first, own] = await Promise.all([ask(FIRST), listed()]);
  if (first.is !== 'yes') return out({ error: first.text || "Claude Code didn't answer" });
  const answers = { [FIRST]: 'yes' };
  const queue = [...new Set([...own, ...words(process.env.TRY_MODELS)])].filter((id) => id !== FIRST && !skip.includes(id));
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let id = queue.shift(); id; id = queue.shift()) answers[id] = (await ask(id)).is;
    }),
  );
  out({ models: Object.entries(answers).map(([id, is]) => ({ id, is })) });
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) main();
