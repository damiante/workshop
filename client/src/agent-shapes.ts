import type { AgentClassView, AgentName, AgentProfile, PipelineShape, RepoView } from '../../server/src/api-types.ts';

/** The Agents page's tabs: one per pipeline shape, and one for the Task agent, which no pipeline runs. */
export type AgentTab = PipelineShape | 'tasks';
export const AGENT_TABS: AgentTab[] = ['staged', 'build', 'tasks'];

/** When a pipeline runs each agent. */
export const RUNS_WHEN: Record<AgentName, string> = {
  classifier: 'Every new ticket',
  design: 'M, L and XL tickets',
  'design-review': 'L and XL tickets, only labelled ones, or never, as set for each repository',
  implement: 'Every ticket',
  build: 'Every ticket',
  'code-review': 'Every ticket, before its pull request opens',
  merge: "Only when there's a conflict",
  task: 'When you start it on a task',
};

/** The tab in the URL, or the shape every repository that's on uses, or Staged when they differ. */
export function tabFor(param: string | null, repos: Pick<RepoView, 'enabled' | 'pipelineShape'>[]): AgentTab {
  if (AGENT_TABS.includes(param as AgentTab)) return param as AgentTab;
  const on = repos.filter((r) => r.enabled);
  return on.length > 0 && on.every((r) => r.pipelineShape === 'build') ? 'build' : 'staged';
}

export const inTab = (agent: Pick<AgentClassView, 'shapes'>, tab: AgentTab) => (tab === 'tasks' ? agent.shapes.length === 0 : agent.shapes.includes(tab));

/** The description and instructions a tab shows for an agent: its build ones only on Build, and only if it has a separate set. */
export const profileFor = (agent: AgentClassView, tab: AgentTab): AgentProfile => (tab === 'build' && agent.build) || agent;

export type AgentDraft = Pick<AgentClassView, 'model' | 'effort' | 'billing' | 'maxTurns' | 'timeoutMin' | 'prompt'> & { buildPrompt: string | null };

/** The draft field holding the instructions a tab shows. */
export const promptField = (agent: Pick<AgentClassView, 'build'>, tab: AgentTab): 'prompt' | 'buildPrompt' => (tab === 'build' && agent.build ? 'buildPrompt' : 'prompt');

export const draftOf = ({ model, effort, billing, maxTurns, timeoutMin, prompt, build }: AgentClassView): AgentDraft => ({ model, effort, billing, maxTurns, timeoutMin, prompt, buildPrompt: build?.prompt ?? null });

/** Takes on what changed on the server and keeps the fields edited here, so saving one tab or agent doesn't undo edits elsewhere. */
export function mergeDraft(draft: AgentDraft, before: AgentClassView, after: AgentClassView): AgentDraft {
  const old = draftOf(before);
  const edited = Object.entries(draft).filter(([k, v]) => v !== old[k as keyof AgentDraft]);
  return { ...draftOf(after), ...Object.fromEntries(edited) };
}
