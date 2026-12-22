import { describe, expect, it } from 'vitest';
import { repoChanges } from '../src/repo-settings.ts';

const repo = { selection: 'nominated' as const, priority: 0, image: null, mergeWithoutReview: false, raiseTickets: false, pushToDefault: false, reworkOn: 'severe' as const, pipelineShape: 'staged' as const, designAdversary: 'large' as const, authors: 'yours' as const, selectedAuthors: [] as string[] };
const draft = { selection: 'nominated', priority: '0', image: '', mergeWithoutReview: false, raiseTickets: false, pushToDefault: false, reworkOn: 'severe' as const, pipelineShape: 'staged' as const, designAdversary: 'large' as const, authors: 'yours' as const, selectedAuthors: [] as string[] };

describe('repoChanges', () => {
  it('is empty when nothing differs from what is saved', () => {
    expect(repoChanges(repo, draft)).toEqual({});
    expect(repoChanges({ ...repo, image: 'a:1' }, { ...draft, image: ' a:1 ' })).toEqual({});
    expect(repoChanges({ ...repo, mergeWithoutReview: true }, { ...draft, mergeWithoutReview: true })).toEqual({});
  });

  it('sends only the fields that changed', () => {
    expect(repoChanges(repo, { ...draft, selection: 'all', priority: '3' })).toEqual({ selection: 'all', priority: 3 });
    expect(repoChanges({ ...repo, image: 'a:1' }, draft)).toEqual({ image: '' });
    expect(repoChanges(repo, { ...draft, mergeWithoutReview: true })).toEqual({ mergeWithoutReview: true });
    expect(repoChanges(repo, { ...draft, raiseTickets: true })).toEqual({ raiseTickets: true });
    expect(repoChanges(repo, { ...draft, pushToDefault: true })).toEqual({ pushToDefault: true });
    expect(repoChanges({ ...repo, mergeWithoutReview: true }, draft)).toEqual({ mergeWithoutReview: false });
    expect(repoChanges(repo, { ...draft, reworkOn: 'moderate' })).toEqual({ reworkOn: 'moderate' });
    expect(repoChanges({ ...repo, reworkOn: 'minor' }, { ...draft, reworkOn: 'minor' })).toEqual({});
  });

  it('sends the pipeline shape only when it changed', () => {
    expect(repoChanges(repo, { ...draft, pipelineShape: 'build' })).toEqual({ pipelineShape: 'build' });
    expect(repoChanges({ ...repo, pipelineShape: 'build' }, { ...draft, pipelineShape: 'build' })).toEqual({});
  });

  it('sends the design adversary setting only when it changed', () => {
    expect(repoChanges(repo, { ...draft, designAdversary: 'off' })).toEqual({ designAdversary: 'off' });
    expect(repoChanges({ ...repo, designAdversary: 'label' }, { ...draft, designAdversary: 'label' })).toEqual({});
  });

  it("doesn't send a design adversary edit the build shape hides (#254)", () => {
    expect(repoChanges(repo, { ...draft, pipelineShape: 'build', designAdversary: 'off' })).toEqual({ pipelineShape: 'build' });
    expect(repoChanges({ ...repo, pipelineShape: 'build' }, { ...draft, designAdversary: 'off' })).toEqual({ pipelineShape: 'staged', designAdversary: 'off' });
  });

  it('sends whose tickets only when it changed', () => {
    expect(repoChanges(repo, { ...draft, authors: 'any' })).toEqual({ authors: 'any' });
    expect(repoChanges(repo, { ...draft, authors: 'selected', selectedAuthors: ['a', 'b'] })).toEqual({ authors: 'selected', selectedAuthors: ['a', 'b'] });
    expect(repoChanges({ ...repo, selectedAuthors: ['a'] }, { ...draft, selectedAuthors: ['a'] })).toEqual({});
  });
});
