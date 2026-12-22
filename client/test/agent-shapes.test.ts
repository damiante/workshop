import { describe, expect, it } from 'vitest';
import type { AgentClassView, AgentProfile } from '../../server/src/api-types.ts';
import { draftOf, inTab, mergeDraft, profileFor, promptField, tabFor } from '../src/agent-shapes.ts';

const profile = (prompt: string): AgentProfile => ({ description: prompt, prompt, defaultPrompt: 'Default.', customised: true, defaultBefore: null, defaultUnknown: false });
const classifier: AgentClassView = {
  ...profile('Staged.'),
  name: 'classifier',
  label: 'Classifier',
  shapes: ['staged', 'build'],
  build: profile('Build.'),
  model: 'claude-haiku-5-5',
  effort: null,
  billing: 'subscription',
  protocol: '',
  maxTurns: 40,
  timeoutMin: 20,
  reviewedModel: null,
  reviewedClaudeCode: null,
  claudeCode: null,
  drift: [],
};
const build: AgentClassView = { ...classifier, ...profile('Only.'), name: 'build', label: 'Build', shapes: ['build'], build: null };
const task: AgentClassView = { ...build, name: 'task', label: 'Task', shapes: [] };

describe('the Agents page tabs', () => {
  it("opens on the tab in the URL, else the shape every repository that's on uses", () => {
    const on = (pipelineShape: 'staged' | 'build', enabled = true) => ({ pipelineShape, enabled });
    expect(tabFor('tasks', [on('build')])).toBe('tasks');
    expect(tabFor(null, [on('build'), on('build')])).toBe('build');
    expect(tabFor(null, [on('build'), on('staged', false)])).toBe('build');
    expect(tabFor(null, [on('build'), on('staged')])).toBe('staged');
    expect(tabFor('nonsense', [])).toBe('staged');
  });

  it('puts each agent on the tabs of the shapes that run it, and Task on its own', () => {
    const tabs = (a: AgentClassView) => (['staged', 'build', 'tasks'] as const).filter((t) => inTab(a, t));
    expect(tabs(classifier)).toEqual(['staged', 'build']);
    expect(tabs(build)).toEqual(['build']);
    expect(tabs(task)).toEqual(['tasks']);
  });

  it('shows the build instructions only for an agent that has separate ones', () => {
    expect(profileFor(classifier, 'staged').prompt).toBe('Staged.');
    expect(profileFor(classifier, 'build').prompt).toBe('Build.');
    expect(profileFor(build, 'build').prompt).toBe('Only.');
    expect(promptField(classifier, 'build')).toBe('buildPrompt');
    expect(promptField(build, 'build')).toBe('prompt');
  });

  it('keeps unsaved edits when a save elsewhere refreshes the agent', () => {
    const draft = { ...draftOf(classifier), buildPrompt: 'Editing.', maxTurns: 50 };
    const after = { ...classifier, prompt: 'Staged, saved.', maxTurns: 50, model: 'claude-opus-5-5' };
    expect(mergeDraft(draft, classifier, after)).toEqual({ ...draftOf(after), buildPrompt: 'Editing.' });
    expect(mergeDraft(draftOf(classifier), classifier, after)).toEqual(draftOf(after));
  });
});
