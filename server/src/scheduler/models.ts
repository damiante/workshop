// Which models each AI model connection offers. Looked up when a connection is added, edited or checked, and once a
// day: an API key's from Anthropic's model list, a subscription's by a short step on an agent host. Two
// subscriptions with the same provider can be on different plans, so each connection keeps its own list.
import { config } from '../config.ts';
import { modelLabel } from '../providers/anthropic/index.ts';
import { environmentOf, getConnection, hasApiKey, hasSubscription, listConnections, modelsOf, setModels, type Connection } from '../providers/index.ts';
import type { FoundModels, ModelInfo } from '../providers/types.ts';
import { probeHosts, withTimeout } from './probe.ts';

const REFRESH_MS = 24 * 3600_000;
/** After a look-up that failed, the daily check waits this long before it tries again. */
const RETRY_MS = 3600_000;
/** How long one host may take: a few one-word turns, three at a time. */
const STEP_TIMEOUT_MS = 180_000;

export interface ModelsRefresh {
  /** What to tell the person who asked, in sentences without their full stops. */
  notes: string[];
  /** Why the API key's models couldn't be read, which also means the key doesn't work. */
  apiError?: string;
}

/** One model's answer: `credits` means it only answers for money outside the plan, `unknown` that it couldn't be told this time. */
interface Answer {
  id: string;
  is: 'yes' | 'no' | 'credits' | 'unknown';
  label?: string;
}

const running = new Map<number, Promise<ModelsRefresh>>();
const failedAt = new Map<number, number>();

/** A removed connection's id can be reused. */
export const forgetModels = (connectionId: number) => void failedAt.delete(connectionId);

/** Runs the provider's step on one host and reads the line it prints. */
async function askOn(host: Connection, conn: Connection, skip: string[]): Promise<Answer[]> {
  const env = environmentOf(host);
  const provider = modelsOf(conn);
  await env.ensureImage(config.agentImage);
  const step = provider.modelsStep!(skip);
  const id = await env.start({
    image: config.agentImage,
    ...step,
    env: { ...provider.launchEnv('subscription'), ...step.env },
    labels: { 'workshop.instance': config.instance, 'workshop.probe': String(conn.id) },
  });
  let answer: { models?: Answer[]; error?: string } | undefined;
  let last = '';
  try {
    await withTimeout(
      env.follow(id, 0, (l) => {
        if (l.text.trim()) last = l.text.trim().slice(0, 300);
        try {
          const event = JSON.parse(l.text);
          if (event?.type === 'workshop_models') answer = event;
        } catch {
          // Other output.
        }
      }),
      STEP_TIMEOUT_MS,
    );
  } catch (e) {
    if (!answer) throw e; // a log stream that never closes doesn't matter once the answer is in
  } finally {
    await env.remove(id).catch(() => {});
  }
  if (!answer?.models) throw new Error(answer?.error ?? (last || 'the check printed nothing'));
  return answer.models;
}

async function askSubscription(conn: Connection, skip: string[]): Promise<Answer[]> {
  const hosts = probeHosts();
  if (!hosts.length) throw new Error('no agent host is switched on and reachable');
  const failures: string[] = [];
  for (const host of hosts) {
    try {
      return await askOn(host, conn, skip);
    } catch (e) {
      failures.push(`${hosts.length > 1 ? `on ${host.name}: ` : ''}${(e as Error).message.replace(/\.+$/, '')}`);
    }
  }
  throw new Error(failures.join('. '));
}

/** What the answers mean for the stored list. A model that couldn't be told keeps its place, or gets one if nothing was known before. */
export function applyAnswers(before: FoundModels | null, answers: Answer[], skipped: string[] = []): Pick<FoundModels, 'subscription' | 'credits'> {
  const had = before?.subscription;
  const offered = answers.filter((a) => a.is === 'yes' || (a.is === 'unknown' && (!had || had.some((m) => m.id === a.id))));
  return {
    subscription: offered.map((a): ModelInfo => ({ id: a.id, label: modelLabel(a.id, a.label) })),
    credits: [...new Set([...skipped, ...answers.filter((a) => a.is === 'credits').map((a) => a.id)])],
  };
}

async function lookUp(connectionId: number, all: boolean): Promise<ModelsRefresh> {
  const conn = getConnection(connectionId)!;
  const provider = modelsOf(conn);
  const found: FoundModels = {};
  const result: ModelsRefresh = { notes: [] };
  const why = (e: unknown) => (e as Error).message.replace(/\.+$/, '');
  const api = async () => {
    if (!hasApiKey(conn) || !provider.apiModels) return;
    try {
      found.api = await provider.apiModels();
      result.notes.push(`The API key offers ${found.api.length} models`);
    } catch (e) {
      result.apiError = why(e);
    }
  };
  const subscription = async () => {
    if (!hasSubscription(conn) || !provider.modelsStep) return;
    const skip = all ? [] : (conn.models?.credits ?? []);
    try {
      Object.assign(found, applyAnswers(conn.models, await askSubscription(conn, skip), skip));
      result.notes.push(`The subscription offers ${found.subscription!.map((m) => m.label).join(', ')}`);
    } catch (e) {
      failedAt.set(connectionId, Date.now());
      console.error(`[models] ${conn.name}: ${why(e)}`);
      result.notes.push(`Couldn't look up the subscription's models, so its list stays as it was: ${why(e)}`);
    }
  };
  await Promise.all([api(), subscription()]);
  if (result.apiError) {
    failedAt.set(connectionId, Date.now());
    console.error(`[models] ${conn.name}: ${result.apiError}`);
  }
  // Edited or removed meanwhile: the answer may be another account's.
  const now = getConnection(connectionId);
  if (now && now.updatedAt === conn.updatedAt && (found.api || found.subscription)) setModels(connectionId, { ...now.models, ...found }, !failedAt.has(connectionId));
  return result;
}

/** Looks up a connection's models and stores them. Never throws; a look-up already running is shared. `all` also tries models known to cost extra. */
export function refreshModels(connectionId: number, all = false): Promise<ModelsRefresh> {
  const already = running.get(connectionId);
  if (already) return already;
  failedAt.delete(connectionId);
  const pending = lookUp(connectionId, all).finally(() => running.delete(connectionId));
  running.set(connectionId, pending);
  return pending;
}

/** The daily look-up, for every connection in use whose list is over a day old or was never read. */
export async function refreshDueModels(now: number): Promise<void> {
  const due = listConnections('model').filter((c) => {
    if (c.paused || now - (c.modelsCheckedAt ?? 0) < REFRESH_MS || now - (failedAt.get(c.id) ?? 0) < RETRY_MS) return false;
    const provider = modelsOf(c);
    return Boolean((hasApiKey(c) && provider.apiModels) || (hasSubscription(c) && provider.modelsStep && probeHosts().length));
  });
  await Promise.all(due.map((c) => refreshModels(c.id).catch((e) => console.error('[models]', e))));
}
