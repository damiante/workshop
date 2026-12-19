import crypto from 'node:crypto';
import type { AgentName, DesignAdversary, AgentSize, PipelineShape, Size, Stage, TicketStatePatch } from '../api-types.ts';
import type { LabelDef } from '../providers/types.ts';

export const SIZES: Size[] = ['xs', 's', 'm', 'l', 'xl'];
export const STAGES: Stage[] = ['design', 'design-review', 'implement', 'build', 'code-review', 'pr-review', 'merge', 'reclassify', 'reconcile'];

export const CAPABILITIES = ['browser'] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const label = {
  needs: (c: Capability) => `workshop/needs:${c}`,
  size: (size: Size) => `workshop/size:${size}`,
  stage: (stage: Stage) => `workshop/stage:${stage}`,
  needsInfo: 'workshop/needs-info',
  skip: 'workshop/skip',
  failed: 'workshop/failed',
  running: 'workshop/running',
  nominated: 'workshop/nominated',
  raised: 'workshop/raised',
  /** The ticket was broken into smaller tickets, which Workshop works on instead. */
  split: 'workshop/split',
  /** An agent ran out of turns or time on the whole ticket: the Classifier breaks it down next. */
  tooBig: 'workshop/too-big',
  /** You want the Design adversary to review this ticket's design. Workshop never adds or removes it. */
  adversary: 'workshop/adversary',
};

const STAGE_TEXT: Record<Stage, string> = {
  design: 'design next',
  'design-review': 'design review next',
  implement: 'implementation next',
  build: 'build next',
  'code-review': 'code review next',
  'pr-review': 'pull request waiting for your review',
  merge: 'approved, merge next',
  reclassify: 'changes requested, re-classify next',
  reconcile: 'pushed work conflicts, Merge agent next',
};

export const LABEL_DEFS: LabelDef[] = [
  ...SIZES.map((size) => ({ name: label.size(size), color: '8d7b68', description: `Workshop: size ${size.toUpperCase()}` })),
  ...STAGES.map((stage) => ({ name: label.stage(stage), color: '5c6b73', description: `Workshop: ${STAGE_TEXT[stage]}` })),
  { name: label.needs('browser'), color: '5c6b73', description: 'Workshop: Implementation gets a browser (Playwright) to test this' },
  { name: label.needsInfo, color: 'b38b42', description: 'Workshop: question for you. Reply, then remove this label' },
  { name: label.skip, color: '9e9e9e', description: 'Workshop: not suitable. Remove to classify again' },
  { name: label.failed, color: 'a0503f', description: 'Workshop: stopped. Remove to retry' },
  { name: label.running, color: '7f8c5c', description: 'Workshop: an agent is working on this' },
  { name: label.nominated, color: '7a6a53', description: 'Workshop: work on this ticket when its repository only takes nominated tickets' },
  { name: label.raised, color: '6b7a8f', description: 'Workshop: an agent opened this for something it noticed while working on another ticket' },
  { name: label.split, color: '9e9e9e', description: 'Workshop: broken into smaller tickets, worked on instead of this one' },
  { name: label.tooBig, color: 'b38b42', description: 'Workshop: too big to finish in one go. The Classifier breaks it down next' },
  { name: label.adversary, color: '5c6b73', description: 'Workshop: the Design adversary reviews the design (if the repository allows it)' },
];

export interface TicketState {
  size: Size | null;
  stage: Stage | null;
  needsInfo: boolean;
  skip: boolean;
  failed: boolean;
  needs: Capability[];
}

export function parseLabels(labels: string[]): TicketState {
  const size = SIZES.find((s) => labels.includes(label.size(s))) ?? null;
  const stage = STAGES.find((s) => labels.includes(label.stage(s))) ?? null;
  return {
    size,
    stage,
    needsInfo: labels.includes(label.needsInfo),
    skip: labels.includes(label.skip),
    failed: labels.includes(label.failed),
    needs: CAPABILITIES.filter((c) => labels.includes(label.needs(c))),
  };
}

export type Step = { kind: 'agent'; agent: AgentName; mode: 'normal' | 'delta' } | { kind: 'merge' };

/** The state machine: what Workshop does next for a ticket, or null while it waits on you (or is done). */
export function nextStep(state: TicketState, open: boolean): Step | null {
  if (!open || state.needsInfo || state.skip || state.failed) return null;
  switch (state.stage) {
    case null:
      return { kind: 'agent', agent: 'classifier', mode: 'normal' };
    case 'reclassify':
      return { kind: 'agent', agent: 'classifier', mode: 'delta' };
    case 'design':
    case 'design-review':
    case 'implement':
    case 'build':
    case 'code-review':
      return { kind: 'agent', agent: state.stage, mode: 'normal' };
    case 'reconcile':
      return { kind: 'agent', agent: 'merge', mode: 'normal' };
    case 'merge':
      return { kind: 'merge' };
    case 'pr-review':
      return null;
  }
}

const AGENT_TEXT: Record<AgentName, string> = {
  classifier: 'Classify',
  design: 'Design',
  'design-review': 'Design review',
  implement: 'Implement',
  build: 'Build',
  'code-review': 'Code review',
  merge: 'Resolve merge conflicts',
  task: 'Task',
};

/** The agents whose runs publish, and the stage each one works in. */
export const STAGE_OF_AGENT: Partial<Record<AgentName, Stage>> = { design: 'design', 'design-review': 'design-review', implement: 'implement', build: 'build', merge: 'merge' };

export function describeStep(step: Step | null, stage: Stage | null = null): string | null {
  if (!step) return null;
  if (step.kind === 'merge') return 'Merge';
  if (stage === 'reconcile') return 'Reconcile pushed work';
  return step.mode === 'delta' ? 'Re-classify requested changes' : AGENT_TEXT[step.agent];
}

/** XS/S skip design; M, L and XL get a design (the Design adversary's review depends on the repository's setting). The build shape goes straight to Build. */
export function stageAfterClassify(size: Size, shape: PipelineShape = 'staged'): 'implement' | 'design' | 'build' {
  if (shape === 'build') return 'build';
  return size === 'xs' || size === 's' ? 'implement' : 'design';
}

/**
 * Where a classified ticket goes when its repository's pipeline shape is no longer the one it was classified with,
 * or null to keep its own. Classification is the same for both shapes, so a ticket still waiting at its shape's first
 * stage takes the repository's current shape; one further along keeps its own. The caller also checks that no agent
 * has worked on it since the Classifier. A failed or skipped ticket stays as it is.
 */
export function shapeSwitchStage(state: TicketState, stored: PipelineShape, current: PipelineShape): Stage | null {
  if (!state.size || stored === current || state.failed || state.skip) return null;
  if (state.stage !== stageAfterClassify(state.size, stored)) return null;
  return stageAfterClassify(state.size, current);
}

/** M, L and XL get a design; the Design adversary reviews it per the repository's setting (undefined is large). */
export function stageAfterDesign(size: Size | null, labels: string[], setting: DesignAdversary = 'large'): 'implement' | 'design-review' {
  if (setting === 'off') return 'implement';
  if (labels.includes(label.adversary)) return 'design-review';
  return setting === 'large' && (size === 'l' || size === 'xl') ? 'design-review' : 'implement';
}

/** Label edits that move a ticket to `stage` (or clear the stage), leaving one stage label at most. */
export function moveTo(labels: string[], stage: Stage | null) {
  const target = stage ? label.stage(stage) : null;
  return {
    add: target && !labels.includes(target) ? [target] : [],
    remove: STAGES.map(label.stage).filter((name) => name !== target && labels.includes(name)),
  };
}

/** The edits that turn `from` into `to`. */
export function labelDiff(from: string[], to: string[]) {
  return { add: to.filter((name) => !from.includes(name)), remove: from.filter((name) => !to.includes(name)) };
}

/** The labels left after applying `edits`. */
export function applyEdits(labels: string[], edits: { add: string[]; remove: string[] }): string[] {
  return [...labels.filter((name) => !edits.remove.includes(name)), ...edits.add.filter((name) => !labels.includes(name))];
}

export function setSize(labels: string[], size: Size) {
  const target = label.size(size);
  return {
    add: labels.includes(target) ? [] : [target],
    remove: SIZES.map(label.size).filter((name) => name !== target && labels.includes(name)),
  };
}

/** Adds the label for each listed capability the ticket lacks. Never removes one: the owner may have added it by hand. */
export function addNeeds(labels: string[], needs: Capability[]) {
  return { add: needs.map(label.needs).filter((name) => !labels.includes(name)), remove: [] as string[] };
}

/**
 * The image for a run: a repository's own image always wins; Implementation and the Code reviewer on a
 * ticket that needs a browser get the browser image, and so do Design and Design adversary when the Classifier set `ui`,
 * and a task that asked for a browser (`ui` is the task's browser flag).
 */
export function imageFor(agent: AgentName, state: TicketState, images: { repo: string | null; base: string; browser: string }, ui = false): string {
  if (images.repo) return images.repo;
  return usesBrowser(agent, state, ui) ? images.browser : images.base;
}

const usesBrowser = (agent: AgentName, state: TicketState, ui: boolean) =>
  ((agent === 'implement' || agent === 'code-review') && state.needs.includes('browser')) || (agent === 'build' && (state.needs.includes('browser') || ui)) || ((agent === 'design' || agent === 'design-review' || agent === 'task') && ui);

/**
 * The container size for a run: the Classifier only reads, so it is small; an agent that drives a browser,
 * and Implementation and the Code reviewer on an XL ticket, are large; everything else is standard.
 */
export function agentSize(agent: AgentName, state: TicketState, ui = false): AgentSize {
  if (agent === 'classifier') return 'small';
  if (usesBrowser(agent, state, ui)) return 'large';
  if ((agent === 'implement' || agent === 'build' || agent === 'code-review') && state.size === 'xl') return 'large';
  return 'standard';
}

/** Where a repository keeps the build context for its own agent image, on its default branch. */
export const REPO_IMAGE_DIR = '.workshop';

/**
 * The local tag for a repository's image built on `baseId`. It changes whenever the folder's files or
 * the base image change, so either one triggers a rebuild.
 */
export function repoImageTag(repoId: number, files: Record<string, Buffer>, baseId: string): string {
  const hash = crypto.createHash('sha256').update(baseId);
  for (const name of Object.keys(files).sort()) hash.update(`\0${name}\0`).update(files[name]);
  return `workshop-repo-${repoId}:${hash.digest('hex').slice(0, 16)}`;
}

/** Label edits that apply `patch`, keeping one stage and one size label at most. Fields left out stay as they are. */
export function stateEdits(labels: string[], patch: TicketStatePatch): { add: string[]; remove: string[] } {
  const add: string[] = [];
  const remove: string[] = [];
  if ('stage' in patch) {
    const m = moveTo(labels, patch.stage ?? null);
    add.push(...m.add);
    remove.push(...m.remove);
  }
  if ('size' in patch) {
    if (patch.size) {
      const m = setSize(labels, patch.size);
      add.push(...m.add);
      remove.push(...m.remove);
    } else {
      remove.push(...SIZES.map(label.size).filter((name) => labels.includes(name)));
    }
  }
  for (const [key, name] of [['needsInfo', label.needsInfo], ['skip', label.skip], ['failed', label.failed]] as const) {
    if (!(key in patch)) continue;
    if (patch[key]) {
      if (!labels.includes(name)) add.push(name);
    } else if (labels.includes(name)) remove.push(name);
  }
  return { add, remove };
}

export function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '') || 'ticket';
}

export const branchFor = (number: number, title: string) => `workshop/${number}-${slugify(title)}`;
export const designDocFor = (number: number, title: string) => `docs/workshop/${number}-${slugify(title)}.md`;
