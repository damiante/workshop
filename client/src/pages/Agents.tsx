import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import type { AgentClassView, Billing, ModelOption, PipelineShape, RepoView } from '../../../server/src/api-types.ts';
import { AGENT_TABS, draftOf, inTab, mergeDraft, profileFor, promptField, RUNS_WHEN, tabFor, type AgentDraft, type AgentTab } from '../agent-shapes.ts';
import { api, useApi } from '../api.ts';
import { DefaultChange } from '../components/DefaultChange.tsx';
import { ReviewedFor } from '../components/ReviewedFor.tsx';
import { ErrorNote, Panel } from '../components/ui.tsx';
import { SHAPE_LABEL } from '../format.ts';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const BILLING: { value: Billing; label: string }[] = [
  { value: 'subscription', label: 'Subscription' },
  { value: 'api', label: 'API key' },
];

/** One agent's settings, with the instructions for the tab it's shown on. */
function AgentForm({ agent, models, tab }: { agent: AgentClassView; models: ModelOption[]; tab: AgentTab }) {
  const [draft, setDraft] = useState(() => draftOf(agent));
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(agent);
  useEffect(() => {
    const before = latest.current;
    latest.current = agent;
    setDraft((d) => mergeDraft(d, before, agent));
  }, [agent]);
  useEffect(() => {
    setSaved(false);
    setError(null);
  }, [tab]);

  const profile = profileFor(agent, tab);
  const field = promptField(agent, tab);
  const prompt = draft[field] ?? '';
  const setPrompt = (text: string) => set({ [field]: text });
  // Only an agent with two sets of instructions needs to say which one a request is about.
  const shape = agent.build ? { shape: tab } : {};
  const other = agent.shapes.find((s) => s !== tab);

  // A model is chosen by name: which subscription runs it is your order on the Connections page.
  const key = (m: { id: string | null }) => String(m.id);
  const selected = models.find((m) => key(m) === key({ id: draft.model }));
  const set = (patch: Partial<AgentDraft>) => {
    setDraft({ ...draft, ...patch });
    setSaved(false);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const { model, effort, billing, maxTurns, timeoutMin } = draft;
      const view = await api<AgentClassView>(`/agents/${agent.name}`, { method: 'PUT', body: { model, effort, billing, prompt, maxTurns, timeoutMin, ...shape } });
      // Blank instructions are saved as the default.
      setDraft((d) => ({ ...d, [field]: profileFor(view, tab).prompt }));
      setSaved(true);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const post = async (action: string, body?: object) => {
    setError(null);
    try {
      await api(`/agents/${agent.name}/${action}`, { method: 'POST', body });
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const dismiss = () => post('accept-default', shape);
  const review = () => post('mark-reviewed');

  return (
    <Panel title={agent.label} action={<span className="small muted">{profile.description}</span>}>
      <form className="panel-body stack" onSubmit={save}>
        <div className="fields">
          <label className="field">
            <span>Model</span>
            <select
              value={selected ? key(selected) : ''}
              onChange={(e) => {
                const m = models.find((x) => key(x) === e.target.value);
                set({ model: m?.id ?? null });
              }}
            >
              <option value="">{draft.model && !selected ? `${draft.model} (no connection offers it)` : 'Choose a model'}</option>
              {models.map((m) => (
                <option key={key(m)} value={key(m)}>
                  {m.label}
                </option>
              ))}
            </select>
            {!models.length && <span className="help">Add Claude under Connections first.</span>}
          </label>
          <label className="field">
            <span>Effort</span>
            <select value={draft.effort ?? ''} onChange={(e) => set({ effort: e.target.value || null })}>
              <option value="">Model default</option>
              {EFFORTS.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <div className="field">
            <span>Billing</span>
            <div className="segmented" role="group" aria-label={`${agent.label} billing`}>
              {BILLING.map((b) => (
                <button key={b.value} type="button" aria-pressed={draft.billing === b.value} onClick={() => set({ billing: b.value })}>
                  {b.label}
                </button>
              ))}
            </div>
            {selected && !selected.billing.includes(draft.billing) && (
              <span className="help error-text">
                No connection offering this model has {draft.billing === 'api' ? 'an API key' : 'a subscription token'}.
              </span>
            )}
            {draft.billing === 'subscription' && <span className="help">Uses the first subscription in your order on the Connections page that isn't over your limits.</span>}
          </div>
          <label className="field">
            <span>Max turns</span>
            <input type="number" min={1} max={2000} value={draft.maxTurns} onChange={(e) => set({ maxTurns: Number(e.target.value) })} />
          </label>
          <label className="field">
            <span>Time limit (minutes)</span>
            <input type="number" min={5} max={1440} value={draft.timeoutMin} onChange={(e) => set({ timeoutMin: Number(e.target.value) })} />
          </label>
        </div>
        {agent.build && other && (
          <span className="small muted">
            {agent.label} also runs in the {SHAPE_LABEL[other]} pipeline. The settings above apply to both; the instructions below are only for {SHAPE_LABEL[tab as PipelineShape]}.
          </span>
        )}
        <ReviewedFor agent={agent} onReview={review} />
        {prompt !== profile.defaultPrompt && <DefaultChange profile={profile} onDismiss={dismiss} onReset={() => setPrompt(profile.defaultPrompt)} />}
        <label className="field">
          <span>{agent.build ? `Instructions for ${SHAPE_LABEL[tab as PipelineShape]}` : 'Instructions'}</span>
          <textarea rows={12} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          <span className="help">
            {prompt === profile.defaultPrompt ? 'These are the default instructions. ' : 'Customised. '}
            {prompt !== profile.defaultPrompt && (
              <button type="button" className="link small" onClick={() => setPrompt(profile.defaultPrompt)}>
                Reset to default
              </button>
            )}
          </span>
        </label>
        <details>
          <summary className="small">What Workshop adds after these instructions</summary>
          <pre className="mono small" style={{ whiteSpace: 'pre-wrap' }}>
            {agent.protocol}
          </pre>
        </details>
        <ErrorNote error={error} />
        <div className="row">
          <button className="primary">Save {agent.label}</button>
          {saved && <span className="small muted">Saved.</span>}
        </div>
      </form>
    </Panel>
  );
}

/** A pipeline's agents in the order they run, and the repositories that use it. */
function Pipeline({ shape, agents, models, repos }: { shape: PipelineShape; agents: AgentClassView[]; models: ModelOption[]; repos: RepoView[] | undefined }) {
  const using = repos?.filter((r) => r.enabled && r.pipelineShape === shape).map((r) => r.fullName);
  return (
    <Panel title={`${SHAPE_LABEL[shape]} pipeline`}>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Agent</th>
              <th>When it runs</th>
              <th>Model</th>
            </tr>
          </thead>
          <tbody>
            {agents.map((a, i) => (
              <tr key={a.name}>
                <td>
                  {i + 1}. <a href={`#agent-${a.name}`}>{a.label}</a>
                </td>
                <td>{RUNS_WHEN[a.name]}</td>
                <td>{models.find((m) => m.id === a.model)?.label ?? a.model ?? <span className="muted">Not chosen</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {using && (
        <p className="panel-body small muted">
          {using.length > 0 ? `Used by ${using.join(', ')}.` : "No repository that's on uses this pipeline."} You choose each repository's pipeline shape on the Connections page.
        </p>
      )}
    </Panel>
  );
}

export function Agents() {
  const { data: agents, error } = useApi<AgentClassView[]>('/agents', ['agents']);
  const { data: models } = useApi<ModelOption[]>('/models', ['connections']);
  const { data: repos, error: reposError } = useApi<RepoView[]>('/repos', ['repos']);
  const [params, setParams] = useSearchParams();
  const param = params.get('shape');
  // Without a tab in the URL, the repositories decide which one opens, so wait for them.
  const tab = param || repos || reposError ? tabFor(param, repos ?? []) : null;
  return (
    <div className="stack">
      <h1>Agents</h1>
      <p className="muted">Each agent runs Claude Code with its own model, billing and instructions. Workshop adds the ticket and its fixed instructions to every run.</p>
      <ErrorNote error={error} />
      {tab && agents && (
        <>
          <div className="segmented" role="group" aria-label="Pipeline shape" style={{ alignSelf: 'flex-start' }}>
            {AGENT_TABS.map((t) => (
              <button key={t} type="button" aria-pressed={t === tab} onClick={() => setParams({ shape: t }, { replace: true })}>
                {t === 'tasks' ? 'Tasks' : SHAPE_LABEL[t]}
              </button>
            ))}
          </div>
          {tab === 'tasks' ? (
            <p className="muted">
              Tasks run outside the pipelines. You can start the Task agent on one, or any pipeline agent except Classifier and Merge. An agent with instructions for each pipeline shape uses the ones for the repository's.
            </p>
          ) : (
            <Pipeline shape={tab} agents={agents.filter((a) => inTab(a, tab))} models={models ?? []} repos={repos} />
          )}
          {/* Every form stays mounted, so switching tabs keeps unsaved edits. */}
          {agents.map((a) => (
            <div key={a.name} id={`agent-${a.name}`} className="agent" hidden={!inTab(a, tab)}>
              <AgentForm agent={a} models={models ?? []} tab={tab} />
            </div>
          ))}
        </>
      )}
    </div>
  );
}
