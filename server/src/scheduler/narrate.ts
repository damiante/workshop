import { config } from '../config.ts';
import { all } from '../db.ts';
import { publish } from '../events.ts';
import { readClaudeLine, type ClaudeRun } from '../providers/anthropic/index.ts';
import { environmentOf, getConnection, modelsOf } from '../providers/index.ts';
import { doing, readLog } from '../runs.ts';
import { getSettings } from '../settings.ts';
import type { AgentName, Billing } from '../api-types.ts';
import { AGENT_INFO } from '../workflow/prompts.ts';
import { probeHosts } from './probe.ts';

/**
 * A small model reads what each running agent did lately and says, in a sentence, what it is working on: the
 * activity line shows one command, which rarely tells you what the agent is trying to do. The model is the
 * smallest one of the connection the agent is running on (Haiku for a Claude run, the model set in place of Haiku
 * for a Codex run), so a sentence is paid for by the plan its agent is on and needs no other connection. One short
 * session per connection covers every agent running on it, at most every NARRATE_EVERY_MS, and only when an agent
 * has done something since its last sentence. Off unless the `summaries` setting is on.
 */
export const NARRATE_EVERY_MS = 2 * 60_000;
const NARRATE_TIMEOUT_MS = 90_000;
/** The latest steps of one agent that the model sees, and how much of each. */
const STEPS = 30;
const STEP_CHARS = 220;
/** Agents per request: the prompt travels as one command-line argument. */
const MAX_AGENTS = 30;

export const SYSTEM = `You write status lines for a dashboard that shows software agents at work. Each agent below is working on one ticket; you see its ticket and its latest steps, oldest first.

For each agent, write one plain sentence of at most 25 words saying what it is doing right now, in terms of the goal rather than the command: "Checking that the redrawn shrine sprites still pass the generator checks", not "Running python3 tools/check_generators.py". Present tense, no preamble, no agent name. Mention a file or tool only when it is the point. If the steps show it is stuck or repeating itself, say so.

Reply with exactly one line per agent and nothing else: the agent's number, a colon, the sentence.`;

interface Active {
  id: string;
  agent: AgentName;
  model_connection_id: number | null;
  billing: Billing;
  started_at: number;
  /** Null for a task run. */
  number: number | null;
  title: string;
}

type Block = { type: string; text?: string; name?: string; input?: Record<string, unknown> };

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, STEP_CHARS);

/** One step of an agent, as the model reads it. */
function stepOf(block: Block): string | undefined {
  if (block.type === 'text' && block.text?.trim()) return `says: ${oneLine(block.text)}`;
  if (block.type === 'tool_use') {
    const input = block.input ?? {};
    const detail = input.description ?? input.command ?? input.file_path ?? input.pattern ?? input.prompt ?? input.url ?? '';
    const more = input.description && input.command ? ` (${oneLine(String(input.command)).slice(0, 100)})` : '';
    return oneLine(`${block.name}${detail ? `: ${String(detail)}` : ''}${more}`);
  }
  return undefined;
}

/** The agent's own latest steps from its log (not its subagents'), and how many log lines there were. */
export function latestSteps(runId: string): { steps: string[]; lines: number } {
  const log = readLog(runId);
  const steps: string[] = [];
  for (let i = log.length - 1; i >= 0 && steps.length < STEPS; i--) {
    const entry = log[i]!;
    if (entry.step !== 'run' || entry.stream !== 'stdout' || !entry.text.startsWith('{"type":"assistant"')) continue;
    let event: { parent_tool_use_id?: string | null; message?: { content?: Block[] } };
    try {
      event = JSON.parse(entry.text);
    } catch {
      continue;
    }
    if (event.parent_tool_use_id) continue;
    for (const block of [...(event.message?.content ?? [])].reverse()) {
      const step = stepOf(block);
      if (step) steps.push(step);
    }
  }
  return { steps: steps.reverse(), lines: log.length };
}

/** The request for a batch of agents: each numbered from 1, with its ticket and latest steps. */
export function narratePrompt(agents: { label: string; ticket: string; minutes: number; before?: string; steps: string[] }[]): string {
  return agents
    .map((a, i) =>
      [
        `## Agent ${i + 1}: ${a.label}, ${a.minutes} min in`,
        `Ticket: ${a.ticket}`,
        a.before ? `Your last line for it: ${a.before}` : '',
        'Latest steps:',
        ...a.steps.map((s) => `- ${s}`),
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n\n');
}

/** The sentences in a reply, by agent number. */
export function parseNarration(text: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(?:agent\s*)?(\d+)\s*[:.)-]\s*(.+?)\s*$/i);
    if (m) out.set(Number(m[1]), m[2]!.slice(0, 300));
  }
  return out;
}

const seen = new Map<string, number>();
let lastAt = 0;
let busy = false;

/** Called on every scheduler tick: does nothing unless it is switched on, due, and some agent has moved on. */
export async function narrate(now = Date.now()) {
  if (busy || !getSettings().summaries || now - lastAt < NARRATE_EVERY_MS) return;
  const active = all<Active>(
    `SELECT r.id, r.agent, r.model_connection_id, r.billing, r.started_at, t.number, COALESCE(t.title, k.title) AS title FROM runs r
     LEFT JOIN tickets t ON t.id = r.ticket_id LEFT JOIN tasks k ON k.id = r.task_id
     WHERE r.status = 'running' AND r.step = 'run' AND r.agent != 'classifier' ORDER BY r.started_at`,
  );
  for (const id of [...doing.keys()]) if (!active.some((r) => r.id === id)) doing.delete(id);
  for (const id of [...seen.keys()]) if (!active.some((r) => r.id === id)) seen.delete(id);
  const batch: { run: Active; steps: string[]; lines: number }[] = [];
  for (const run of active) {
    const { steps, lines } = latestSteps(run.id);
    if (steps.length && lines !== seen.get(run.id)) batch.push({ run, steps, lines });
    if (batch.length === MAX_AGENTS) break;
  }
  if (!batch.length) return;
  busy = true;
  lastAt = now;
  try {
    // Each agent's sentence comes from the smallest model of the connection that agent is running on.
    let changed = false;
    await Promise.all(
      [...byConnection(batch)].map(async ([connectionId, group]) => {
        try {
          const prompt = narratePrompt(
            group.map(({ run, steps }) => ({
              label: AGENT_INFO[run.agent].label,
              ticket: run.number === null ? run.title : `#${run.number} ${run.title}`,
              minutes: Math.round((now - run.started_at) / 60_000),
              before: doing.get(run.id)?.text,
              steps,
            })),
          );
          const said = parseNarration(await ask(connectionId, group[0]!.run.billing, prompt));
          group.forEach(({ run, lines }, i) => {
            const text = said.get(i + 1);
            if (!text) return;
            seen.set(run.id, lines);
            doing.set(run.id, { text, at: Date.now() });
            changed = true;
          });
        } catch (err) {
          const name = connectionId === null ? 'no connection' : (getConnection(connectionId)?.name ?? `connection ${connectionId}`);
          console.warn(`Couldn't summarise what the agents on ${name} are doing: ${(err as Error).message}`);
        }
      }),
    );
    if (changed) publish('activity');
  } finally {
    busy = false;
  }
}

/** The runs by the model connection each is on, in the order given. */
export function byConnection<T extends { run: { model_connection_id: number | null } }>(batch: T[]): Map<number | null, T[]> {
  const groups = new Map<number | null, T[]>();
  for (const item of batch) groups.set(item.run.model_connection_id, [...(groups.get(item.run.model_connection_id) ?? []), item]);
  return groups;
}

/** One question to the smallest model of a connection, in a throwaway container on an agent host, with that connection's credential. */
export async function ask(connectionId: number | null, billing: Billing, prompt: string): Promise<string> {
  const conn = connectionId ? getConnection(connectionId) : undefined;
  if (!conn) throw new Error('the model connection is gone');
  const host = probeHosts()[0];
  if (!host) throw new Error('no agent host is switched on and reachable');
  const env = environmentOf(host);
  const id = await env.start({
    image: config.agentImage,
    ...modelsOf(conn).ask(billing, SYSTEM, prompt),
    labels: { 'workshop.instance': config.instance, 'workshop.probe': 'narrate' },
    cpus: 1,
    memoryMb: 1024,
  });
  const claude: ClaudeRun = {};
  try {
    await Promise.race([
      env.follow(id, 0, (l) => {
        if (l.stream === 'stdout') readClaudeLine(claude, l.text);
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('it took too long')), NARRATE_TIMEOUT_MS)),
    ]);
  } finally {
    await env.remove(id).catch(() => {});
  }
  if (!claude.result || claude.result.isError) throw new Error(claude.result?.text || claude.result?.errors.join(' ') || 'no reply');
  return claude.result.text ?? '';
}

/** For tests. */
export function resetNarration() {
  seen.clear();
  lastAt = 0;
  busy = false;
}
