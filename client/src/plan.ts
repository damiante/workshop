export const PLANNER_SKILL = 'feature-planner';

/** The task title for a plan: "Plan: " and the description's first line, at most 80 characters. */
export function planTitle(description: string): string {
  const first = description.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const line = first.length > 80 ? `${first.slice(0, 79).trimEnd()}…` : first;
  return `Plan: ${line}`;
}

/** The POST /api/tasks body Plan a feature sends: the Task agent with the planner skill and a pull request. */
export function planTaskBody(repoId: number, description: string, model?: string) {
  return {
    repoId,
    title: planTitle(description),
    body: `Use the ${PLANNER_SKILL} skill to plan this with me, then leave the tickets for Workshop.\n\n${description.trim()}`,
    agent: 'task' as const,
    browser: false,
    openPullRequest: true,
    skills: [PLANNER_SKILL],
    ...(model ? { model } : {}),
  };
}
