import { describe, expect, it } from 'vitest';
import { hitUsageLimit, readClaudeLine, type ClaudeRun } from '../src/providers/anthropic/index.ts';

// Shapes copied from real `claude -p --output-format stream-json --verbose --json-schema …` output (Claude Code 2.1.289).
const RATE_ALLOWED = {
  type: 'rate_limit_event',
  rate_limit_info: {
    status: 'allowed',
    resetsAt: 1791897000,
    rateLimitType: 'five_hour',
    overageStatus: 'rejected',
    isUsingOverage: false,
    unifiedWindows: { five_hour: { utilization: 0.44, resetsAt: 1791897000 }, seven_day: { utilization: 0.07, resetsAt: 1792087200 } },
  },
};
const SUCCESS = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: 's1',
  total_cost_usd: 0.31,
  usage: { input_tokens: 6, cache_creation_input_tokens: 35984, cache_read_input_tokens: 35447, output_tokens: 597 },
  structured_output: { decision: 'accept', size: 'xs', reason: 'fixture test' },
  result: '{"decision":"accept","size":"xs","reason":"fixture test"}',
};

const read = (...events: unknown[]) => events.reduce<ClaudeRun>((run, e) => readClaudeLine(run, typeof e === 'string' ? e : JSON.stringify(e)), {});

describe('readClaudeLine', () => {
  it('reads the skills from the init message, or its slash commands', () => {
    expect(read({ type: 'system', subtype: 'init', session_id: 's', skills: ['example'], slash_commands: ['compact'] }).skills).toEqual(['example']);
    expect(read({ type: 'system', subtype: 'init', session_id: 's', slash_commands: ['compact', 'example'] }).skills).toEqual(['compact', 'example']);
    expect(read({ type: 'system', subtype: 'init', session_id: 's' }).skills).toBeUndefined();
    expect(read({ type: 'system', subtype: 'init', session_id: 's', claude_code_version: '2.1.296' }).claudeCodeVersion).toBe('2.1.296');
    expect(read({ type: 'system', subtype: 'init', session_id: 's' }).claudeCodeVersion).toBeUndefined();
  });

  it('collects session, usage windows, activity and the result', () => {
    const run = read(
      { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-haiku-5-5' },
      RATE_ALLOWED,
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '' }] } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test\n# second line' } }] } },
      'not json',
      SUCCESS,
    );
    expect(run.sessionId).toBe('s1');
    expect(run.usage).toEqual({ fiveHour: { pct: 44, resetsAt: 1791897000_000 }, sevenDay: { pct: 7, resetsAt: 1792087200_000 } });
    expect(run.activity).toBe('Bash: npm test');
    expect(run.result).toMatchObject({ subtype: 'success', isError: false, inputTokens: 71437, outputTokens: 597, costUsd: 0.31 });
    expect(run.result?.structured).toEqual({ decision: 'accept', size: 'xs', reason: 'fixture test' });
    expect(run.limit).toBeUndefined();
    expect(hitUsageLimit(run)).toBe(false);
  });

  describe('usage counted response by response', () => {
    // One API response is printed once per content block, each time with the same id and usage.
    const reply = (id: string, usage: object, content: object[], parent?: string) => ({ type: 'assistant', parent_tool_use_id: parent ?? null, message: { id, usage, content } });
    const usage = (input: number, created: number, read: number) => ({ input_tokens: input, cache_creation_input_tokens: created, cache_read_input_tokens: read, output_tokens: 3 });

    it('adds each response once, however many blocks it prints', () => {
      const run = read(
        reply('m1', usage(6, 1000, 0), [{ type: 'thinking', thinking: '' }]),
        reply('m1', usage(6, 1000, 0), [{ type: 'text', text: 'x'.repeat(110) }]),
        reply('m1', usage(6, 1000, 0), [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }]),
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
        reply('m2', usage(4, 200, 1006), [{ type: 'text', text: 'Done.' }]),
      );
      expect(run.spent).toMatchObject({ inputTokens: 1006 + 1210, responses: 2 });
      // An estimate from what was written; the 3 printed with each response isn't the final count.
      expect(run.spent!.outputTokens).toBe(100 + Math.round(('Bash'.length + '{"command":"npm test"}'.length) / 1.1) + Math.round(5 / 1.1));
    });

    it("counts a subagent's responses too, and nothing for a line without usage", () => {
      const run = read(reply('m1', usage(1, 0, 99), [{ type: 'text', text: 'a' }]), reply('s1', usage(1, 0, 49), [{ type: 'text', text: 'b' }], 't9'), { type: 'assistant', error: 'rate_limit', message: { content: [] } });
      expect(run.spent).toMatchObject({ inputTokens: 150, responses: 2 });
      expect(read(RATE_ALLOWED).spent).toBeUndefined();
    });

    it("takes a result's totals from modelUsage when it has them, which include what usage leaves out", () => {
      const modelUsage = {
        'claude-a': { inputTokens: 10, cacheCreationInputTokens: 40000, cacheReadInputTokens: 36000, outputTokens: 700, costUSD: 0.3 },
        'claude-b': { inputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 1000, outputTokens: 50, costUSD: 0.01 },
      };
      expect(read({ ...SUCCESS, modelUsage }).result).toMatchObject({ inputTokens: 77015, outputTokens: 750, costUsd: 0.31 });
      expect(read(SUCCESS).result).toMatchObject({ inputTokens: 6 + 35984 + 35447, outputTokens: 597 });
      expect(read({ ...SUCCESS, modelUsage: {} }).result).toMatchObject({ inputTokens: 71437, outputTokens: 597 });
    });
  });

  it("takes the turn count from the result, and counts the agent's own responses when there is none", () => {
    expect(read({ ...SUCCESS, num_turns: 42 }).result).toMatchObject({ turns: 42 });
    expect(read(SUCCESS).result!.turns).toBeUndefined();
    const reply = (id: string, parent?: string) => ({ type: 'assistant', parent_tool_use_id: parent ?? null, message: { id, usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'x' }] } });
    // One response printed twice, a subagent's response, then another of the agent's own.
    expect(read(reply('m1'), reply('m1'), reply('s1', 't9'), reply('m2')).ownResponses).toBe(2);
  });

  it('keeps the reported result when later turns of the session end without one', () => {
    const report = (summary: string) => ({ type: 'result', subtype: 'success', is_error: false, structured_output: { outcome: 'done', summary } });
    const wakeup = { type: 'result', subtype: 'success', is_error: false, result: 'Nothing is left to do, so I stopped the loop.' };
    expect(read(report('first'), report('after review'), wakeup).result?.structured).toEqual({ outcome: 'done', summary: 'after review' });

    const failed = read(report('first'), { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1791897000 } }, { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'] });
    expect(failed.result).toMatchObject({ isError: false, structured: { outcome: 'done', summary: 'first' } });
    expect(hitUsageLimit(failed)).toBe(false);
  });

  it('pauses on a rejected limit or a rate-limited failure, not on a warning', () => {
    const warn = read({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: 1791897000 } }, SUCCESS);
    expect(warn.limit).toBeUndefined();
    expect(hitUsageLimit(warn)).toBe(false);

    expect(hitUsageLimit(read({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1791897000 } }))).toBe(true);
    const failed = read(
      { type: 'system', subtype: 'api_retry', error: 'rate_limit' },
      { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['API Error: 429'] },
    );
    expect(hitUsageLimit(failed)).toBe(true);
  });

  it('recognises a credential failure (real shape from a container with no token)', () => {
    const run = read(
      { type: 'assistant', error: 'authentication_failed', is_api_error_message: true, message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } },
      { type: 'result', subtype: 'success', is_error: true, terminal_reason: 'api_error', result: 'Not logged in · Please run /login' },
    );
    expect(run.apiError).toBe('authentication_failed');
    expect(run.result).toMatchObject({ isError: true, text: 'Not logged in · Please run /login' });
    expect(hitUsageLimit(run)).toBe(false);
  });

  it('flags paid overage so new launches stop', () => {
    const run = read({ ...RATE_ALLOWED, rate_limit_info: { ...RATE_ALLOWED.rate_limit_info, isUsingOverage: true } });
    expect(run.limit?.status).toBe('overage');
  });

  describe('turn boundaries', () => {
    // Shapes as in real stream-json: tool calls carry ids, results name the call, subagent lines name their Task call.
    const use = (ids: string[], parent: string | null = null) => ({
      type: 'assistant',
      message: { role: 'assistant', content: ids.map((id) => ({ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } })) },
      parent_tool_use_id: parent,
      session_id: 's1',
    });
    const done = (id: string, parent: string | null = null) => ({
      type: 'user',
      message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: 'ok', is_error: false }] },
      parent_tool_use_id: parent,
      session_id: 's1',
    });

    it('ends a turn only once every parallel tool call has returned', () => {
      const run: ClaudeRun = {};
      const step = (e: object) => readClaudeLine(run, JSON.stringify(e));
      step(use(['toolu_a', 'toolu_b']));
      expect(run).toMatchObject({ openTools: ['toolu_a', 'toolu_b'], boundary: false });
      step(done('toolu_a'));
      expect(run).toMatchObject({ openTools: ['toolu_b'], boundary: false });
      step(done('toolu_b'));
      expect(run).toMatchObject({ openTools: [], boundary: true });
      step(RATE_ALLOWED);
      expect(run.boundary).toBe(false);
    });

    it("ignores a subagent's tool calls", () => {
      const run = read(use(['toolu_task']), use(['toolu_x'], 'toolu_task'), done('toolu_x', 'toolu_task'));
      expect(run).toMatchObject({ openTools: ['toolu_task'], boundary: false });
      expect(readClaudeLine(run, JSON.stringify(done('toolu_task')))).toMatchObject({ openTools: [], boundary: true });
    });
  });

});
