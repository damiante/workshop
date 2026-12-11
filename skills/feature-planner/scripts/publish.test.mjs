// node --test skills/feature-planner/scripts/publish.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTickets, plan, requestsFor } from './publish.mjs';

const t = (id, deps = [], extra = {}) => ({ id, title: `[${id}] ${id}`, body: '', deps, labels: [], file: `${id}.json`, ...extra });

test('orders least dependent first, keeping file order within a wave', () => {
  const { order, errors } = plan([t('C', ['B']), t('B', ['A']), t('D', ['A']), t('A')]);
  assert.deepEqual(errors, []);
  assert.deepEqual(order.map((x) => x.id), ['A', 'B', 'D', 'C']);
});

test('rejects cycles, unknown ids and self links', () => {
  assert.match(plan([t('A', ['B']), t('B', ['A'])]).errors[0], /cycle/);
  assert.match(plan([t('A', ['Z'])]).errors[0], /unknown dependency Z/);
  assert.match(plan([t('A', ['A'])]).errors[0], /itself/);
});

test('rejects more than 100 dependents on one blocker', () => {
  const many = Array.from({ length: 101 }, (_, i) => t(`X${i}`, ['A']));
  assert.match(plan([t('A'), ...many]).errors[0], /blocks 101/);
});

test('counts create, links and release; gates are never released', () => {
  const { order } = plan([t('A'), t('G', ['A'], { gate: true }), t('B', ['G'])]);
  assert.equal(requestsFor(order), 1 + 2 + 2 + 3);
});

test('links to issues already on GitHub without creating them', () => {
  const { order, errors } = plan([t('B', ['A', '#102']), t('A', ['#102'])]);
  assert.deepEqual(errors, []);
  assert.deepEqual(order.map((x) => x.id), ['A', 'B']);
  assert.equal(requestsFor(order), 1 + 3 + 4);
});

test('accepts a batch written the Workshop way', () => {
  const dir = mkdtempSync(join(tmpdir(), 'batch-'));
  const ticket = (id, deps, labels) => ({ id, title: `Ticket ${id}`, body: `Part of docs/plans/x/PLAN.md: ${id}`, deps, labels });
  writeFileSync(join(dir, '02-b.json'), JSON.stringify(ticket('b', ['a', '#123'], ['workshop/size:s'])));
  writeFileSync(join(dir, '01-a.json'), JSON.stringify(ticket('a', ['#123'], [])));
  writeFileSync(join(dir, '03-c.json'), JSON.stringify(ticket('c', ['b'], [])));
  const { order, errors } = plan(loadTickets(dir));
  assert.deepEqual(errors, []);
  assert.deepEqual(order.map((x) => x.id), ['a', 'b', 'c']);
});
