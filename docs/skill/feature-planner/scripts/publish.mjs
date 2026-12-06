#!/usr/bin/env node
// Validates a ticket DAG and publishes it to GitHub for Workshop, least dependent first, within GitHub's rate limits.
//
//   node publish.mjs check   <tickets-dir>                    validate, print the order and the request budget
//   node publish.mjs publish <tickets-dir> --repo owner/name  create, link and release (resumable: re-run to continue)
//   node publish.mjs gates   <tickets-dir> --repo owner/name  close gate issues whose blockers are all closed
//
// <tickets-dir> holds one JSON file per ticket: { id, title, body, deps: [ids], labels?: [], gate?: true }.
// A dep written "#123" is an issue already on GitHub: the ticket is linked to it but it isn't created.
// Progress is kept in <tickets-dir>/manifest.json. Create <tickets-dir>/PAUSE to stop cleanly after the current step.
// Token: GITHUB_TOKEN, else `gh auth token`. Node 20+, no dependencies.
import { readFileSync, writeFileSync, readdirSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SKIP = 'workshop/skip';
export const isExisting = (dep) => /^#\d+$/.test(dep);
export const MAX_LINKS = 100; // GitHub's cap on "blocked by" (and "blocking") relations per issue
export const PER_HOUR = 450; // GitHub's secondary limit on content creation is about 500/hour
export const PER_MINUTE = 70; // ...and about 80/minute

export function loadTickets(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f !== 'manifest.json')
    .sort()
    .map((f) => ({ deps: [], labels: [], ...JSON.parse(readFileSync(join(dir, f), 'utf8')), file: f }));
}

/** Returns { order, errors }. order is topological, least dependent first (by depth, then file order). */
export function plan(tickets) {
  const errors = [];
  const byId = new Map();
  for (const t of tickets) {
    if (!t.id || !t.title || typeof t.body !== 'string') errors.push(`${t.file}: needs id, title and body`);
    if (byId.has(t.id)) errors.push(`${t.file}: duplicate id ${t.id}`);
    byId.set(t.id, t);
  }
  const dependents = new Map(tickets.map((t) => [t.id, 0]));
  for (const t of tickets) {
    if (new Set(t.deps).size !== t.deps.length) errors.push(`${t.id}: repeats a dependency`);
    for (const d of t.deps) {
      if (isExisting(d)) continue;
      if (d === t.id) errors.push(`${t.id}: depends on itself`);
      else if (!byId.has(d)) errors.push(`${t.id}: unknown dependency ${d}`);
      else dependents.set(d, dependents.get(d) + 1);
    }
    if (t.deps.length > MAX_LINKS) errors.push(`${t.id}: ${t.deps.length} blockers, GitHub allows ${MAX_LINKS}; depend on a gate instead`);
  }
  for (const [id, n] of dependents) if (n > MAX_LINKS) errors.push(`${id}: blocks ${n} tickets, GitHub allows ${MAX_LINKS}; put gates between`);
  if (errors.length) return { order: [], errors };

  const depth = new Map();
  const visiting = new Set();
  const depthOf = (id, path) => {
    if (depth.has(id)) return depth.get(id);
    if (visiting.has(id)) throw new Error(`cycle: ${[...path, id].join(' -> ')}`);
    visiting.add(id);
    const d = Math.max(-1, ...byId.get(id).deps.filter((x) => !isExisting(x)).map((x) => depthOf(x, [...path, id]))) + 1;
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  try {
    for (const t of tickets) depthOf(t.id, []);
  } catch (e) {
    return { order: [], errors: [e.message] };
  }
  const index = new Map(tickets.map((t, i) => [t.id, i]));
  const order = [...tickets].sort((a, b) => depth.get(a.id) - depth.get(b.id) || index.get(a.id) - index.get(b.id));
  return { order, errors, depth };
}

export const requestsFor = (order) => 1 + order.reduce((n, t) => n + 1 + t.deps.length + (t.gate ? 0 : 1), 0);

// --- GitHub ---

let token;
const sent = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function throttle() {
  for (;;) {
    const now = Date.now();
    while (sent.length && now - sent[0] > 3_600_000) sent.shift();
    const lastMinute = sent.filter((t) => now - t < 60_000);
    if (sent.length < PER_HOUR && lastMinute.length < PER_MINUTE) return void sent.push(now);
    const wait = sent.length >= PER_HOUR ? sent[0] + 3_600_000 - now : lastMinute[0] + 60_000 - now;
    console.log(`rate budget used, waiting ${Math.ceil(wait / 1000)}s`);
    await sleep(wait + 500);
  }
}

async function gh(method, path, body) {
  if (method !== 'GET') await throttle();
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'workshop-feature-planner' },
      body: body && JSON.stringify(body),
    });
    if (res.ok) return res.status === 204 ? null : res.json();
    const text = await res.text();
    const limited = res.status === 429 || (res.status === 403 && /rate limit/i.test(text));
    if (limited || (res.status >= 500 && attempt < 5)) {
      const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000 - Date.now();
      const wait = Number(res.headers.get('retry-after')) * 1000 || (res.headers.get('x-ratelimit-remaining') === '0' && reset > 0 ? reset : 60_000 * 2 ** Math.min(attempt, 4));
      console.log(`${method} ${path}: ${res.status}, retrying in ${Math.ceil(wait / 1000)}s`);
      await sleep(wait + 1000);
      continue;
    }
    const err = new Error(`${method} ${path}: ${res.status} ${text}`);
    err.status = res.status;
    throw err;
  }
}

// --- publish ---

function save(dir, m) {
  writeFileSync(join(dir, 'manifest.json.tmp'), JSON.stringify(m, null, 2));
  renameSync(join(dir, 'manifest.json.tmp'), join(dir, 'manifest.json'));
}

const paused = (dir) => existsSync(join(dir, 'PAUSE'));

async function publish(dir, repo, order) {
  const r = `/repos/${repo}`;
  const m = existsSync(join(dir, 'manifest.json')) ? JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) : { repo, tickets: {} };
  if (m.repo !== repo) throw new Error(`manifest is for ${m.repo}, not ${repo}`);
  if (!m.labelReady) {
    try {
      await gh('GET', `${r}/labels/${encodeURIComponent(SKIP)}`);
    } catch (e) {
      if (e.status !== 404) throw e;
      await gh('POST', `${r}/labels`, { name: SKIP, color: '9e9e9e', description: 'Workshop: not suitable. Remove to classify again' });
    }
    m.labelReady = true;
    save(dir, m);
  }
  for (const t of order) {
    if (paused(dir)) return console.log('PAUSE found, stopping');
    const s = (m.tickets[t.id] ??= { links: [] });
    if (s.creating && !s.number) {
      // A crash between sending the create and saving its number: find the issue rather than make a duplicate.
      const found = (await gh('GET', `${r}/issues?state=all&labels=${encodeURIComponent(SKIP)}&sort=created&direction=desc&per_page=100`)).find((i) => i.title === t.title);
      if (found) Object.assign(s, { number: found.number, issueId: found.id, released: false });
    }
    if (!s.number) {
      s.creating = true;
      save(dir, m);
      const made = await gh('POST', `${r}/issues`, { title: t.title, body: t.body, labels: [SKIP, ...t.labels] });
      Object.assign(s, { number: made.number, issueId: made.id, released: false, creating: false });
      save(dir, m);
      console.log(`created #${made.number} ${t.title}`);
    }
    const missing = t.deps.filter((d) => !s.links.includes(d));
    if (missing.length && s.released) {
      // The plan gained a dependency after release: hold again until the link exists.
      await gh('POST', `${r}/issues/${s.number}/labels`, { labels: [SKIP] });
      s.released = false;
      save(dir, m);
    }
    for (const d of missing) {
      if (isExisting(d) && !m.existing?.[d]) {
        (m.existing ??= {})[d] = (await gh('GET', `${r}/issues/${d.slice(1)}`)).id;
        save(dir, m);
      }
      try {
        await gh('POST', `${r}/issues/${s.number}/dependencies/blocked_by`, { issue_id: isExisting(d) ? m.existing[d] : m.tickets[d].issueId });
      } catch (e) {
        if (e.status !== 422 || !/already/i.test(e.message)) throw e;
      }
      s.links.push(d);
      save(dir, m);
    }
    if (!t.gate && !s.released) {
      try {
        await gh('DELETE', `${r}/issues/${s.number}/labels/${encodeURIComponent(SKIP)}`);
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      s.released = true;
      save(dir, m);
      console.log(`released #${s.number} (${t.deps.length} blockers linked)`);
    }
  }
  console.log(`done: ${order.length} tickets published and linked; gates stay on ${SKIP}`);
}

async function closeGates(dir, repo, order) {
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  for (const t of order.filter((x) => x.gate)) {
    const s = m.tickets[t.id];
    if (!s?.number || s.closed) continue;
    const blockers = await gh('GET', `/repos/${repo}/issues/${s.number}/dependencies/blocked_by?per_page=100`);
    if (s.links.length < t.deps.length || blockers.some((b) => b.state === 'open')) continue;
    await gh('PATCH', `/repos/${repo}/issues/${s.number}`, { state: 'closed', state_reason: 'completed' });
    s.closed = true;
    save(dir, m);
    console.log(`closed gate #${s.number}`);
  }
}

async function main() {
  const [cmd, dir] = process.argv.slice(2);
  const repo = process.argv[process.argv.indexOf('--repo') + 1];
  if (!['check', 'publish', 'gates'].includes(cmd) || !dir || (cmd !== 'check' && (!process.argv.includes('--repo') || !/^[\w.-]+\/[\w.-]+$/.test(repo)))) {
    console.error('usage: publish.mjs check <dir> | publish <dir> --repo owner/name | gates <dir> --repo owner/name');
    process.exit(2);
  }
  const { order, errors, depth } = plan(loadTickets(dir));
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exit(1);
  }
  if (cmd === 'check') {
    const n = requestsFor(order);
    const waves = Math.max(...depth.values()) + 1;
    for (const t of order) console.log(`${depth.get(t.id)}\t${t.id}\t${t.title}${t.deps.length ? `  <- ${t.deps.join(', ')}` : ''}`);
    console.log(`\n${order.length} tickets, ${waves} waves (longest chain), ${n} write requests, about ${(n / PER_HOUR).toFixed(1)} h at ${PER_HOUR}/h`);
    return;
  }
  token = process.env.GITHUB_TOKEN || execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
  await (cmd === 'publish' ? publish(dir, repo, order) : closeGates(dir, repo, order));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => (console.error(e.message), process.exit(1)));
