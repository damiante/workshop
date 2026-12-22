import type { RepoAuthors, RepoView, PipelineShape, DesignAdversary, ReworkOn } from '../../server/src/api-types.ts';

export type RepoDraft = { selection: string; priority: string; image: string; mergeWithoutReview: boolean; raiseTickets: boolean; pushToDefault: boolean; reworkOn: ReworkOn; pipelineShape: PipelineShape; designAdversary: DesignAdversary; authors: RepoAuthors; selectedAuthors: string[] };

/** The fields of a repository's settings form that differ from what's saved, as a PUT body. */
export function repoChanges(repo: Pick<RepoView, 'selection' | 'priority' | 'image' | 'mergeWithoutReview' | 'raiseTickets' | 'pushToDefault' | 'reworkOn' | 'pipelineShape' | 'designAdversary' | 'authors' | 'selectedAuthors'>, draft: RepoDraft): Record<string, string | number | boolean | string[]> {
  const body: Record<string, string | number | boolean | string[]> = {};
  if (draft.selection !== repo.selection) body.selection = draft.selection;
  if (Number(draft.priority) !== repo.priority) body.priority = Number(draft.priority);
  if (draft.image.trim() !== (repo.image ?? '')) body.image = draft.image.trim();
  if (draft.mergeWithoutReview !== repo.mergeWithoutReview) body.mergeWithoutReview = draft.mergeWithoutReview;
  if (draft.raiseTickets !== repo.raiseTickets) body.raiseTickets = draft.raiseTickets;
  if (draft.pushToDefault !== repo.pushToDefault) body.pushToDefault = draft.pushToDefault;
  if (draft.reworkOn !== repo.reworkOn) body.reworkOn = draft.reworkOn;
  if (draft.pipelineShape !== repo.pipelineShape) body.pipelineShape = draft.pipelineShape;
  // Only Staged has a Design adversary, so the form hides the setting otherwise and an edit made before that isn't saved.
  if (draft.pipelineShape === 'staged' && draft.designAdversary !== repo.designAdversary) body.designAdversary = draft.designAdversary;
  if (draft.authors !== repo.authors) body.authors = draft.authors;
  if (draft.selectedAuthors.join(',') !== repo.selectedAuthors.join(',')) body.selectedAuthors = draft.selectedAuthors;
  return body;
}
