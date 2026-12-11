import { useState } from 'react';
import type { BatchTicket, BatchTicketLoad, RunView } from '../../../server/src/api-types.ts';
import { api } from '../api.ts';
import { batchShape, batchView, loadMinutes, loadProgress, loadTime } from '../batch.ts';
import { clock } from '../format.ts';
import { Markdown } from './Markdown.tsx';
import { ErrorNote, Progress } from './ui.tsx';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const errorText = { color: 'var(--error-text)', overflowWrap: 'anywhere' } as const;

function stage(l: BatchTicketLoad | undefined, t: BatchTicket) {
  if (!l?.number) return null;
  if (l.released) return 'Released';
  return t.deps.every((d) => l.linked?.includes(d)) ? 'Linked' : 'Created';
}

export function TicketBatch({ taskId, run, pullRequestUrl }: { taskId: number | string; run: RunView; pullRequestUrl?: string | null }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const b = run.batch;
  if (!b) return null;
  const view = batchView(b);
  const n = b.tickets.length;
  const { waves, writes } = batchShape(b.tickets);
  const p = loadProgress(b);
  const start = () => {
    setBusy(true);
    setProblem(null);
    api(`/tasks/${taskId}/runs/${run.id}/tickets`, { body: {} })
      .catch((e: Error) => setProblem(e.message))
      .finally(() => setBusy(false));
  };
  const bars = (
    <div className="stack" style={{ gap: 4 }}>
      <Progress label="Created" value={p.created} max={p.total} text={`${p.created} of ${p.total}`} over={false} />
      <Progress label="Linked" value={p.linked} max={p.total} text={`${p.linked} of ${p.total}`} over={false} />
      <Progress label="Released" value={p.released} max={p.total} text={`${p.released} of ${p.total}`} over={false} />
    </div>
  );
  const links = b.tickets.flatMap((t) => {
    const l = b.load[t.id];
    return l?.number ? [{ id: t.id, number: l.number, url: l.url }] : [];
  });
  return (
    <div className="stack" style={{ gap: 6 }}>
      <strong>Tickets</strong>
      <span className="small muted">
        {view === 'invalid' ? `${plural(n, 'ticket')} proposed.` : `${plural(n, 'ticket')} in ${plural(waves, 'wave')}, about ${plural(writes, 'GitHub request')}.`}
      </span>
      {view === 'invalid' && (
        <>
          <span>Workshop can't create these tickets:</span>
          <ul style={{ margin: 0, ...errorText }}>
            {b.errors.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
          <span className="small muted">Ask the agent to fix them: reply below or start another agent.</span>
        </>
      )}
      {pullRequestUrl && (view === 'ready' || view === 'failed') && (
        <span className="small">
          This task has a{' '}
          <a href={pullRequestUrl} target="_blank" rel="noreferrer">
            pull request
          </a>
          . If it isn't merged yet, merge it first: the tickets may point at files it adds, such as the plan.
        </span>
      )}
      {view === 'ready' && (
        <div className="row">
          <button className="primary" disabled={busy} onClick={start}>
            {busy ? 'Creating…' : `Create ${plural(n, 'ticket')}`}
          </button>
          <span className="small muted">Workshop creates them on GitHub least dependent first. {loadTime(loadMinutes(writes))}.</span>
        </div>
      )}
      {(view === 'loading' || view === 'failed') && bars}
      {view === 'loading' && b.waitingUntil && <span className="small muted">Waiting for GitHub's limits until {clock(b.waitingUntil)}.</span>}
      {view === 'failed' && (
        <>
          {b.error && <span style={errorText}>{b.error}</span>}
          <div className="row">
            <button className="primary" disabled={busy} onClick={start}>
              {busy ? 'Creating…' : 'Carry on creating'}
            </button>
            <span className="small muted">Workshop picks up where it stopped and doesn't open duplicates.</span>
          </div>
        </>
      )}
      {view === 'loaded' && (
        <div className="row small">
          <span>Created on GitHub:</span>
          {links.map((l) => (
            <a key={l.id} href={l.url} target="_blank" rel="noreferrer">
              #{l.number}
            </a>
          ))}
        </div>
      )}
      <ErrorNote error={problem} />
      <ol className="batch-tickets">
        {b.tickets.map((t) => {
          const l = b.load[t.id];
          const word = view === 'loading' ? stage(l, t) : null;
          return (
            <li key={t.id}>
              <div className="spread">
                <span>
                  <span className="mono muted small">{t.id}</span> {t.title}
                </span>
                <span className="small muted">
                  {word && `${word} `}
                  {l?.number ? (
                    <a href={l.url} target="_blank" rel="noreferrer">
                      #{l.number}
                    </a>
                  ) : view === 'loading' || view === 'failed' ? (
                    'Not created yet'
                  ) : null}
                </span>
              </div>
              {t.deps.length > 0 && <div className="small muted">Waits for {t.deps.join(', ')}</div>}
              {t.labels && t.labels.length > 0 && <div className="small muted">Labels: {t.labels.join(', ')}</div>}
              <details>
                <summary>Description</summary>
                <div className="batch-body">
                  <Markdown text={t.body} />
                </div>
              </details>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
