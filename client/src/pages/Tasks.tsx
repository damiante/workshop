import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import type { AgentName, ModelOption, TaskSummary, TasksView, TaskView } from '../../../server/src/api-types.ts';
import { api, useApi, useNow } from '../api.ts';
import { ErrorNote, Modal, Panel, Status } from '../components/ui.tsx';
import { AGENT_LABEL, ago, taskState } from '../format.ts';
import { PLANNER_SKILL, planTaskBody } from '../plan.ts';

const REPO_KEY = 'workshop-task-repo';

/** Choosing an agent for a task run: each uses its own settings from the Agents page. */
export function AgentSelect({ agents, value, onChange }: { agents: AgentName[]; value: AgentName; onChange: (a: AgentName) => void }) {
  return (
    <label className="field">
      <span>Agent</span>
      <select value={value} onChange={(e) => onChange(e.target.value as AgentName)}>
        {agents.map((a) => (
          <option key={a} value={a}>
            {AGENT_LABEL[a]}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The models a task run can start on, best first, and the one chosen: the best until you pick another. */
export function useModelChoice() {
  const { data } = useApi<ModelOption[]>('/models?usable=1', ['connections']);
  const [picked, setPicked] = useState<string | null>(null);
  const models = data ?? [];
  const value = models.find((m) => m.id === picked)?.id ?? models[0]?.id;
  return { models, value, setPicked, loaded: data !== undefined };
}

/** Choosing the model a task run uses, overriding the agent's own. */
export function ModelSelect({ models, value, loaded, onChange }: { models: ModelOption[]; value: string | undefined; loaded: boolean; onChange: (id: string) => void }) {
  if (loaded && !models.length) {
    return (
      <p className="small muted">
        No model connection is active. Add or resume one on the <Link to="/connections">Connections</Link> page.
      </p>
    );
  }
  return (
    <label className="field">
      <span>Model</span>
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value)} disabled={!loaded}>
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function BrowserBox({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="row" style={{ gap: 6, flexWrap: 'nowrap', alignItems: 'baseline' }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>Give it a browser (Playwright with Chromium)</span>
    </label>
  );
}

export function PullRequestBox({ checked, onChange, disabled }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <label className="row" style={{ gap: 6, flexWrap: 'nowrap', alignItems: 'baseline' }}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>Open a pull request when an agent pushes commits</span>
    </label>
  );
}

function TaskTable({ tasks, now }: { tasks: TaskSummary[]; now: number }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Task</th>
            <th>Latest agent</th>
            <th>Runs</th>
            <th>Status</th>
            <th>Updated</th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((t) => {
            const state = taskState(t);
            return (
              <tr key={t.id}>
                <td>
                  <Link to={`/tasks/${t.id}`}>{t.title}</Link>
                  <div className="small muted">
                    Task {t.id} in {t.repo}
                  </div>
                </td>
                <td className="small">
                  {t.latest ? (
                    <>
                      <Link to={`/runs/${t.latest.id}`}>{AGENT_LABEL[t.latest.agent]}</Link>
                      <div className="muted">{ago(t.latest.startedAt, now)}</div>
                    </>
                  ) : (
                    '–'
                  )}
                </td>
                <td className="small">{t.runs}</td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <Status tone={state.tone}>{state.label}</Status>
                </td>
                <td className="small muted">{ago(t.updatedAt, now)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Plan a feature: a Task agent with the feature-planner skill and a pull request for the plan. */
function PlanFeature({ repos, initialRepoId, onClose }: { repos: TasksView['repos']; initialRepoId: string; onClose: () => void }) {
  const navigate = useNavigate();
  const [repoId, setRepoId] = useState(initialRepoId);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const model = useModelChoice();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    localStorage.setItem(REPO_KEY, repoId);
    api<TaskView>('/tasks', { body: planTaskBody(Number(repoId), text, model.value) })
      .then((task) => navigate(`/tasks/${task.id}`), (err: Error) => { setProblem(err.message); setBusy(false); });
  };
  return (
    <Modal title="Plan a feature" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <label className="field">
          <span>Repository</span>
          <select value={repoId} onChange={(e) => setRepoId(e.target.value)}>
            {repos.map((r) => (
              <option key={r.id} value={r.id}>
                {r.fullName}
              </option>
            ))}
          </select>
        </label>
        <ModelSelect {...model} onChange={model.setPicked} />
        <label className="field">
          <span>Describe the project or feature</span>
          <textarea rows={8} value={text} onChange={(e) => setText(e.target.value)} maxLength={20_000} required autoFocus />
        </label>
        <p className="small muted">
          Starts a Task agent with the feature-planner skill. It asks its questions on the task page, commits the plan to the task's branch and opens a pull request for it. You create the tickets from the task page once you approve them.
        </p>
        <ErrorNote error={problem} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy || !text.trim()}>
            {busy ? 'Starting…' : 'Start planning'}
          </button>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function Tasks() {
  const { data, error } = useApi<TasksView>('/tasks', ['tasks', 'runs', 'repos']);
  const now = useNow();
  const navigate = useNavigate();
  const [chosen, setChosen] = useState(() => localStorage.getItem(REPO_KEY) ?? '');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [agent, setAgent] = useState<AgentName>('task');
  const [browser, setBrowser] = useState(false);
  const [skills, setSkills] = useState<string[]>([]);
  const [openPr, setOpenPr] = useState(false);
  const model = useModelChoice();
  const [planning, setPlanning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (!data) return <ErrorNote error={error} />;

  // The remembered repository, if it's still there; otherwise the first one.
  const repoId = data.repos.some((r) => String(r.id) === chosen) ? chosen : String(data.repos[0]?.id ?? '');
  const start = (e: FormEvent) => {
    e.preventDefault();
    setStarting(true);
    setProblem(null);
    localStorage.setItem(REPO_KEY, repoId);
    api<TaskView>('/tasks', { body: { repoId: Number(repoId), title: title.trim() || undefined, body, agent, model: model.value, browser, openPullRequest: openPr, skills: skills.filter((s) => data.skills.some((k) => k.name === s)) } })
      .then((task) => navigate(`/tasks/${task.id}`), (err: Error) => setProblem(err.message))
      .finally(() => setStarting(false));
  };
  const canPlan = data.repos.length > 0 && data.skills.some((s) => s.name === PLANNER_SKILL);
  const open = data.tasks.filter((t) => !t.closed);
  const closed = data.tasks.filter((t) => t.closed);

  return (
    <div className="stack">
      <h1>Tasks</h1>
      <ErrorNote error={error} />
      <Panel title="New task" action={canPlan && <button onClick={() => setPlanning(true)}>Plan a feature</button>}>
        {data.repos.length ? (
          <form className="panel-body stack" onSubmit={start}>
            <label className="field">
              <span>Repository</span>
              <select value={repoId} onChange={(e) => setChosen(e.target.value)}>
                {data.repos.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.fullName}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Title (optional)</span>
              <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} placeholder="From the first line of the description" />
            </label>
            <label className="field">
              <span>What should the agent do?</span>
              <textarea rows={8} value={body} onChange={(e) => setBody(e.target.value)} maxLength={20_000} required />
            </label>
            <AgentSelect agents={data.agents} value={agent} onChange={setAgent} />
            <ModelSelect {...model} onChange={model.setPicked} />
            <BrowserBox checked={browser} onChange={setBrowser} />
            {data.skills.length > 0 && (
              <fieldset className="stack" style={{ gap: 6, border: 0, padding: 0, margin: 0 }}>
                <legend>Skills</legend>
                {data.skills.map((s) => (
                  <label key={s.name} className="row" style={{ gap: 6, flexWrap: 'nowrap', alignItems: 'baseline' }}>
                    <input type="checkbox" checked={skills.includes(s.name)} onChange={(e) => setSkills(e.target.checked ? [...skills, s.name] : skills.filter((k) => k !== s.name))} />
                    <span>
                      {s.name}
                      <span className="small muted"> {s.description}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
            )}
            <PullRequestBox checked={openPr} onChange={setOpenPr} />
            <ErrorNote error={problem} />
            <div className="row">
              <button type="submit" className="primary" disabled={starting || !body.trim()}>
                {starting ? 'Starting…' : 'Start task'}
              </button>
            </div>
            <p className="small muted">
              Starts now on a free agent host with the model you choose and that agent's limits (<Link to="/agents">Agents</Link> page). Agents on a task share a new branch, which Workshop pushes
              when it has commits, and opens a pull request for if you ask it to. Workshop doesn't review or merge that pull request. Workshop keeps the description and instructions with the task, where read-only API tokens can see them, so don't
              paste long-lived secrets.
            </p>
          </form>
        ) : (
          <p className="empty">
            Workshop can't see any repositories yet. Add a code host on the <Link to="/connections">Connections</Link> page.
          </p>
        )}
      </Panel>
      {planning && <PlanFeature repos={data.repos} initialRepoId={repoId} onClose={() => setPlanning(false)} />}
      <Panel title="Open tasks">{open.length ? <TaskTable tasks={open} now={now} /> : <p className="empty">No open tasks. Describe one above to start an agent.</p>}</Panel>
      {closed.length > 0 && (
        <Panel title="Closed tasks">
          <TaskTable tasks={closed} now={now} />
        </Panel>
      )}
    </div>
  );
}
