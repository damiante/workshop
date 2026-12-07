import { useState } from 'react';
import type { OutsidePullView, RepoView } from '../../../server/src/api-types.ts';
import { api, useApi } from '../api.ts';
import { ErrorNote, Modal } from './ui.tsx';

/** Withdraws an approval made in Workshop, so Workshop stops following the pull request. */
export function StopMerging({ repoId, number }: { repoId: number; number: number }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stop = () => {
    setBusy(true);
    setError(null);
    api(`/repos/${repoId}/pull-requests/${number}/unapprove`, { method: 'POST' })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  };
  return (
    <>
      <button onClick={stop} disabled={busy}>
        Stop merging
      </button>
      <ErrorNote error={error} />
    </>
  );
}

function Approve({ repo, pull, onClose }: { repo: RepoView; pull: OutsidePullView; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const approve = () => {
    setBusy(true);
    setError(null);
    api(`/repos/${repo.id}/pull-requests/${pull.number}/approve`, { method: 'POST', body: { sha: pull.headSha } })
      .then(onClose)
      .catch((e: Error) => {
        setError(e.message);
        setBusy(false);
      });
  };
  return (
    <Modal title={`Merge pull request #${pull.number}`} onClose={onClose}>
      <div className="stack">
        <p>
          Workshop merges commit <code>{pull.headSha.slice(0, 7)}</code> as it is now: through GitHub when it can, or with the Merge agent when it conflicts. If anyone pushes
          again, it waits for you to approve the new commits.
        </p>
        {pull.headRepo && (
          <p className="small">
            Resolving conflicts may push {pull.author}'s code to a branch in this repository, where workflows run with the repository's secrets.
          </p>
        )}
        <ErrorNote error={error} />
        <div className="row">
          <button className="primary" onClick={approve} disabled={busy}>
            {busy ? 'Approving…' : 'Merge this pull request'}
          </button>
          <button onClick={onClose}>Cancel</button>
        </div>
      </div>
    </Modal>
  );
}

function PullRow({ repo, pull }: { repo: RepoView; pull: OutsidePullView }) {
  const [asking, setAsking] = useState(false);
  return (
    <li className="spread">
      <div className="stack">
        <span>
          <a href={pull.url} target="_blank" rel="noreferrer">
            #{pull.number} {pull.title}
          </a>
          {pull.draft && (
            <>
              {' '}
              <span className="tag">Draft</span>
            </>
          )}
        </span>
        <span className="small muted">
          by {pull.author} · {pull.headRepo ? `from ${pull.headRepo}` : `from branch ${pull.headRef}`} · <code>{pull.headSha.slice(0, 7)}</code>
        </span>
      </div>
      {pull.approvedInWorkshop === null ? (
        <button onClick={() => setAsking(true)} disabled={pull.draft} title={pull.draft ? 'Drafts can be approved once they are ready for review.' : undefined}>
          Merge this pull request
        </button>
      ) : pull.approvedInWorkshop ? (
        <span className="row small">
          <span className="muted">Approved in Workshop</span>
          <StopMerging repoId={repo.id} number={pull.number} />
        </span>
      ) : (
        <span className="small muted">Approved on GitHub by {pull.approvedBy}</span>
      )}
      {asking && <Approve repo={repo} pull={pull} onClose={() => setAsking(false)} />}
    </li>
  );
}

function RepoPulls({ repo }: { repo: RepoView }) {
  const { data, error } = useApi<OutsidePullView[]>(`/repos/${repo.id}/pull-requests`, ['tickets']);
  return (
    <section className="stack">
      <h3>{repo.fullName}</h3>
      <ErrorNote error={error} />
      {data && !data.length && <p className="small muted">No open pull requests from other people.</p>}
      {data && data.length > 0 && (
        <ul className="list">
          {data.map((p) => (
            <PullRow key={p.number} repo={repo} pull={p} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** Open pull requests from other people, per repository, with the button that approves one. Read from GitHub only while the panel is open. */
export function OutsidePulls({ repo }: { repo: string }) {
  const [open, setOpen] = useState(false);
  const { data } = useApi<RepoView[]>('/repos', ['repos']);
  const repos = (data ?? []).filter((r) => r.enabled && (!repo || r.fullName === repo));
  return (
    <details className="panel" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="panel-head">Pull requests from other people</summary>
      {open && (
        <div className="panel-body stack">
          {!repos.length && <p className="small muted">No enabled repositories.</p>}
          {repos.map((r) => (
            <RepoPulls key={r.id} repo={r} />
          ))}
        </div>
      )}
    </details>
  );
}
