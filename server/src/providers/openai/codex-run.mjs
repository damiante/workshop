// Runs inside the agent container, in place of Claude Code: it runs one Codex session and prints what
// Workshop's runner already reads, Claude Code's stream-json. So the runner, the run page and the summaries
// treat a Codex run like any other. `probe` only reports the plan's usage, and `models` the models it offers;
// `ask` answers one question ($SYSTEM, then $PROMPT) in a session that may only read, and prints the answer as the result.
//
// Codex differs in four ways this file covers: its output schema must list every property as required (the
// optional ones become nullable, and nulls are dropped from the result); it names its own session, kept in
// /work/.workshop/codex-thread for a resume; it takes one prompt, so the system prompt goes in front of the
// task; and the plan's usage comes from `codex app-server`, not from the run's own output.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const WORK = '/work/.workshop';
const THREAD = `${WORK}/codex-thread`;
const CODEX = process.env.CODEX_BIN || 'codex';
const OUTPUT_CHARS = 20_000;
const out = (event) => process.stdout.write(JSON.stringify({ ...event, timestamp: new Date().toISOString() }) + '\n');

/** Every property required; the ones that were optional may be null. */
export function strictSchema(s) {
  if (Array.isArray(s)) return s.map(strictSchema);
  if (!s || typeof s !== 'object') return s;
  const copy = Object.fromEntries(Object.entries(s).map(([k, v]) => [k, k === 'properties' ? Object.fromEntries(Object.entries(v).map(([p, d]) => [p, strictSchema(d)])) : strictSchema(v)]));
  if (copy.type === 'object' && copy.properties) {
    const required = new Set(copy.required ?? []);
    for (const [name, prop] of Object.entries(copy.properties)) {
      if (required.has(name)) continue;
      if (prop.enum) prop.enum = [...prop.enum, null];
      if (prop.type) prop.type = Array.isArray(prop.type) ? [...prop.type, 'null'] : [prop.type, 'null'];
    }
    copy.required = Object.keys(copy.properties);
    copy.additionalProperties = false;
  }
  return copy;
}

/** The result without the nulls strict mode asked for. */
export function dropNulls(v) {
  if (Array.isArray(v)) return v.map(dropNulls);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, dropNulls(x)]));
}

/** One request's result from `codex app-server` (JSON-RPC on stdio), `{ error }`, or null when it doesn't answer. */
function ask(method, params, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const p = spawn(CODEX, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const done = (v) => {
      clearTimeout(timer);
      p.kill();
      resolve(v);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    const send = (o) => p.stdin.write(JSON.stringify(o) + '\n');
    let buf = '';
    p.on('error', () => done(null));
    p.stdout.on('data', (d) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id === 1) {
          if (m.error) return done({ error: m.error.message ?? 'initialize failed' });
          send({ method: 'initialized' });
          send({ id: 2, method, params });
        } else if (m.id === 2) done(m.error ? { error: m.error.message ?? `${method} failed` } : (m.result ?? {}));
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'workshop', title: 'Workshop', version: '1' } } });
  });
}

/**
 * Prints the usage as Claude Code would. Codex's windows are named by length: up to a day is the short one,
 * anything longer the weekly one. Returns true when the plan says no more work is allowed.
 */
async function reportUsage() {
  const answer = await ask('account/rateLimits/read');
  if (!answer || answer.error) return { ok: false, reason: answer?.error ?? "Codex didn't report the plan's usage." };
  const limits = answer.rateLimits ?? {};
  const windows = {};
  let resetsAt;
  for (const w of [limits.primary, limits.secondary]) {
    if (!w || typeof w.usedPercent !== 'number') continue;
    windows[(w.windowDurationMins ?? 0) > 24 * 60 ? 'seven_day' : 'five_hour'] = { utilization: w.usedPercent / 100, resetsAt: w.resetsAt };
    if (w.usedPercent >= 100) resetsAt = Math.max(resetsAt ?? 0, w.resetsAt ?? 0);
  }
  const reached = Boolean(limits.rateLimitReachedType) || resetsAt !== undefined;
  out({ type: 'rate_limit_event', rate_limit_info: { status: reached ? 'rejected' : 'allowed', unifiedWindows: windows, resetsAt } });
  return { ok: true, reached };
}

const usageOf = (u) => ({
  input_tokens: Math.max(0, (u.input_tokens ?? 0) - (u.cached_input_tokens ?? 0)),
  cache_read_input_tokens: u.cached_input_tokens ?? 0,
  cache_creation_input_tokens: 0,
  output_tokens: u.output_tokens ?? 0,
});

/** What the tokens would cost at the model's API list price (input, cached input, output per million), in US dollars; undefined without one. */
export function listCost(u, env = process.env) {
  let price;
  try {
    price = JSON.parse(env.CODEX_PRICES ?? '{}')[env.MODEL];
  } catch {
    return undefined;
  }
  if (!Array.isArray(price) || price.length !== 3 || !price.every(Number.isFinite)) return undefined;
  const cached = u.cached_input_tokens ?? 0;
  const usd = (Math.max(0, (u.input_tokens ?? 0) - cached) * price[0] + cached * price[1] + (u.output_tokens ?? 0) * price[2]) / 1e6;
  return Math.round(usd * 1e4) / 1e4;
}

/** The agent's own effort where Codex has one of that name, and the connection's otherwise. */
export function effortOf(env = process.env) {
  return (env.CODEX_EFFORTS ?? '').split(',').includes(env.EFFORT) ? env.EFFORT : env.CODEX_EFFORT || '';
}

/** One Codex item as Claude Code's assistant and user messages. `n` numbers the messages. */
function translate(event, n) {
  const item = event.item ?? {};
  const assistant = (content) => out({ type: 'assistant', message: { id: `codex_${n}`, role: 'assistant', content, usage: { input_tokens: 0, output_tokens: 0 } }, parent_tool_use_id: null });
  const result = (text, isError) => out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: item.id, content: String(text ?? '').slice(-OUTPUT_CHARS), is_error: isError }] }, parent_tool_use_id: null });
  if (item.type === 'command_execution') {
    if (event.type === 'item.started') assistant([{ type: 'tool_use', id: item.id, name: 'Bash', input: { command: item.command } }]);
    else if (event.type === 'item.completed') result(`${item.aggregated_output ?? ''}${item.exit_code ? `\nExit code ${item.exit_code}` : ''}`, Boolean(item.exit_code));
    return;
  }
  if (event.type !== 'item.completed') return;
  if (item.type === 'agent_message') assistant([{ type: 'text', text: item.text ?? '' }]);
  else if (item.type === 'reasoning') assistant([{ type: 'thinking', thinking: item.text ?? '' }]);
  else if (item.type === 'file_change') {
    const files = (item.changes ?? []).map((c) => `${c.kind ?? 'change'} ${c.path}`).join('\n');
    assistant([{ type: 'tool_use', id: item.id, name: 'Edit', input: { file_path: (item.changes ?? [])[0]?.path, description: files } }]);
    result(files || 'done', item.status === 'failed');
  } else {
    const { id, type, ...rest } = item;
    assistant([{ type: 'tool_use', id, name: type ?? 'tool', input: { description: JSON.stringify(rest).slice(0, 500) } }]);
    result(JSON.stringify(rest).slice(0, OUTPUT_CHARS), item.status === 'failed');
  }
}

async function run() {
  const started = Date.now();
  const before = await reportUsage();
  if (before.ok && before.reached) {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['The ChatGPT plan reached its usage limit.'], num_turns: 0 });
    return 1;
  }
  fs.writeFileSync('/tmp/schema.json', JSON.stringify(strictSchema(JSON.parse(fs.readFileSync(`${WORK}/schema.json`, 'utf8')))));
  const resume = process.env.RESUME && fs.existsSync(THREAD) ? fs.readFileSync(THREAD, 'utf8').trim() : '';
  const read = (name) => (fs.existsSync(`${WORK}/${name}`) ? fs.readFileSync(`${WORK}/${name}`, 'utf8') : '');
  const closing = 'Return your final answer as JSON in the required format. Use null for a field that does not apply.';
  const prompt = resume ? `${process.env.RESUME_PROMPT || "Continue the task from where you stopped. When it's finished, return the structured result."} ${closing}` : `${read('system.md')}\n\n${read('prompt.md')}\n\n${closing}`;
  const args = ['exec', ...(resume ? ['resume', resume] : []), '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '--output-schema', '/tmp/schema.json', '-o', '/tmp/last.txt'];
  if (process.env.MODEL) args.push('-m', process.env.MODEL);
  if (effortOf()) args.push('-c', `model_reasoning_effort="${effortOf()}"`);
  args.push('-');
  const child = spawn(CODEX, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end(prompt);
  child.stderr.on('data', (d) => process.stderr.write(d));
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig));

  let thread = resume;
  let n = 0;
  let turns = 0;
  let last = '';
  const usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
  const errors = [];
  let buf = '';
  const handle = (line) => {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (e.type === 'thread.started') {
      thread = e.thread_id;
      fs.writeFileSync(THREAD, thread);
      out({ type: 'system', subtype: 'init', session_id: thread, model: process.env.MODEL ?? null });
    } else if (e.type === 'turn.completed') {
      turns++;
      for (const k of Object.keys(usage)) usage[k] += e.usage?.[k] ?? 0;
    } else if (e.type === 'error' || e.type === 'turn.failed') {
      const message = String(e.message ?? e.error?.message ?? '').slice(0, 1000);
      if (message && !errors.includes(message)) errors.push(message);
    } else if (e.item) {
      if (e.type === 'item.completed' && e.item.type === 'agent_message') last = e.item.text ?? '';
      translate(e, ++n);
    }
  };
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      handle(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  });
  const code = await new Promise((resolve) => child.on('close', resolve));
  if (buf.trim()) handle(buf);

  let structured;
  if (code === 0 && !errors.length) {
    try {
      structured = dropNulls(JSON.parse(last));
    } catch {
      errors.push("Codex's final message was not the JSON result Workshop asked for.");
    }
  }
  // After the session, so the reading Workshop keeps is the latest; and a limit hit mid-run pauses the run.
  const after = await reportUsage();
  if (structured === undefined && !errors.length) errors.push(`Codex exited with code ${code} and no result.`);
  if (structured === undefined && after.ok && after.reached && !errors.some((e) => /limit/i.test(e))) errors.push('The ChatGPT plan reached its usage limit.');
  out({
    type: 'result',
    subtype: structured === undefined ? 'error_during_execution' : 'success',
    is_error: structured === undefined,
    structured_output: structured,
    result: last,
    errors: structured === undefined ? errors : [],
    session_id: thread,
    num_turns: Math.max(turns, n),
    duration_ms: Date.now() - started,
    usage: usageOf(usage),
    total_cost_usd: listCost(usage),
  });
  return structured === undefined ? 1 : 0;
}

async function probe() {
  const usage = await reportUsage();
  out({ type: 'result', subtype: usage.ok ? 'success' : 'error_during_execution', is_error: !usage.ok, result: usage.ok ? 'OK' : usage.reason, errors: usage.ok ? [] : [usage.reason], num_turns: 0 });
  return usage.ok ? 0 : 1;
}

/** Prints the models the sign-in offers. Signed out, Codex lists its built-in ones, so the account is checked first. */
async function models() {
  const account = await ask('account/read', { refreshToken: false });
  const answer = account?.account ? await ask('model/list', { limit: 100 }) : (account?.error ? account : { error: 'Codex is not signed in.' });
  const found = (answer?.data ?? []).filter((m) => !m.hidden).map((m) => ({ id: m.model ?? m.id, is: 'yes', label: m.displayName }));
  out({ type: 'workshop_models', ...(found.length ? { models: found } : { error: answer?.error ?? "Codex didn't list any models." }) });
  return found.length ? 0 : 1;
}

/** The answer in Codex's output (`exec --json`, one event a line): its last message, and any errors. */
export function answerOf(output) {
  let text = '';
  const errors = [];
  for (const line of String(output).split('\n')) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === 'item.completed' && e.item?.type === 'agent_message') text = e.item.text ?? '';
    else if (e.type === 'error' || e.type === 'turn.failed') {
      const message = String(e.message ?? e.error?.message ?? '').slice(0, 1000);
      if (message && !errors.includes(message)) errors.push(message);
    }
  }
  return { text, errors };
}

async function question() {
  const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', '-c', 'model_reasoning_effort="low"'];
  if (process.env.MODEL) args.push('-m', process.env.MODEL);
  args.push('-');
  const child = spawn(CODEX, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end(`${process.env.SYSTEM ?? ''}\n\n${process.env.PROMPT ?? ''}`);
  child.stderr.on('data', (d) => process.stderr.write(d));
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  const code = await new Promise((resolve) => child.on('close', resolve));
  const { text, errors } = answerOf(output);
  const ok = code === 0 && !errors.length && Boolean(text.trim());
  if (!ok && !errors.length) errors.push(`Codex exited with code ${code} and no answer.`);
  out({ type: 'result', subtype: ok ? 'success' : 'error_during_execution', is_error: !ok, result: text, errors: ok ? [] : errors, num_turns: 1 });
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  ({ probe, models, ask: question }[process.argv[2]] ?? run)().then(
    (code) => process.exit(code),
    (err) => {
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [String(err?.message ?? err)], num_turns: 0 });
      process.exit(1);
    },
  );
}
