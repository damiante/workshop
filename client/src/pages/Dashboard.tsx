import { useState } from 'react';
import { Link } from 'react-router';
import type { ConnectionView, Overview, RepoView, RunView, Settings, TaskSummary, TicketView } from '../../../server/src/api-types.ts';
import { api, useApi, useNow } from '../api.ts';
import { SyncButton } from '../components/SyncButton.tsx';
import { ErrorNote, Panel, Status } from '../components/ui.tsx';
import { AGENT_LABEL, clock, duration, runStatus, runSubject, runTitle, taskNeeds } from '../format.ts';

function RunLine({ run, now }: { run: RunView; now: number }) {
  const status = runStatus(run);
  const subject = runSubject(run);
  return (
    <div className="stack" style={{ gap: 4 }}>
      <div className="spread">
        <span>
          <Link to={`/runs/${run.id}`}>{AGENT_LABEL[run.agent]}</Link> on <Link to={subject.to}>{run.task ? `Task ${run.task.id}` : subject.text}</Link>
        </span>
        <Status tone={status.tone}>{status.label}</Status>
      </div>
      <span>{runTitle(run)}</span>
      {run.doing && <span className="small">{run.doing}</span>}
      {run.activity && <span className="mono muted">{run.activity}</span>}
      <div className="row small muted">
        <span>{run.model}</span>
        <span>on {run.environment ?? 'a removed host'}</span>
        <span>for {duration(run.startedAt, now)}</span>
        {run.status === 'paused' && run.pauseReason === 'threshold' && <span>resumes when usage is under your limit{run.resetsAt ? `, by ${clock(run.resetsAt)}` : ''}</span>}
        {run.status === 'paused' && run.pauseReason === 'throttle' && <span>resumes when older agents finish{run.resetsAt ? `, or after ${clock(run.resetsAt)}` : ''}</span>}
        {run.status === 'paused' && (run.pauseReason ?? 'limit') === 'limit' && run.resetsAt && <span>resumes after {clock(run.resetsAt)}</span>}
        {run.status === 'paused' && run.pauseReason === 'manual' && <span>waits for you to resume it</span>}
        {run.status === 'paused' && run.pauseReason === 'connection' && <span>moving to another Claude subscription</span>}
        {run.pauseRequested && <span>pauses after the current step</span>}
        {run.publishRetryAt && <span>publishes again after {clock(run.publishRetryAt)}</span>}
      </div>
    </div>
  );
}

function NeedsYou({ ticket, dismissed }: { ticket: TicketView; dismissed?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, href] =
    ticket.attention === 'question'
      ? ['Answer the question on the ticket, then remove the workshop/needs-info label', ticket.url]
      : ticket.attention === 'failed'
        ? ['Stopped after failures. Read the comment, then remove workshop/failed to retry', ticket.url]
        : ['Review the pull request', ticket.prUrl ?? ticket.url];
  const toggle = () => {
    setBusy(true);
    setError(null);
    api(`/tickets/${ticket.id}/dismissed`, { method: 'PUT', body: { dismissed: !dismissed } })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const name = `${ticket.repo}#${ticket.number}`;
  return (
    <div className="stack" style={{ gap: 4 }}>
      <div className="spread">
        <a href={ticket.url} target="_blank" rel="noreferrer">
          {name}
        </a>
        <span className="row">
          <Status tone={ticket.attention === 'failed' ? 'error' : 'attention'}>
            {ticket.attention === 'failed' ? 'Stopped' : ticket.attention === 'question' ? 'Question' : 'Review'}
          </Status>
          <button
            className="link small"
            disabled={busy}
            onClick={toggle}
            aria-label={`${dismissed ? 'Bring back' : 'Dismiss'} ${name}`}
            title={dismissed ? undefined : 'Hide this until the ticket needs you for something new'}
          >
            {dismissed ? 'Bring back' : 'Dismiss'}
          </button>
        </span>
      </div>
      <Link to={`/tickets/${ticket.id}`}>{ticket.title}</Link>
      <a className="small" href={href} target="_blank" rel="noreferrer">
        {text}
      </a>
      {error && <span className="small error-text">{error}</span>}
    </div>
  );
}

function NeedsYouTask({ task }: { task: TaskSummary }) {
  const needs = taskNeeds(task);
  const to = `/tasks/${task.id}`;
  return (
    <div className="stack" style={{ gap: 4 }}>
      <div className="spread">
        <span>
          <Link to={to}>Task {task.id}</Link> in {task.repo}
        </span>
        <Status tone={needs.tone}>{needs.label}</Status>
      </div>
      <span>{task.title}</span>
      <Link className="small" to={to}>
        {needs.text}
      </Link>
    </div>
  );
}

function setupSteps(connections: ConnectionView[], repos: RepoView[], settings: Settings | undefined, overview: Overview) {
  const has = (kind: ConnectionView['kind']) => connections.some((c) => c.kind === kind);
  const steps: { text: string; to: string }[] = [];
  if (!has('vcs')) steps.push({ text: 'Connect GitHub', to: '/connections' });
  if (!has('environment')) steps.push({ text: 'Add an agent host (a machine with Docker)', to: '/connections' });
  if (!has('model')) steps.push({ text: 'Add Claude', to: '/connections' });
  if (has('vcs') && !repos.some((r) => r.enabled)) steps.push({ text: 'Choose the repositories Workshop works on', to: '/connections' });
  if (settings && !settings.authors.length) steps.push({ text: 'Add your GitHub username to ticket authors', to: '/settings' });
  if (!steps.length && overview.mode === 'paused') steps.push({ text: 'Workshop is paused. Switch it to Always on in the top bar when you’re ready.', to: '/settings' });
  return steps;
}

export function Dashboard() {
  const { data, error } = useApi<Overview>('/overview', ['runs', 'activity', 'tickets', 'tasks', 'alerts', 'connections', 'settings', 'allowance', 'agents', 'repos']);
  const { data: connections } = useApi<ConnectionView[]>('/connections', ['connections']);
  const { data: repos } = useApi<RepoView[]>('/repos', ['repos']);
  const { data: settings } = useApi<Settings>('/settings', ['settings']);
  const now = useNow();
  const [showDismissed, setShowDismissed] = useState(false);
  if (!data) return <ErrorNote error={error} />;

  const steps = setupSteps(connections ?? [], repos ?? [], settings, data);
  const waitingReason = data.queuedRuns[0]?.queueReason ?? data.queue.find((q) => q.blockedBy)?.blockedBy;
  return (
    <div className="stack">
      <div className="spread">
        <h1>Dashboard</h1>
        <SyncButton action="/refresh" label="Refresh" title="Sync tickets, check Claude usage and start or resume what's ready, without waiting for the next check" />
      </div>
      {steps.length > 0 && (
        <Panel title="Finish setting up">
          <ul className="list">
            {steps.map((s) => (
              <li key={s.text}>
                <Link to={s.to}>{s.text}</Link>
              </li>
            ))}
          </ul>
        </Panel>
      )}
      <div className="grid-2">
        <Panel title="Running">
          {data.running.length ? (
            <ul className="list">
              {data.running.map((r) => (
                <li key={r.id}>
                  <RunLine run={r} now={now} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="empty">{waitingReason ? `Nothing running. Next up is waiting: ${waitingReason}.` : 'Nothing running, and nothing waiting.'}</p>
          )}
        </Panel>
        <Panel title="Needs you">
          {data.needsYou.length || data.needsYouTasks.length ? (
            <ul className="list">
              {data.needsYouTasks.map((t) => (
                <li key={`task-${t.id}`}>
                  <NeedsYouTask task={t} />
                </li>
              ))}
              {data.needsYou.map((t) => (
                <li key={t.id}>
                  <NeedsYou ticket={t} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="empty">Nothing is waiting on you.</p>
          )}
          {data.dismissed.length > 0 && (
            <>
              <button className="link small" style={{ padding: '8px 16px' }} onClick={() => setShowDismissed(!showDismissed)}>
                {showDismissed ? 'Hide dismissed' : `Show ${data.dismissed.length} dismissed`}
              </button>
              {showDismissed && (
                <ul className="list">
                  {data.dismissed.map((t) => (
                    <li key={t.id}>
                      <NeedsYou ticket={t} dismissed />
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </Panel>
        <Panel title="Up next" action={<Link to="/tickets">All tickets</Link>}>
          {data.queue.length || data.queuedRuns.length ? (
            <>
              <ul className="list">
                {data.queuedRuns.map((r) => (
                  <li key={r.id} className="stack" style={{ gap: 4 }}>
                    <div className="spread">
                      <span>
                        <Link to={`/runs/${r.id}`}>
                          {AGENT_LABEL[r.agent]} on Task {r.task?.id}
                        </Link>
                        : {r.task?.title}
                      </span>
                      <span className="tag">Task</span>
                    </div>
                    {r.queueReason && <span className="small muted">Waiting: {r.queueReason}</span>}
                  </li>
                ))}
                {data.queue.map((q) => (
                  <li key={q.ticketId} className="stack" style={{ gap: 4 }}>
                    <div className="spread">
                      <span>
                        <Link to={`/tickets/${q.ticketId}`}>{q.ticket}</Link>: {q.title}
                      </span>
                      <span className="tag">{q.next}</span>
                    </div>
      {data.publishWaiting.length > 0 && (
        <Panel title="Waiting to publish">
          <p className="small muted">These agents have finished and their work is saved. Workshop publishes it to GitHub when GitHub answers again; they don't use an agent slot.</p>
          <ul className="list">
            {data.publishWaiting.map((r) => (
              <li key={r.id}>
                <RunLine run={r} now={now} />
              </li>
            ))}
          </ul>
        </Panel>
      )}
                    {q.push && <span className="small muted">Pushed by you</span>}
                    {q.prioritised && !q.push && <span className="small muted">Prioritised by you</span>}
                    {!q.push && !q.prioritised && q.prioritisedFor.length > 0 && <span className="small muted">Prioritised for {q.prioritisedFor.join(', ')}</span>}
                    {q.after.length > 0 && <span className="small muted">After {q.after.join(', ')} (higher priority)</span>}
                    {q.unblocks > 0 && <span className="small muted">Unblocks {q.unblocks} open {q.unblocks === 1 ? 'ticket' : 'tickets'}</span>}
                    {q.bypassLimits && <span className="small muted">Ignores your usage limits</span>}
                    {q.blockedBy && <span className="small muted">Waiting: {q.blockedBy}</span>}
                  </li>
                ))}
              </ul>
              {data.queueTotal > data.queue.length && (
                <div className="small muted stack" style={{ padding: '8px 16px', gap: 2 }}>
                  <span>And {data.queueTotal - data.queue.length} more in the queue. All {data.queueTotal}:</span>
                  {data.queueWaiting.map((w) => (
                    <span key={w.reason ?? ''}>
                      {w.count} {w.reason === null ? 'ready to start' : `waiting: ${w.reason}`}
                    </span>
                  ))}
                </div>
              )}
            </>
          ) : (
            <p className="empty">No tickets are ready for an agent.</p>
          )}
        </Panel>
        <Panel title="Agent hosts" action={<Link to="/connections">Manage</Link>}>
          {data.hosts.length ? (
            <ul className="list">
              {data.hosts.map((h) => (
                <li key={h.id} className="stack" style={{ gap: 4 }}>
                  <div className="spread">
                    <span>{h.name}</span>
                    <Status tone={h.status === 'ok' ? 'ok' : h.status === 'error' ? 'error' : 'idle'}>
                      {h.status === 'ok' ? `${h.busy} of ${h.slots} in use` : h.status === 'error' ? 'Unreachable' : 'Not checked yet'}
                    </Status>
                  </div>
                  {h.status === 'ok' && h.pools && <span className="small muted">{h.pools.map((p) => `${p.busy} of ${p.slots} ${p.size}${p.borrowed ? ` (${p.borrowed} by smaller agents)` : ''}`).join(', ')}</span>}
                  {!h.available && <span className="small muted">Switched off for new agents</span>}
                  {h.specs && <span className="small muted">{h.specs}</span>}
                  {data.running
                    .filter((r) => r.environmentId === h.id && r.status !== 'paused')
                    .map((r) => (
                      <Link key={r.id} className="small" to={`/runs/${r.id}`}>
                        {AGENT_LABEL[r.agent]}: {r.task ? `Task ${r.task.id}` : r.ticket}
                      </Link>
                    ))}
                </li>
              ))}
            </ul>
          ) : (
            <p className="empty">
              No agent hosts yet. <Link to="/connections">Add one</Link>.
            </p>
          )}
        </Panel>
      </div>
      {data.alerts.length > 0 && (
        <Panel title="Alerts" action={<Link to="/alerts">All alerts</Link>}>
          <ul className="list">
            {data.alerts.slice(0, 5).map((a) => (
              <li key={a.id} className="spread">
                <Status tone={a.level === 'error' ? 'error' : a.level === 'warning' ? 'attention' : 'idle'}>{a.message}</Status>
                <span className="small muted">
                  {a.runId && <Link to={`/runs/${a.runId}`}>View run</Link>} {clock(a.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}
