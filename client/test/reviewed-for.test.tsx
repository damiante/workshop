import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AgentClassView } from '../../server/src/api-types.ts';
import { ReviewedFor } from '../src/components/ReviewedFor.tsx';

const agent: AgentClassView = {
  name: 'implement',
  label: 'Implementation',
  description: '',
  shapes: ['staged'],
  build: null,
  model: 'claude-sonnet-5-5',
  effort: null,
  billing: 'subscription',
  prompt: '',
  defaultPrompt: '',
  customised: false,
  defaultBefore: null,
  defaultUnknown: false,
  protocol: '',
  maxTurns: 100,
  timeoutMin: 60,
  reviewedModel: null,
  reviewedClaudeCode: null,
  claudeCode: null,
  drift: [],
};
const render = (a: Partial<AgentClassView>) => renderToStaticMarkup(<ReviewedFor agent={{ ...agent, ...a }} onReview={() => {}} />);

describe('ReviewedFor', () => {
  it('says the values are recorded at the next run when nothing is recorded', () => {
    expect(render({})).toContain('next run');
  });

  it('shows what the agent was reviewed for', () => {
    const html = render({ reviewedModel: 'claude-sonnet-5-5', reviewedClaudeCode: '2.1.1', claudeCode: '2.1.1' });
    expect(html).toContain('Reviewed for claude-sonnet-5-5 with Claude Code 2.1.1.');
    expect(html).not.toContain('Mark as reviewed');
  });

  it('notes the drift and offers to mark it reviewed', () => {
    const html = render({ reviewedModel: 'claude-opus-5-5', reviewedClaudeCode: '2.1.1', claudeCode: null, drift: ['model'] });
    expect(html).toContain('now runs claude-sonnet-5-5 with Claude Code an unknown version');
    expect(html).toContain('reviewed for claude-opus-5-5 with Claude Code 2.1.1');
    expect(html).toContain('Mark as reviewed');
  });
});
