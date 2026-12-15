import { describe, expect, it } from 'vitest';
import { planTaskBody, planTitle } from '../src/plan.ts';

describe('planTaskBody', () => {
  it('carries the chosen model', () => {
    expect(planTaskBody(3, 'x', 'claude-opus-5-5')).toMatchObject({ model: 'claude-opus-5-5' });
    expect(planTaskBody(3, 'x')).not.toHaveProperty('model');
  });

  it('starts the Task agent with the planner skill and a pull request', () => {
    expect(planTaskBody(3, '  Saved searches\nUsers keep their filters.  ')).toEqual({
      repoId: 3,
      title: 'Plan: Saved searches',
      body: 'Use the feature-planner skill to plan this with me, then leave the tickets for Workshop.\n\nSaved searches\nUsers keep their filters.',
      agent: 'task',
      browser: false,
      openPullRequest: true,
      skills: ['feature-planner'],
    });
  });
});

describe('planTitle', () => {
  it('skips leading blank lines and cuts a long first line', () => {
    expect(planTitle('\n\n  Short one\nmore')).toBe('Plan: Short one');
    const t = planTitle('x'.repeat(200));
    expect(t).toBe(`Plan: ${'x'.repeat(79)}…`);
  });
});
