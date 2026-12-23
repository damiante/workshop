import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { DAYS, ZONES, draftOf, scheduleBody, scheduleSummary, type ScheduleDraft } from '../host-schedule.ts';
import type { AllowanceView, ApiCapView, ConnectionKind, ConnectionView, FieldDef, HostView, Installation, Limits, ProviderInfo, RepoAuthors, RepoView, PipelineShape, DesignAdversary, ReworkOn, TestResult, Usage } from '../../../server/src/api-types.ts';
import { api, useApi } from '../api.ts';
import { ErrorNote, Modal, Panel, startLimitReason, Status } from '../components/ui.tsx';
import { money } from '../format.ts';
import { repoChanges, type RepoDraft } from '../repo-settings.ts';

const SECTIONS: { kind: ConnectionKind; title: string; blurb: string }[] = [
  { kind: 'vcs', title: 'Code host', blurb: 'Where your code lives. Workshop acts through its own GitHub App.' },
  { kind: 'tickets', title: 'Tickets', blurb: 'Where Workshop finds work to do.' },
  { kind: 'environment', title: 'Agent hosts', blurb: 'Machines with Docker where agent containers run.' },
  { kind: 'model', title: 'AI models', blurb: 'Claude, through your subscription, an API key, or both. Subscription agents use the first subscription in this list that isn\'t paused or over your limits, moving down the list when it is.' },
];

const BANNERS: Record<string, { tone: string; text: string }> = {
  created: { tone: 'ok', text: 'GitHub App created. Next, install it on your account or organisations.' },
  installed: { tone: 'ok', text: 'Installation approved. Refresh the repository list to see its repositories.' },
  'review-installations': { tone: '', text: "GitHub reported an installation Workshop didn't start. Approve it below if it was you." },
};

const visible = (f: FieldDef, values: Record<string, unknown>) => !f.showIf || f.showIf.equals.includes(String(values[f.showIf.key] ?? ''));

function FieldInput(props: { field: FieldDef; value: unknown; saved?: string; connections: ConnectionView[]; onChange: (v: unknown) => void }) {
  const { field, value, saved, connections, onChange } = props;
  const common = {
    required: field.required && !saved,
    placeholder: saved ? `Saved (${saved}). Leave blank to keep it.` : field.placeholder,
    value: value === undefined || value === null ? '' : String(value),
  };
  let input: ReactNode;
  switch (field.type) {
    case 'select':
      input = (
        <select {...common} onChange={(e) => onChange(e.target.value)}>
          {field.options!.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      );
      break;
    case 'connection':
      input = (
        <select {...common} onChange={(e) => onChange(Number(e.target.value))}>
          <option value="">Choose…</option>
          {connections
            .filter((c) => c.provider === field.connectionProvider)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
        </select>
      );
      break;
    case 'textarea':
      input = <textarea {...common} className="mono" rows={5} onChange={(e) => onChange(e.target.value)} />;
      break;
    case 'number':
      input = <input {...common} type="number" min={0} step="any" onChange={(e) => onChange(e.target.value)} />;
      break;
    default:
      input = <input {...common} type={field.type === 'password' ? 'password' : 'text'} autoComplete="off" onChange={(e) => onChange(e.target.value)} />;
  }
  return (
    <label className="field">
      <span>{field.label}</span>
      {input}
      {field.help && <span className="help">{field.help}</span>}
    </label>
  );
}

function ConnectionModal(props: { provider: ProviderInfo; connection?: ConnectionView; connections: ConnectionView[]; onClose: () => void }) {
  const { provider, connections, onClose } = props;
  const [connection, setConnection] = useState(props.connection);
  const [name, setName] = useState(connection?.name ?? provider.name);
  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const initial: Record<string, unknown> = {};
    for (const f of provider.fields) initial[f.key] = connection ? connection.config[f.key] : f.defaultValue;
    if (!connection && provider.fields.some((f) => f.type === 'connection')) {
      const f = provider.fields.find((x) => x.type === 'connection')!;
      initial[f.key] = connections.find((c) => c.provider === f.connectionProvider)?.id;
    }
    return initial;
  });
  const [result, setResult] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ connection: ConnectionView; test: TestResult }>(connection ? `/connections/${connection.id}` : '/connections', {
        method: connection ? 'PUT' : 'POST',
        body: { provider: provider.id, name, values },
      });
      setConnection(res.connection); // a second save edits what the first created
      setResult(res.test);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={connection ? `Edit ${connection.name}` : `Add ${provider.name}`} onClose={onClose}>
      <p className="muted">{provider.description}</p>
      <form className="stack" onSubmit={save}>
        <label className="field">
          <span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} required autoFocus />
        </label>
        {provider.fields
          .filter((f) => visible(f, values))
          .map((f) => (
            <FieldInput
              key={f.key}
              field={f}
              value={f.secret ? values[f.key] ?? '' : values[f.key]}
              saved={connection?.secrets[f.key]}
              connections={connections}
              onChange={(v) => setValues({ ...values, [f.key]: v })}
            />
          ))}
        <ErrorNote error={error} />
        {result && <p className={`notice ${result.ok ? 'ok' : 'error'}`}>{result.ok ? result.message : `Saved, but the check failed: ${result.message}`}</p>}
        <div className="row">
          <button className="primary" disabled={busy}>
            {busy ? 'Checking…' : result ? 'Save and check again' : 'Save and check'}
          </button>
          {result?.ok && (
            <button type="button" onClick={onClose}>
              Done
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}

function Installations({ connection }: { connection: ConnectionView }) {
  const { data, error, reload } = useApi<Installation[]>(`/github/${connection.id}/installations`, ['connections']);
  const [actionError, setActionError] = useState<string | null>(null);
  const toggle = (id: number, on: boolean) => {
    const approved = (data ?? []).filter((i) => (i.id === id ? on : i.approved)).map((i) => i.id);
    api(`/github/${connection.id}/installations`, { method: 'PUT', body: { approved } }).then(reload, (e: Error) => setActionError(e.message));
  };
  const install = () => api<{ url: string }>(`/github/${connection.id}/install`).then(({ url }) => window.location.assign(url), (e: Error) => setActionError(e.message));
  return (
    <div className="stack small" style={{ gap: 8 }}>
      <strong>Installations</strong>
      {data && !data.length && <span className="muted">Not installed anywhere yet.</span>}
      {data?.map((i) => (
        <label key={i.id} className="row">
          <input type="checkbox" checked={i.approved} onChange={(e) => toggle(i.id, e.target.checked)} />
          <span>
            {i.account} <span className="muted">({i.repositorySelection === 'all' ? 'all repositories' : 'selected repositories'})</span>
          </span>
        </label>
      ))}
      <ErrorNote error={error ?? actionError} />
      <div>
        <button onClick={install}>Install on an account or organisation</button>
      </div>
    </div>
  );
}

function HostScheduleForm({ host, onDone }: { host: HostView; onDone: () => void }) {
  const [draft, setDraft] = useState<ScheduleDraft>(() => draftOf(host.schedule));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<ScheduleDraft>) => setDraft({ ...draft, ...patch });
  const toggleDay = (d: number) => set({ days: draft.days.includes(d) ? draft.days.filter((x) => x !== d) : [...draft.days, d].sort() });
  const run = (request: Promise<unknown>) => {
    setBusy(true);
    setError(null);
    request.then(onDone, (e: Error) => { setError(e.message); setBusy(false); });
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    run(api(`/hosts/${host.id}/schedule`, { method: 'PUT', body: scheduleBody(draft) }));
  };
  return (
    <form className="stack" onSubmit={save}>
      <div className="row" role="group" aria-label="Days">
        {DAYS.map((name, d) => (
          <label key={name} className="row" style={{ gap: 4 }}>
            <input type="checkbox" checked={draft.days.includes(d)} onChange={() => toggleDay(d)} />
            {name}
          </label>
        ))}
      </div>
      <div className="fields">
        <label className="field">
          <span>Start</span>
          <input type="time" value={draft.start} onChange={(e) => set({ start: e.target.value })} required />
        </label>
        <label className="field">
          <span>End</span>
          <input type="time" value={draft.end} onChange={(e) => set({ end: e.target.value })} required />
          <span className="help">An end before the start runs overnight.</span>
        </label>
        <label className="field">
          <span>Time zone</span>
          <input list={`zones-${host.id}`} value={draft.timezone} placeholder="Instance time zone" onChange={(e) => set({ timezone: e.target.value })} />
          <datalist id={`zones-${host.id}`}>
            {ZONES.map((z) => (
              <option key={z} value={z} />
            ))}
          </datalist>
          <span className="help">Leave empty to use the time zone in Settings.</span>
        </label>
      </div>
      <ErrorNote error={error} />
      <div className="row">
        <button className="primary" type="submit" disabled={busy}>Save schedule</button>
        {host.schedule && (
          <button type="button" disabled={busy} onClick={() => run(api(`/hosts/${host.id}/schedule`, { method: 'DELETE' }))}>
            Remove schedule
          </button>
        )}
        <button type="button" disabled={busy} onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}

function LimitField({ label, help, value, max = 100, step = 1, onChange }: { label: string; help: string; value: number; max?: number; step?: number; onChange: (n: number) => void }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input type="number" min={0} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} required />
      <span className="help">{help}</span>
    </label>
  );
}

type LimitsDraft = Limits & { fiveHourAuto: boolean; burndown: boolean };

/** One subscription's usage limits, whether its 5-hour start limit follows the agents running, and whether its weekly limit follows the burndown. */
function UsageLimits({ allowance: a }: { allowance: AllowanceView }) {
  const [draft, setDraft] = useState<LimitsDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const auto = a.autoStart;
  const current = draft ?? { ...a.limits, fiveHour: auto ? Math.min(auto.fixed, a.limits.fiveHourStop) : a.limits.fiveHour, fiveHourAuto: auto !== null, burndown: a.burndown.enabled };
  const { ceiling, target } = a.burndown;
  const edit = (patch: Partial<LimitsDraft>) => {
    setDraft({ ...current, ...patch });
    setSaved(false);
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const { fiveHour, ...rest } = current;
      await api(`/usage/limits/${a.connectionId}`, { method: 'PUT', body: current.fiveHourAuto ? rest : { ...rest, fiveHour } });
      setDraft(null);
      setSaved(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <form className="stack" style={{ gap: 8 }} onSubmit={save}>
      <strong className="small">Subscription limits</strong>
      <div className="fields">
        {!current.fiveHourAuto && (
          <LimitField
            label="5-hour start limit (%)"
            help="No new agents start on this subscription above this. Agents already running carry on, so most can finish."
            value={current.fiveHour}
            onChange={(n) => edit({ fiveHour: n })}
          />
        )}
        <LimitField
          label="5-hour pause limit (%)"
          help="Running agents pause after their current step above this, and resume once usage is back under the start limit. What's above it is left for your own use."
          value={current.fiveHourStop}
          onChange={(n) => edit({ fiveHourStop: n })}
        />
        <LimitField
          label="Weekly limit (%)"
          help="No new agents start on this subscription above this, and its running agents pause after their current step until usage drops back under it."
          value={current.weekly}
          onChange={(n) => edit({ weekly: n })}
        />
      </div>
      <div className="stack" style={{ gap: 4 }}>
        <label className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
          <input type="checkbox" checked={current.fiveHourAuto} onChange={(e) => edit({ fiveHourAuto: e.target.checked })} />
          Work out the 5-hour start limit from the agents running
        </label>
        <span className="small muted">
          Workshop stops starting agents early enough for the running ones to finish before the pause limit, going by how much this subscription's agents have been using. The more agents are
          running, the earlier it stops. If usage still gets close to the pause limit, the newest agents pause first and carry on as the older ones finish.
          {auto && (auto.limit < 0 ? ` Nothing new starts now, ${startLimitReason(auto)}.` : ` Now ${a.limits.fiveHour}%, ${startLimitReason(auto)}.`)}
        </span>
      </div>
      <div className="stack" style={{ gap: 4 }}>
        <label className="row" style={{ gap: 6 }}>
          <input type="checkbox" checked={current.burndown} onChange={(e) => edit({ burndown: e.target.checked })} />
          Follow the weekly burndown
        </label>
        <span className="small muted">
          Workshop raises this subscription's weekly limit through the week, so usage reaches about {target}% when it resets. Your weekly limit above still caps it: set it to 100% to let the
          burndown decide. {ceiling === null ? 'Needs a reading from this week.' : `Now ${Math.round(ceiling)}%.`}
          {current.burndown && current.weekly < target && ` Your weekly limit of ${current.weekly}% stops it first.`}
        </span>
      </div>
      <ErrorNote error={error} />
      <div className="row">
        <button disabled={!draft || saving}>{saving ? 'Saving…' : 'Save limits'}</button>
        {saved && <span className="small muted">Saved.</span>}
      </div>
    </form>
  );
}

/** One API key's spend limits: per run, and per day. */
function ApiLimits({ caps: v }: { caps: ApiCapView }) {
  const [draft, setDraft] = useState<ApiCapView['caps'] | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = draft ?? v.caps;
  const edit = (patch: Partial<ApiCapView['caps']>) => {
    setDraft({ ...current, ...patch });
    setSaved(false);
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await api(`/usage/api-caps/${v.connectionId}`, { method: 'PUT', body: current });
      setDraft(null);
      setSaved(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <form className="stack" style={{ gap: 8 }} onSubmit={save}>
      <strong className="small">API billing limits</strong>
      <div className="fields">
        <LimitField label="Limit per run (USD)" help="A run on this key stops when it has spent this much." value={current.perRunUsd} max={1000} step={0.5} onChange={(n) => edit({ perRunUsd: n })} />
        <LimitField
          label="Limit per day (USD)"
          help="API-billed agents stop starting on this key once today's runs reach this. The next key in your order takes over."
          value={current.dailyUsd}
          max={10000}
          onChange={(n) => edit({ dailyUsd: n })}
        />
      </div>
      <span className="small muted">Spent today: {money(v.spentTodayUsd)}.</span>
      <ErrorNote error={error} />
      <div className="row">
        <button disabled={!draft || saving}>{saving ? 'Saving…' : 'Save limits'}</button>
        {saved && <span className="small muted">Saved.</span>}
      </div>
    </form>
  );
}

export function ConnectionItem(props: { c: ConnectionView; provider: ProviderInfo; onEdit: () => void; extra?: ReactNode; rank?: number; onMove?: (by: -1 | 1) => Promise<unknown>; last?: boolean; host?: HostView }) {
  const { c, provider, onEdit, extra, rank, onMove, last, host } = props;
  const [editingSchedule, setEditingSchedule] = useState(false);
  const [test, setTest] = useState<TestResult | null>(null);
  const [busy, setBusy] = useState(false);
  const check = () => {
    setBusy(true);
    api<TestResult>(`/connections/${c.id}/test`, { body: {} })
      .then(setTest, (e: Error) => setTest({ ok: false, message: e.message }))
      .finally(() => setBusy(false));
  };
  const remove = () => {
    if (confirm(`Remove ${c.name}? Workshop forgets its settings and credentials.`)) {
      api(`/connections/${c.id}`, { method: 'DELETE' }).catch((e: Error) => setTest({ ok: false, message: e.message }));
    }
  };
  const [toggling, setToggling] = useState(false);
  const isHost = c.kind === 'environment';
  const available = c.config.available !== false;
  const toggle = () => {
    setToggling(true);
    api(`/hosts/${c.id}`, { method: 'PUT', body: { available: !available } })
      .catch((e: Error) => setTest({ ok: false, message: e.message }))
      .finally(() => setToggling(false));
  };
  // Pausing manages subscriptions, so only connections with a subscription token (or already paused) offer it.
  const canPause = c.kind === 'model' && ('oauthToken' in c.secrets || c.paused);
  const pause = () => {
    setToggling(true);
    api(`/connections/${c.id}/paused`, { method: 'PUT', body: { paused: !c.paused } })
      .catch((e: Error) => setTest({ ok: false, message: e.message }))
      .finally(() => setToggling(false));
  };
  const specs = typeof c.config.specs === 'string' ? c.config.specs : null;
  const labelOf = (key: string) => provider.fields.find((f) => f.key === key)?.label ?? key;
  const saved = Object.entries(c.secrets).map(([key, hint]) => `${labelOf(key)} ${hint}`);
  const credentials = saved.length ? `Saved: ${saved.join(', ')}` : null;
  return (
    <li className="stack" style={{ gap: 8 }}>
      <div className="spread">
        <strong>
          {rank !== undefined && <span className="muted">{rank + 1}. </span>}
          {c.name}
        </strong>
        <Status tone={c.status === 'ok' ? 'ok' : c.status === 'error' ? 'error' : 'idle'}>{c.status === 'ok' ? 'Working' : c.status === 'error' ? 'Not working' : 'Not checked yet'}</Status>
      </div>
      {isHost && <span className="small muted">Host ID <code>{c.id}</code></span>}
      {isHost && !available && <span className="small muted">Switched off: no new agents start here. Running agents carry on.</span>}
      {isHost && host && !host.schedule && <span className="small muted">No schedule: new agents can start any time.</span>}
      {isHost && host?.schedule && (
        <>
          <Status tone={host.inSchedule ? 'ok' : 'idle'}>{host.inSchedule ? 'Inside its schedule' : 'Outside its schedule'}</Status>
          <span className="small muted">
            New agents start {scheduleSummary(host.schedule)}.{!host.inSchedule && ' No new agents start here until it opens. Running agents carry on.'}
          </span>
        </>
      )}
      {c.kind === 'model' && c.paused && (
        <span className="small muted">Paused: subscription agents use your other subscriptions, and running ones move over after their current step. API-billed agents still use its API key. Its settings are kept.</span>
      )}
      {c.models && c.models.length > 0 && (
        <span className="small muted">
          {c.modelsCheckedAt ? `Models: ${c.models.join(', ')}. Checked ${new Date(c.modelsCheckedAt).toLocaleString()}.` : `Models not looked up yet. Until then Workshop assumes: ${c.models.join(', ')}.`}
        </span>
      )}
      {specs && <span className="small muted">{specs}</span>}
      {credentials && <span className="small muted">{credentials}</span>}
      {c.status === 'error' && c.error && <span className="small error-text">{c.error}</span>}
      {test && <span className={`small ${test.ok ? '' : 'error-text'}`}>{test.message}</span>}
      {isHost && host && editingSchedule && <HostScheduleForm host={host} onDone={() => setEditingSchedule(false)} />}
      {extra}
      <div className="row">
        <button onClick={check} disabled={busy}>
          {busy ? 'Checking…' : 'Check connection'}
        </button>
        {isHost && (
          <button onClick={toggle} disabled={toggling}>
            {available ? 'Switch off' : 'Switch on'}
          </button>
        )}
        {isHost && host && (
          <button onClick={() => setEditingSchedule(!editingSchedule)}>{host.schedule ? 'Edit schedule' : 'Set schedule'}</button>
        )}
        {canPause && (
          <button onClick={pause} disabled={toggling}>
            {c.paused ? 'Resume' : 'Pause'}
          </button>
        )}
        {onMove && (
          <>
            <button onClick={() => onMove(-1).catch((e: Error) => setTest({ ok: false, message: e.message }))} disabled={rank === 0}>
              Move up
            </button>
            <button onClick={() => onMove(1).catch((e: Error) => setTest({ ok: false, message: e.message }))} disabled={last}>
              Move down
            </button>
          </>
        )}
        <button onClick={onEdit}>Edit</button>
        <button className="danger" onClick={remove}>
          Remove
        </button>
      </div>
    </li>
  );
}

function GitHubSetup({ onExisting }: { onExisting: () => void }) {
  const [error, setError] = useState<string | null>(null);
  // GitHub's App-manifest flow needs a form POST from the browser.
  const start = async () => {
    try {
      const { action, manifest } = await api<{ action: string; manifest: string }>('/github/manifest');
      const form = document.createElement('form');
      form.method = 'post';
      form.action = action;
      const input = Object.assign(document.createElement('input'), { type: 'hidden', name: 'manifest', value: manifest });
      form.append(input);
      document.body.append(form);
      form.submit();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="panel-body stack">
      <p>
        Pull requests and comments come from Workshop's own bot, so you can review its work on GitHub and get notified when it asks a question. With a personal access token they come from you
        instead, and you merge its pull requests yourself.
      </p>
      <ol className="small" style={{ margin: 0, paddingLeft: 20 }}>
        <li>Create the App: GitHub shows a pre-filled page. Click Create GitHub App.</li>
        <li>Install it on your account and any organisations, choosing which repositories it can see.</li>
        <li>Turn on the repositories Workshop should work on, below.</li>
      </ol>
      <ErrorNote error={error} />
      <div className="row">
        <button className="primary" onClick={start}>
          Create the GitHub App
        </button>
        <button className="link" onClick={onExisting}>
          Use an existing App or a personal access token instead
        </button>
      </div>
    </div>
  );
}

function RepoRow({ repo, onChange }: { repo: RepoView; onChange: (id: number, body: object) => Promise<unknown> }) {
  const [enabling, setEnabling] = useState<boolean | null>(null);
  const toggle = (enabled: boolean) => {
    setEnabling(enabled);
    onChange(repo.id, { enabled }).finally(() => setEnabling(null));
  };
  const saved = (): RepoDraft => ({ selection: repo.selection, priority: String(repo.priority), image: repo.image ?? '', mergeWithoutReview: repo.mergeWithoutReview, raiseTickets: repo.raiseTickets, pushToDefault: repo.pushToDefault, reworkOn: repo.reworkOn, pipelineShape: repo.pipelineShape, designAdversary: repo.designAdversary, authors: repo.authors, selectedAuthors: repo.selectedAuthors });
  const [draft, setDraft] = useState(saved);
  const [saving, setSaving] = useState(false);
  const changes = repoChanges(repo, draft);
  const dirty = Object.keys(changes).length > 0;
  const save = () => {
    setSaving(true);
    onChange(repo.id, changes).finally(() => setSaving(false));
  };
  const [contributors, setContributors] = useState<{ logins?: string[]; error?: string }>({});
  const [handle, setHandle] = useState('');
  const selecting = repo.enabled && draft.authors === 'selected';
  useEffect(() => {
    if (!selecting || contributors.logins || contributors.error) return;
    api<{ logins: string[] }>(`/repos/${repo.id}/contributors`).then(
      (r) => setContributors({ logins: r.logins }),
      (e: Error) => setContributors({ error: e.message }),
    );
  }, [selecting, contributors, repo.id]);
  const addPerson = () => {
    const name = handle.trim().replace(/^@/, '');
    if (name && !draft.selectedAuthors.some((a) => a.toLowerCase() === name.toLowerCase())) setDraft({ ...draft, selectedAuthors: [...draft.selectedAuthors, name] });
    setHandle('');
  };
  const [imageTicket, setImageTicket] = useState<{ busy?: boolean; opened?: { number: number; url: string }; error?: string }>({});
  const openImageTicket = () => {
    setImageTicket({ busy: true });
    api<{ number: number; url: string }>(`/repos/${repo.id}/image-ticket`, { body: {} }).then(
      (opened) => setImageTicket({ opened }),
      (e: Error) => setImageTicket({ error: e.message }),
    );
  };
  return (
    <li className={`spread${enabling === null ? '' : ' pending'}`} aria-busy={enabling !== null}>
      <label className="row">
        <input type="checkbox" checked={enabling ?? repo.enabled} disabled={enabling !== null} onChange={(e) => toggle(e.target.checked)} />
        <span>{repo.fullName}</span>
        {repo.private && <span className="tag">Private</span>}
        {repo.priority !== 0 && <span className="tag">Priority {repo.priority}</span>}
        {repo.authors === 'any' && <span className="tag">Anyone's tickets</span>}
        {repo.authors === 'selected' && repo.selectedAuthors.length > 0 && <span className="tag">+{repo.selectedAuthors.length} {repo.selectedAuthors.length === 1 ? 'person' : 'people'}</span>}
        {repo.mergeWithoutReview && !repo.pushToDefault && <span className="tag">Merges without review</span>}
        {repo.pushToDefault && <span className="tag">Pushes to {repo.defaultBranch}</span>}
        {enabling !== null && <span className="spinner" role="status" aria-label={enabling ? 'Turning on' : 'Turning off'} />}
      </label>
      {repo.enabled && enabling === null && (
        <div className="repo-settings">
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              if (dirty) save();
            }}
          >
            <label className="row small">
              <span className="muted" style={{ whiteSpace: 'nowrap' }}>
                Tickets to work on
              </span>
              <select style={{ width: 'auto' }} value={draft.selection} onChange={(e) => setDraft({ ...draft, selection: e.target.value })}>
                <option value="all">All open tickets</option>
                <option value="nominated">Only nominated tickets</option>
              </select>
            </label>
            <label className="row small">
              <span className="muted" style={{ whiteSpace: 'nowrap' }}>
                Whose tickets
              </span>
              <select style={{ width: 'auto' }} value={draft.authors} onChange={(e) => setDraft({ ...draft, authors: e.target.value as RepoAuthors })}>
                <option value="yours">Your ticket authors</option>
                <option value="selected">Selected people</option>
                <option value="any">Anyone</option>
              </select>
            </label>
            <label className="row small" title="The lowest code review severity that sends a ticket back to design or implementation. Workshop sends it back at most 3 times per review round.">
              <span className="muted" style={{ whiteSpace: 'nowrap' }}>
                Send back for rework on
              </span>
              <select style={{ width: 'auto' }} value={draft.reworkOn} onChange={(e) => setDraft({ ...draft, reworkOn: e.target.value as ReworkOn })}>
                <option value="severe">Severe findings only</option>
                <option value="moderate">Moderate and severe findings</option>
                <option value="minor">All findings</option>
              </select>
            </label>
            <label className="row small" title="How Workshop builds a ticket. Changing it moves classified tickets no agent has started on to the new shape; tickets already in design, implementation or build finish on the shape they started with.">
              <span className="muted" style={{ whiteSpace: 'nowrap' }}>
                Pipeline shape
              </span>
              <select style={{ width: 'auto' }} value={draft.pipelineShape} onChange={(e) => setDraft({ ...draft, pipelineShape: e.target.value as PipelineShape })}>
                <option value="staged">Staged: design, implementation</option>
                <option value="build">Single Build agent</option>
              </select>
            </label>
            {draft.pipelineShape === 'staged' && (
              <label className="row small" title="When the Design adversary reviews a design before implementation. Add the workshop/adversary label to a ticket to ask for it on that ticket, unless this is Never.">
                <span className="muted" style={{ whiteSpace: 'nowrap' }}>
                  Design adversary
                </span>
                <select style={{ width: 'auto' }} value={draft.designAdversary} onChange={(e) => setDraft({ ...draft, designAdversary: e.target.value as DesignAdversary })}>
                  <option value="large">L and XL tickets</option>
                  <option value="label">Tickets labelled workshop/adversary</option>
                  <option value="off">Never</option>
                </select>
              </label>
            )}
            <label className="row small">
              <span className="muted">Priority</span>
              <input type="number" step={1} min={-100} max={100} style={{ width: 80 }} value={draft.priority} onChange={(e) => setDraft({ ...draft, priority: e.target.value })} />
            </label>
            <label className="row small">
              <input type="checkbox" checked={draft.mergeWithoutReview} onChange={(e) => setDraft({ ...draft, mergeWithoutReview: e.target.checked })} />
              <span className="muted">Merge without review</span>
            </label>
            <label className="row small" title="When an agent comes across a problem outside its ticket, or work its ticket needs first, Workshop opens a ticket for it.">
              <input type="checkbox" checked={draft.raiseTickets} onChange={(e) => setDraft({ ...draft, raiseTickets: e.target.checked })} />
              <span className="muted">Agents open tickets for what they notice</span>
            </label>
            <label className="row small" title="Reviewed work goes on the default branch as one commit. No pull request is opened and nothing waits for you.">
              <input type="checkbox" checked={draft.pushToDefault} onChange={(e) => setDraft({ ...draft, pushToDefault: e.target.checked })} />
              <span className="muted">Push to {repo.defaultBranch}, no pull request</span>
            </label>
            <label className="row small">
              <span className="muted">Image</span>
              <input className="mono" style={{ width: 300 }} placeholder="Standard agent image" value={draft.image} onChange={(e) => setDraft({ ...draft, image: e.target.value })} />
            </label>
            <button className="primary" disabled={!dirty || saving}>
              {saving ? 'Saving…' : 'Save changes'}
            </button>
            {dirty && !saving && (
              <button type="button" className="link small" onClick={() => setDraft(saved())}>
                Discard
              </button>
            )}
          </form>
          {selecting && (
            <div className="row small">
              {draft.selectedAuthors.map((a) => (
                <span key={a} className="tag">
                  {a}{' '}
                  <button type="button" className="link small" onClick={() => setDraft({ ...draft, selectedAuthors: draft.selectedAuthors.filter((x) => x !== a) })}>
                    Remove
                  </button>
                </span>
              ))}
              <input
                list={`contributors-${repo.id}`}
                placeholder="GitHub username"
                style={{ width: 200 }}
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addPerson();
                  }
                }}
              />
              <datalist id={`contributors-${repo.id}`}>
                {(contributors.logins ?? []).filter((l) => !draft.selectedAuthors.some((a) => a.toLowerCase() === l.toLowerCase())).map((l) => (
                  <option key={l} value={l} />
                ))}
              </datalist>
              <button type="button" onClick={addPerson} disabled={!handle.trim()}>
                Add person
              </button>
              <span className="muted">Your ticket authors always count. Workshop checks new names on GitHub when you save.</span>
              {contributors.error && <span className="error-text">{contributors.error}</span>}
            </div>
          )}
          {draft.authors === 'any' && !repo.private && (
            <p className="row small">
              <Status tone="attention">Anyone who can open an issue on {repo.fullName} can have Workshop work on it, and agents read every comment.</Status>
            </p>
          )}
          {repo.mergeWithoutReview && repo.mergeWarning && (
            <p className="row small">
              <Status tone="attention">{repo.mergeWarning}</Status>
            </p>
          )}
          <p className="row small muted">
            <span>Needs more tools than the standard image?</span>
            {imageTicket.opened ? (
              <a href={imageTicket.opened.url} target="_blank" rel="noreferrer">
                Opened #{imageTicket.opened.number}
              </a>
            ) : (
              <button type="button" className="link" onClick={openImageTicket} disabled={imageTicket.busy}>
                {imageTicket.busy ? 'Opening ticket…' : 'Set up agent image'}
              </button>
            )}
            {imageTicket.error && <span className="error-text">{imageTicket.error}</span>}
          </p>
        </div>
      )}
    </li>
  );
}

function Repos() {
  const { data, error, reload } = useApi<RepoView[]>('/repos', ['repos']);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const fetchedOnce = useRef(false);

  const refresh = () => {
    setBusy(true);
    setActionError(null);
    api('/repos/refresh', { body: {} })
      .then(reload, (e: Error) => setActionError(e.message))
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    if (data && !data.length && !fetchedOnce.current) {
      fetchedOnce.current = true;
      refresh();
    }
  });
  const update = (id: number, body: object) => api(`/repos/${id}`, { method: 'PUT', body }).then(reload, (e: Error) => setActionError(e.message));
  const shown = (data ?? []).filter((r) => r.fullName.toLowerCase().includes(query.toLowerCase()));

  return (
    <Panel
      title="Repositories"
      action={
        <button onClick={refresh} disabled={busy}>
          {busy ? 'Refreshing…' : 'Refresh list'}
        </button>
      }
    >
      <div className="panel-body stack">
        <p className="small muted">Workshop only works on repositories you turn on. Turning one on creates its workshop/ labels on GitHub. A new repository only works on tickets you nominate with the workshop/nominated label. Switch it to all open tickets when you're ready. Repositories with a higher priority go first. A lower one still gets any free agent slot the higher ones have nothing ready for. For a repository set to nominated tickets, add the workshop/nominated label to the tickets you want worked on. Set up agent image opens a ticket asking an agent to add .workshop/Dockerfile if the repository needs more tools than the standard image has. Once you merge it, Workshop builds that image and later runs use it. Merge without review merges each pull request as soon as GitHub allows it, without waiting for your approval. Make CI a required status check first. Whose tickets chooses who can have Workshop work on their issues: your ticket authors from Settings, people you select, or anyone.</p>
        <input type="search" placeholder="Search repositories" aria-label="Search repositories" value={query} onChange={(e) => setQuery(e.target.value)} />
        <ErrorNote error={actionError ?? error} />
      </div>
      {shown.length ? (
        <ul className="list">
          {shown.map((r) => (
            <RepoRow key={r.id} repo={r} onChange={update} />
          ))}
        </ul>
      ) : (
        <p className="empty">{data?.length ? 'No repositories match.' : 'No repositories yet. Install the GitHub App, then refresh the list.'}</p>
      )}
    </Panel>
  );
}

/** The limits that apply to a Claude connection: a subscription's, an API key's, or both. */
function ModelLimits({ usage, id }: { usage: Usage; id: number }) {
  const allowance = usage.allowance.find((a) => a.connectionId === id);
  const caps = usage.apiCaps.find((a) => a.connectionId === id);
  if (!allowance && !caps) return null;
  return (
    <>
      {allowance && <UsageLimits allowance={allowance} />}
      {caps && <ApiLimits caps={caps} />}
    </>
  );
}

export function Connections() {
  const { data: providers } = useApi<ProviderInfo[]>('/providers');
  const { data: connections, error } = useApi<ConnectionView[]>('/connections', ['connections']);
  const { data: hosts } = useApi<HostView[]>('/hosts', ['connections']);
  const [params, setParams] = useSearchParams();
  const usage = useApi<Usage>('/usage', ['allowance', 'connections']);
  const [editing, setEditing] = useState<{ provider: ProviderInfo; connection?: ConnectionView } | null>(null);
  if (!providers || !connections) return <ErrorNote error={error} />;

  const banner = params.get('error') ? { tone: 'error', text: params.get('error')! } : BANNERS[params.get('github') ?? ''];
  const providerFor = (id: string) => providers.find((p) => p.id === id)!;
  const move = (items: ConnectionView[], i: number, by: -1 | 1) => {
    const ids = items.map((c) => c.id);
    [ids[i], ids[i + by]] = [ids[i + by], ids[i]];
    return api('/connections/order', { method: 'PUT', body: { ids } });
  };

  return (
    <div className="stack">
      <h1>Connections</h1>
      {banner && (
        <p className={`notice ${banner.tone}`}>
          {banner.text}{' '}
          <button className="link" onClick={() => setParams({})}>
            Dismiss
          </button>
        </p>
      )}
      {SECTIONS.map((section) => {
        const items = connections.filter((c) => c.kind === section.kind);
        const addable = providers.filter((p) => p.kind === section.kind && !p.setup);
        return (
          <Panel
            key={section.kind}
            title={section.title}
            action={
              addable.length > 0 && (section.kind !== 'vcs' || items.length > 0) ? (
                <button onClick={() => setEditing({ provider: addable[0] })}>Add</button>
              ) : undefined
            }
          >
            <p className="panel-body small muted" style={{ paddingBottom: 0 }}>
              {section.blurb}
            </p>
            {section.kind === 'vcs' && !items.length ? (
              <GitHubSetup onExisting={() => setEditing({ provider: providerFor('github') })} />
            ) : items.length ? (
              <ul className="list">
                {items.map((c, i) => (
                  <ConnectionItem
                    key={c.id}
                    c={c}
                    {...(c.kind === 'environment' ? { host: hosts?.find((h) => h.id === c.id) } : {})}
                    {...(section.kind === 'model' && items.length > 1 ? { rank: i, last: i === items.length - 1, onMove: (by: -1 | 1) => move(items, i, by) } : {})}
                    provider={providerFor(c.provider)}
                    onEdit={() => setEditing({ provider: providerFor(c.provider), connection: c })}
                    extra={
                      c.provider === 'github' && c.config.auth !== 'token' ? (
                        <Installations connection={c} />
                      ) : c.kind === 'model' && usage.data ? (
                        <ModelLimits usage={usage.data} id={c.id} />
                      ) : undefined
                    }
                  />
                ))}
              </ul>
            ) : (
              <p className="empty">None yet.</p>
            )}
          </Panel>
        );
      })}
      {connections.some((c) => c.kind === 'vcs') && <Repos />}
      {editing && <ConnectionModal provider={editing.provider} connection={editing.connection} connections={connections} onClose={() => setEditing(null)} />}
    </div>
  );
}
