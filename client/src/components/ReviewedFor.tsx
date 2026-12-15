import type { AgentClassView } from '../../../server/src/api-types.ts';

/** Shows what an agent's instructions and limits were last reviewed for, and flags a model or Claude Code change since. */
export function ReviewedFor({ agent, onReview }: { agent: AgentClassView; onReview: () => void }) {
  if (agent.reviewedModel === null && agent.reviewedClaudeCode === null) {
    return <span className="help">Workshop records the model and Claude Code version these settings were tuned for at this agent's next run.</span>;
  }
  const version = (v: string | null) => (v === null ? 'an unknown version' : v);
  if (agent.drift.length > 0) {
    return (
      <div className="notice row">
        <span className="small">
          This agent now runs {agent.model ?? 'its default model'} with Claude Code {version(agent.claudeCode)}, but its instructions and limits were last reviewed for {agent.reviewedModel ?? 'an unknown model'} with Claude Code{' '}
          {version(agent.reviewedClaudeCode)}. Check them, then mark them as reviewed.
        </span>
        <button type="button" className="link small" onClick={onReview}>
          Mark as reviewed
        </button>
      </div>
    );
  }
  return (
    <span className="small muted">
      Reviewed for {agent.reviewedModel ?? 'an unknown model'} with Claude Code {version(agent.reviewedClaudeCode)}.
    </span>
  );
}
