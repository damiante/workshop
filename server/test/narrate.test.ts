import { describe, expect, it } from 'vitest';
import { byConnection, narratePrompt, parseNarration } from '../src/scheduler/narrate.ts';
import { AnthropicProvider } from '../src/providers/anthropic/index.ts';
import { CodexProvider } from '../src/providers/openai/index.ts';
// @ts-expect-error a plain script that also runs inside the agent container
import { answerOf } from '../src/providers/openai/codex-run.mjs';

describe('summarising what agents are doing', () => {
  it('numbers the agents from 1 and shows each one its ticket, its last line and its steps', () => {
    const prompt = narratePrompt([
      { label: 'Implementation', ticket: '#7 Add a dark mode', minutes: 12, steps: ['Read: src/theme.css', 'says: The toggle is wired; running the tests.'] },
      { label: 'Design', ticket: '#9 Search', minutes: 3, before: 'Reading how the index is built.', steps: ['Bash: List the indexers (ls src/index)'] },
    ]);
    expect(prompt).toContain('## Agent 1: Implementation, 12 min in\nTicket: #7 Add a dark mode\nLatest steps:\n- Read: src/theme.css');
    expect(prompt).toContain('## Agent 2: Design, 3 min in\nTicket: #9 Search\nYour last line for it: Reading how the index is built.\nLatest steps:');
  });

  it('reads one sentence per numbered line and ignores anything else', () => {
    const said = parseNarration('Here you go:\n1: Wiring the dark mode toggle and running the tests.\n\nAgent 2. Working out how search should index tickets.\nnot a line');
    expect([...said]).toEqual([
      [1, 'Wiring the dark mode toggle and running the tests.'],
      [2, 'Working out how search should index tickets.'],
    ]);
  });

  it('asks for each agent on the connection it is running on', () => {
    const run = (id: string, model_connection_id: number | null) => ({ run: { id, model_connection_id } });
    const groups = byConnection([run('a', 1), run('b', 2), run('c', 1)]);
    expect([...groups].map(([conn, items]) => [conn, items.map((i) => i.run.id)])).toEqual([
      [1, ['a', 'c']],
      [2, ['b']],
    ]);
  });

  it("puts the question to each provider's smallest model with that provider's own credential", () => {
    const claude = new AnthropicProvider({}, { oauthToken: 'tok' }).ask('subscription', 'Be brief.', 'What now?');
    expect(claude.env).toMatchObject({ MODEL: 'claude-haiku-5-5', SYSTEM: 'Be brief.', PROMPT: 'What now?', CLAUDE_CODE_OAUTH_TOKEN: 'tok' });
    expect(claude.cmd[0]).toContain('--tools ""');

    const codex = new CodexProvider({}).ask('subscription', 'Be brief.', 'What now?');
    expect(codex.env).toMatchObject({ MODEL: 'gpt-6-luna', SYSTEM: 'Be brief.', PROMPT: 'What now?', CODEX_HOME: '/codex' });
    expect(codex.cmd[0]).toContain('codex-run.mjs ask');
    expect(codex.mounts).toEqual([{ volume: 'workshop-codex-home', target: '/codex' }]);
    expect(new CodexProvider({ small: 'gpt-6.1-terra' }).ask('subscription', '', '').env.MODEL).toBe('gpt-6.1-terra');
  });

  it("reads Codex's answer as its last message, and its errors", () => {
    const lines = [
      { type: 'thread.started', thread_id: 't' },
      { type: 'item.completed', item: { type: 'reasoning', text: 'hm' } },
      { type: 'item.completed', item: { type: 'agent_message', text: '1: Running the tests.' } },
      { type: 'turn.completed', usage: {} },
    ];
    expect(answerOf(lines.map((l) => JSON.stringify(l)).join('\n') + '\nnot json')).toEqual({ text: '1: Running the tests.', errors: [] });
    expect(answerOf(JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } })).errors).toEqual(['usage limit reached']);
  });
});
