import crypto from 'node:crypto';
import type { AgentName, AgentSize, Billing, Limits, PipelineShape } from '../api-types.ts';
import { checkDrift, getAgent, promptFor, type AgentRow } from '../agents.ts';
import { clearAlert, raiseAlert } from '../alerts.ts';
import { agentsAhead, allowanceOf, DEFAULT_LIMITS, recordLimit, recordProbe } from '../allowance.ts';
import { config } from '../config.ts';
import { all, run } from '../db.ts';
import { publish } from '../events.ts';
import { hitUsageLimit, readClaudeLine, type ClaudeRun } from '../providers/anthropic/index.ts';
import { limitsFor, type DockerConfig } from '../providers/docker/index.ts';
import { listSkills, skillFiles } from '../skills.ts';
import { untar } from '../providers/docker/tar.ts';
import { environmentOf, getConnection, modelsOf } from '../providers/index.ts';
import type { ContainerState, CreatedTicket, Environment, StepSpec } from '../providers/types.ts';
import { collectAgentMedia, deleteMedia, fetchTicketImages, listMedia, mediaFiles, warn, type IssueImage } from '../media.ts';
import { ACTIVE_STATUSES, OOM_ERROR, activity, appendLog, doing, getRun, linesFrom, maskTokens, readLog, saveBatch, taskResultOf, type RunRow } from '../runs.ts';
import { getSettings } from '../settings.ts';
import { addTurns, setDiff } from '../run-stats.ts';
import { estimateCost, recordSpend } from '../spend.ts';
import { giveWayLimit } from '../start-limit.ts';
import { getTask, taskDocPath, taskPrBody, taskSkills, touchTask, type TaskRow } from '../tasks.ts';
import {
  addLinks,
  branchOf,
  docPathOf,
  editLabels,
  getRepo,
  getTicket,
  blockersOf,
  handoffOf,
  isAllowedAuthor,
  labelsOf,
  linkRef,
  markRunning,
  MAX_ATTEMPTS,
  raisedOf,
  refKey,
  partsOf,
  repoRef,
  rescueOf,
  reworkOf,
  setBlockers,
  shapeOf,
  sourceFor,
  splitDepth,
  vcsFor,
  type Carry,
  type Raised,
  type RepoRow,
  type TicketRow,
} from '../tickets.ts';
import { imageFor, label, moveTo, parseLabels, REPO_IMAGE_DIR, repoImageTag } from '../workflow/labels.ts';
import { MAX_TICKET, replaceImageLinks, screenshotsLine } from '../workflow/media.ts';
import type { Budget, GitHubRule } from '../workflow/prompts.ts';
import { AGENT_INFO, capabilitiesOf, continueText, ENVIRONMENT_LABEL, environmentText, INDEX_BODY, INDEX_PATH, protocolText, publishes, taskPrompt, taskProtocolText, taskRunPrompt } from '../workflow/prompts.ts';
import { BLOCKING_AGENTS, isLarge, MAX_HARNESS_PROBLEMS, MAX_NOTICED, MAX_SPLIT_DEPTH, parseResult, schemaFor, taskSchemaFor, type AgentResult, type ClassifierResult, type FollowUps, type Handoff, type Noticed, type Part, type Rescue, type SplitRule, type WorkResult } from '../workflow/schemas.ts';
import { BATCH_DIR, MAX_BATCH_BYTES, readBatch } from '../workflow/batch.ts';
import { bestMatch } from '../workflow/similar.ts';
import { planTransition, type Plan } from '../workflow/transitions.ts';
import { issueRunToken, revokeRunToken } from '../http/tokens.ts';
import { check } from '../http/util.ts';
import { ALLOWANCE_MAX_AGE_MS, formatTime, hostNetworkProblem, isRateLimited, isTransient, joinRefs, PUBLISH_GIVE_UP_MS, publishRetryMinutes, stopLimits, thresholdBlock } from './gates.ts';
import { networkDown } from './host-network.ts';
import { advanceMerge, carryBranch } from './merge.ts';
import { checkRaiseRate, MAX_RAISED_BODY, MAX_RAISED_TITLE, sameTitle, score, storeCreated } from './raise.ts';

export { checkRaiseRate };

// A run moves starting (prepare) → running (claude) → publishing (push + ticket updates) → succeeded.
// Each step is a container on the run's volume. Status, step and container id are persisted, so after
// a restart or a lost host Workshop re-attaches to the container and carries on from the same step.

type StepName = 'prepare' | 'run' | 'publish';

class HostUnreachable extends Error {}
/** The agent used up its turns or its time without finishing. */
class LimitReached extends Error {}
/** How many times a run's session continues after reaching its turn or time limit; after that the old path runs. */
export const MAX_CONTINUATIONS = 2;

/** Whether the Classifier may break this ticket into smaller ones, and whether it has to. Never, with the setting off. */
function splitRule(t: TicketRow, mode: 'normal' | 'delta'): SplitRule {
  const allowed = getSettings().splitTickets && mode === 'normal' && !t.pr_number && splitDepth(t) < MAX_SPLIT_DEPTH;
  return { allowed, required: allowed && labelsOf(t).includes(label.tooBig) };
}

const USAGE_RECORD_MS = 30_000;
/** How long a run over its subscription's limits may wait for its open tool calls (a long subagent) before it's stopped anyway. */
export const PAUSE_GRACE_MS = 10 * 60_000;
/**
 * How long the run container may stay up after the agent returns its result while no background task is listed.
 * `claude -p` can linger after its result, and the result is all Workshop needs, so it then stops the container.
 */
export const RESULT_GRACE_MS = 5_000;
/**
 * How long it may stay up after the result while a background task is still listed and the agent says nothing more.
 * A task that finishes can wake the agent for a later result, so this is longer; but a server the agent left running
 * never finishes, and would otherwise hold the slot until the run's time limit.
 */
export const RESULT_TASKS_GRACE_MS = 3 * 60_000;
/** Where a task agent finds its GitHub token: in the container's own filesystem, so never on the run's volume. */
export const GITHUB_TOKEN_FILE = '/opt/workshop-github-token';
/** How often Workshop checks whether a running agent's GitHub token needs replacing, which is also how soon it tries again. */
export const GITHUB_CHECK_MS = 5 * 60_000;
/** How long before it expires the token is replaced: room for a few failed tries, and for a command that has just read it. */
export const GITHUB_MARGIN_MS = 15 * 60_000;
const driving = new Set<string>();
export const isDriving = (id: string) => driving.has(id);
/** Running agents' "a pause was just requested" callbacks, so a request acts at once when the agent is between turns. */
const pauseSignals = new Map<string, () => void>();

let settled = () => {};
/**
 * Called whenever a run frees its slot: its containers exit or it fails, publishes, pauses, waits to publish again
 * or is cancelled. The scheduler uses it to look for the next job. Not called when only the host is out of reach.
 */
export function onRunSettled(fn: () => void) {
  settled = fn;
}

function setRun(id: string, fields: Partial<Record<keyof RunRow, string | number | null>>) {
  // An agent's Workshop token only works while the agent does. Every way a run stops, pauses or ends comes through here.
  if (fields.status && fields.status !== 'running') revokeRunToken(id);
  const keys = Object.keys(fields) as (keyof RunRow)[];
  run(`UPDATE runs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => fields[k] ?? null), id);
  publish('runs');
}

interface Ctx {
  run: RunRow;
  /** Null for a task run. */
  ticket: TicketRow | null;
  /** Null for a ticket run. */
  task: TaskRow | null;
  repo: RepoRow;
  /** What alerts call the run: owner/repo#12, or "Task 3 in owner/repo". */
  what: string;
  env: Environment;
  host: { name: string; cfg: DockerConfig };
  image: string;
  labels: Record<string, string>;
  /** The limit message that ended the previous session, set only for the segment started right after it. */
  continued?: string;
  /** When the GitHub token in a task agent's container expires. Null when it has none, or one Workshop can't replace. */
  githubExpiresAt?: number | null;
}

function context(r: RunRow): Ctx {
  const ticket = r.ticket_id === null ? null : getTicket(r.ticket_id);
  if (ticket === undefined) throw new Error('The ticket no longer exists in Workshop.');
  const task = r.task_id === null ? null : getTask(r.task_id);
  if (task === undefined) throw new Error('The task no longer exists in Workshop.');
  const repo = getRepo(r.repo_id);
  if (!repo) throw new Error('The repository no longer exists in Workshop.');
  const conn = getConnection(r.environment_id);
  if (!conn) throw new Error('The agent host for this run was removed.');
  const images = { repo: repo.image || null, base: config.agentImage, browser: config.agentBrowserImage };
  const ui = ticket ? Boolean(ticket.ui) : Boolean(r.browser);
  const subject: Record<string, string> = ticket ? { 'workshop.ticket': `${repo.full_name}#${ticket.number}` } : { 'workshop.task': `${repo.full_name} task ${task!.id}` };
  return {
    run: r,
    ticket,
    task,
    repo,
    what: ticket ? `${repo.full_name}#${ticket.number}` : `Task ${task!.id} in ${repo.full_name}`,
    env: environmentOf(conn),
    host: { name: conn.name, cfg: conn.config as unknown as DockerConfig },
    // On a task the browser flag alone picks the browser image, whatever the agent.
    image: r.image ?? (ticket ? imageFor(r.agent, parseLabels(labelsOf(ticket)), images, ui) : imageFor('task', parseLabels([]), images, ui)),
    labels: { 'workshop.instance': config.instance, 'workshop.run': r.id, ...subject, 'workshop.agent': r.agent },
  };
}

/** The branch the run works on: the ticket's, or the one its task's runs share. */
/**
 * The pipeline shape whose instructions a run gets. A ticket keeps the shape it was classified for, so a new one takes the
 * repository's, as do a task and an outside pull request, which have none of their own.
 */
function shapeOfRun({ run: r, ticket: t, repo }: Ctx): PipelineShape {
  if (!t || t.kind === 'pr' || (r.agent === 'classifier' && r.mode === 'normal')) return repo.pipeline_shape;
  return shapeOf(t);
}

const branchFor = (ctx: Ctx) => (ctx.ticket ? branchOf(ctx.ticket) : ctx.task!.branch);

const builds = new Map<string, Promise<void>>();

/**
 * The image for a new run. A repository with `.workshop/Dockerfile` on its default branch (and no
 * hand-set image) gets that Dockerfile built on the standard image this run would otherwise use.
 * Problems with it fall back to the standard image, so a broken Dockerfile never stops work.
 */
async function chooseImage(ctx: Ctx): Promise<string> {
  const standard = ctx.image;
  if (ctx.repo.image) return standard;
  const r = ctx.run;
  const name = `${ctx.repo.full_name}'s ${REPO_IMAGE_DIR}/Dockerfile`;
  try {
    const files = await vcsFor(ctx.repo).readFolder(repoRef(ctx.repo), ctx.repo.default_branch, REPO_IMAGE_DIR);
    if (!files?.Dockerfile) return standard;
    await ctx.env.ensureImage(standard);
    const tag = repoImageTag(ctx.repo.id, files, (await ctx.env.imageId(standard)) ?? standard);
    if (!(await ctx.env.imageId(tag))) {
      // Runs on the same host share one build of the same tag.
      const key = `${r.environment_id}:${tag}`;
      if (!builds.has(key)) {
        appendLog(r.id, { step: 'workshop', stream: 'stdout', text: `Building the agent image from ${name}` });
        const build = ctx.env.build({
          tag,
          files,
          args: { WORKSHOP_BASE: standard },
          labels: { 'workshop.instance': config.instance, 'workshop.repo': ctx.repo.full_name },
          onLine: (text) => appendLog(r.id, { step: 'workshop', stream: 'stdout', text }),
        });
        builds.set(key, build.finally(() => builds.delete(key)));
      }
      await builds.get(key);
    }
    clearAlert('repo-image', `repo:${ctx.repo.id}`);
    return tag;
  } catch (err) {
    const message = `Couldn't use ${name}, so agents use the standard image: ${(err as Error).message}`;
    warn(r.id, message);
    raiseAlert('warning', 'repo-image', `${message} The run log has the details.`, `repo:${ctx.repo.id}`);
    return standard;
  }
}

/** Starts (or re-attaches to) the container for one step, streams its log, and waits for it to exit. */
async function runContainer(
  ctx: Ctx,
  step: StepName,
  makeSpec: () => Promise<Pick<StepSpec, 'cmd' | 'env' | 'files' | 'privateFiles'>>,
  onStdout?: (text: string, replayed: boolean) => void,
  timeoutMs?: number,
): Promise<ContainerState & { timedOut: boolean }> {
  let id = ctx.run.step === step ? ctx.run.container_id : null;
  if (id && !(await ctx.env.inspect(id))) {
    if (step === 'run') throw new Error('The agent container disappeared (was the host restarted?).');
    id = null; // prepare and publish are safe to repeat
  }
  const reattached = Boolean(id);
  if (!id) {
    const spec = await makeSpec();
    const limits = limitsFor(ctx.host.cfg, ctx.run.size ?? 'standard');
    await ctx.env.ensureImage(ctx.image);
    id = await ctx.env.start({
      ...spec,
      image: ctx.image,
      volume: ctx.run.volume ?? undefined,
      labels: { ...ctx.labels, 'workshop.step': step },
      cpus: limits.cpus,
      memoryMb: limits.memoryGb ? Math.round(limits.memoryGb * 1024) : undefined,
    });
    const startedAt = Date.now();
    setRun(ctx.run.id, { step, container_id: id, step_started_at: startedAt });
    Object.assign(ctx.run, { step, container_id: id, step_started_at: startedAt });
  }
  const containerId = id;
  const short = id.slice(0, 12);
  if (reattached && onStdout) for (const e of readLog(ctx.run.id)) if (e.container === short && e.stream === 'stdout') onStdout(e.text, true);
  let timedOut = false;
  // After a re-attach, only the time left counts: the limit runs from when the container started.
  const started = ctx.run.step_started_at;
  const left = timeoutMs && reattached && started != null ? Math.max(0, timeoutMs - (Date.now() - started)) : timeoutMs;
  const timer = timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        void ctx.env.kill(containerId);
      }, left)
    : undefined;
  try {
    await ctx.env.follow(containerId, reattached ? linesFrom(ctx.run.id, short) : 0, (line) => {
      const text = maskTokens(line.text);
      appendLog(ctx.run.id, { step, stream: line.stream, text, container: short });
      if (line.stream === 'stdout') onStdout?.(text, false);
    });
    const state = await ctx.env.wait(containerId);
    await ctx.env.remove(containerId);
    return { ...state, timedOut };
  } catch (err) {
    const reachable = await ctx.env.ping().then(() => true, () => false);
    if (!reachable) throw new HostUnreachable(`Lost contact with ${ctx.host.name} during the ${step} step.`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function prepareSpec(ctx: Ctx) {
  const access = await vcsFor(ctx.repo).gitAccess(repoRef(ctx.repo), false);
  return {
    cmd: ['prepare'],
    env: {
      REPO_URL: access.url,
      CLEAN_URL: access.cleanUrl,
      BRANCH: branchFor(ctx),
      BASE_BRANCH: ctx.repo.default_branch,
      // Reviewers judge the change as it was made, not a merge of the base into it.
      ...(ctx.ticket?.kind === 'pr' ? { HEAD_REF: `refs/pull/${ctx.ticket.pr_number}/head`, APPROVED_SHA: ctx.ticket.approved_sha ?? '' } : {}),
      MERGE_BASE: ctx.run.agent === 'code-review' || ctx.run.agent === 'design-review' ? '' : '1',
      GIT_NAME: access.name,
      GIT_EMAIL: access.email,
    },
  };
}

/** A task agent's GitHub token, and what its instructions say about it. A failure leaves the agent without, rather than failing the run. */
async function githubFor(ctx: Ctx): Promise<{ token: string | null; rule: GitHubRule }> {
  ctx.githubExpiresAt = null;
  try {
    const access = await vcsFor(ctx.repo).agentAccess(repoRef(ctx.repo));
    if (!access) return { token: null, rule: { problem: `Workshop signs in to GitHub with a personal access token, and its GitHub connection has no "Token for agents on tasks". The owner can add one on the Connections page.` } };
    ctx.githubExpiresAt = access.expiresAt;
    return { token: access.token, rule: { repo: ctx.repo.full_name, permissions: access.permissions } };
  } catch (err) {
    warn(ctx.run.id, `Workshop couldn't get a GitHub token for the agent, so it works without GitHub access: ${(err as Error).message}`);
    return { token: null, rule: { problem: "Workshop couldn't get a GitHub token for this run (the run log says why)." } };
  }
}

/** Replaces a task agent's GitHub token before it expires, for as long as the agent works. Returns what stops it. */
function keepGitHubAccess(ctx: Ctx) {
  if (!ctx.task) return () => {};
  // Re-attached after a restart: how old the token is isn't known, so replace it now.
  if (ctx.run.step === 'run' && ctx.run.container_id) ctx.githubExpiresAt = 0;
  let stopped = false;
  let busy = false;
  let warned = false;
  const refresh = async () => {
    const id = ctx.run.step === 'run' ? ctx.run.container_id : null;
    if (busy || !id || ctx.githubExpiresAt == null || ctx.githubExpiresAt - Date.now() > GITHUB_MARGIN_MS) return;
    busy = true;
    try {
      const access = await vcsFor(ctx.repo).agentAccess(repoRef(ctx.repo));
      if (stopped) return;
      if (access?.expiresAt) await ctx.env.putFiles(id, { [GITHUB_TOKEN_FILE]: access.token });
      ctx.githubExpiresAt = access?.expiresAt ?? null;
      warned = false;
    } catch (err) {
      if (!stopped && !warned) warn(ctx.run.id, `Workshop couldn't renew the agent's GitHub token, and keeps trying: ${(err as Error).message}`);
      warned = true;
    } finally {
      busy = false;
    }
  };
  void refresh();
  const timer = setInterval(() => void refresh(), GITHUB_CHECK_MS);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

async function runSpec(ctx: Ctx, agent: AgentRow) {
  const r = ctx.run;
  const model = getConnection(r.model_connection_id);
  if (!model) throw new Error('The Claude connection for this run was removed.');
  const usd = r.billing === 'api' ? model.apiCaps.perRunUsd : undefined;
  // The deadline counts from the run's first start, so a resumed run (which keeps its system.md) and a rewritten one agree.
  const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const budget: Budget = {
    maxTurns: r.max_turns ?? agent.max_turns,
    deadline: isoSeconds(r.started_at + (r.timeout_min ?? agent.timeout_min) * 60_000),
    usd,
  };
  const env: Record<string, string> = {
    ...modelsOf(model).launchEnv(r.billing),
    MODEL: r.model,
    SESSION_ID: r.id,
    EFFORT: agent.effort ?? '',
    MAX_TURNS: String(r.max_turns ?? agent.max_turns),
    MAX_BUDGET_USD: usd === undefined ? '' : String(usd),
    RESUME: r.resumes > 0 ? '1' : '',
  };
  // Lets the agent look into this Workshop. Each session gets its own token: a pause revoked the last one.
  // A run stopped before it got here gets none, as nothing would revoke it.
  if (ctx.task && config.publicUrl && getRun(r.id)?.status === 'running') {
    env.WORKSHOP_URL = config.publicUrl;
    env.WORKSHOP_TOKEN = issueRunToken(r.id, `Task ${ctx.task.id}: ${AGENT_INFO[r.agent].label} agent`);
  }
  // Made at every container start, so a follow-up on an open task and a resumed run have it too. Agents on tickets get none.
  const github = ctx.task ? await githubFor(ctx) : null;
  if (github?.token) env.GITHUB_TOKEN_FILE = GITHUB_TOKEN_FILE;
  const privateFiles = github?.token ? { [GITHUB_TOKEN_FILE]: github.token } : undefined;
  if (ctx.continued) {
    // A fresh time limit starts now, so the deadline moves with it.
    const deadline = isoSeconds(Date.now() + (r.timeout_min ?? agent.timeout_min) * 60_000);
    env.RESUME_PROMPT = continueText({ limit: ctx.continued, n: r.continuations, max: MAX_CONTINUATIONS, budget: { ...budget, deadline } });
    ctx.continued = undefined;
  }
  // A task run has no ticket to raise from, and its own result schema.
  const blockers = ctx.ticket ? mayRaiseBlockers(ctx.repo, ctx.ticket, r.agent) : false;
  const schema = ctx.task ? taskSchemaFor(r.agent) : schemaFor(r.agent, { noticed: ctx.ticket ? mayRaise(ctx.repo, ctx.ticket, r.agent) : false, blockers });
  const files: Record<string, string | Buffer> = { '.workshop/': '', '.workshop/schema.json': JSON.stringify(schema) };
  if (r.resumes === 0 && ctx.task) {
    // A task run: the task, its earlier runs' instructions and outcomes, and the owner's instructions. No ticket or media.
    const task = ctx.task;
    const branch = branchFor(ctx);
    const imageLabels: Record<string, string> = await ctx.env.imageLabels(ctx.image).catch(() => ({}));
    const environment = environmentText(capabilitiesOf(imageLabels), imageLabels[ENVIRONMENT_LABEL], true);
    files['.workshop/system.md'] = `${promptFor(agent, shapeOfRun(ctx))}\n\n${taskProtocolText({ branch, base: ctx.repo.default_branch, publishes: publishes(r.agent), api: Boolean(config.publicUrl), github: github?.rule, budget })}\n\n${environment}`;
    const earlier = all<RunRow>('SELECT * FROM runs WHERE task_id = ? AND id != ? AND ended_at IS NOT NULL ORDER BY started_at, rowid', task.id, r.id);
    files['.workshop/prompt.md'] = taskRunPrompt({
      agent: r.agent,
      repo: ctx.repo.full_name,
      base: ctx.repo.default_branch,
      branch,
      docPath: taskDocPath(task),
      task: { id: task.id, title: task.title, body: task.body },
      history: earlier.map((h) => ({ agent: h.agent, prompt: h.prompt, status: h.status, error: h.error, result: taskResultOf(h), endedAt: h.ended_at })),
      prompt: r.prompt,
    });
    // The skills the task loads, written where Claude Code looks for them. A resumed run's volume has them already.
    const shipped = new Set(listSkills().map((s) => s.name));
    for (const name of taskSkills(task)) {
      if (shipped.has(name)) Object.assign(files, skillFiles(name));
      else warn(r.id, `Workshop no longer ships the skill "${name}", so this run doesn't have it.`);
    }
  } else if (r.resumes === 0 && ctx.ticket) {
    const t = ctx.ticket;
    const repo = repoRef(ctx.repo);
    const source = sourceFor(ctx.repo);
    const labels = labelsOf(t);
    // Each batch of images is downloaded right after the fetch that returned it: GitHub's signed links expire in minutes.
    try {
      await fetchTicketImages(r.id, t.id, (await source.ticketImages(repo, t.number)).map((ref) => ({ source: 'issue', ref })));
    } catch (err) {
      warn(r.id, `Workshop skipped the images in the issue: ${(err as Error).message}`);
    }
    const comments = await source.comments(repo, t.number);
    const included = comments.filter((c) => isAllowedAuthor(c.author, ctx.repo) || c.author === source.selfLogin());
    await fetchTicketImages(r.id, t.id, included.flatMap((c) => (c.images ?? []).map((ref): IssueImage => ({ source: 'comment', ref }))));
    const review = t.pr_number && r.agent !== 'merge' ? await vcsFor(ctx.repo).reviewFeedback(repo, t.pr_number, getSettings().authors) : [];
    await fetchTicketImages(r.id, t.id, review.flatMap((c) => (c.images ?? []).map((ref): IssueImage => ({ source: 'comment', ref }))));
    const stored = listMedia(t.id);
    const byKey = new Map(stored.filter((m) => m.source_key).map((m) => [m.source_key!, m.name]));
    const local = (text: string) => replaceImageLinks(text, byKey);
    const branch = branchOf(t);
    const docPath = docPathOf(t);
    const rescue = rescueOf(t);
    // The Classifier sees the most recent in its prompt; it and agents that may raise prerequisites get all of them in the index.
    const indexed = r.agent === 'classifier' || (blockers && BLOCKING_AGENTS.includes(r.agent));
    const open = indexed
      ? all<{ number: number; title: string; body: string; author: string; labels: string }>(
          "SELECT number, title, body, author, labels FROM tickets WHERE repo_id = ? AND state = 'open' AND id != ? ORDER BY updated_at DESC",
          ctx.repo.id,
          t.id,
        ).filter((o) => isAllowedAuthor(o.author, ctx.repo))
      : [];
    if (indexed) {
      files[INDEX_PATH.replace('/work/', '')] = open
        .map((o) => JSON.stringify({ number: o.number, title: o.title, labels: JSON.parse(o.labels), body: o.body.slice(0, INDEX_BODY) }) + '\n')
        .join('');
    }
    const openTickets = r.agent === 'classifier' ? open : undefined;
    const imageLabels: Record<string, string> = await ctx.env.imageLabels(ctx.image).catch(() => ({}));
    const environment = environmentText(capabilitiesOf(imageLabels), imageLabels[ENVIRONMENT_LABEL]);
    files['.workshop/system.md'] = `${promptFor(agent, shapeOfRun(ctx))}\n\n${protocolText({ branch, base: ctx.repo.default_branch, publishes: publishes(r.agent), noticed: mayRaise(ctx.repo, t, r.agent), blockers: blockers && BLOCKING_AGENTS.includes(r.agent), review: r.agent === 'code-review' ? ctx.repo.rework_on : undefined, budget })}\n\n${environment}`;
    files['.workshop/prompt.md'] = taskPrompt({
      agent: r.agent,
      mode: r.mode,
      repo: ctx.repo.full_name,
      base: ctx.repo.default_branch,
      branch,
      docPath,
      ticket: { number: t.number, title: t.title, body: local(t.body), url: t.url, labels, size: parseLabels(labels).size },
      comments: included.map((c) => ({ ...c, body: local(c.body) })),
      omittedComments: comments.length - included.length,
      review: review.map((x) => ({ ...x, body: local(x.body) })),
      openTickets,
      indexed: indexed ? open.length : undefined,
      raiseBlockers: blockers && r.agent === 'classifier',
      ui: Boolean(t.ui),
      media: stored.map((m) => ({ name: m.name, source: m.source, runId: m.run_id, caption: m.caption })),
      outside: t.kind === 'pr',
      rescue: r.agent === 'merge' && parseLabels(labels).stage === 'reconcile' && rescue ? { branch: rescue.branch, agent: rescue.agent, summary: rescue.result.summary } : undefined,
      rework: reworkOf(t) ?? undefined,
      reworkOn: ctx.repo.rework_on,
      split: r.agent === 'classifier' ? splitRule(t, r.mode) : undefined,
    });
    Object.assign(files, mediaFiles(t.id));
  }
  // An agent that isn't Claude Code (Codex) runs through its provider's own command, on the same files.
  const own = modelsOf(model).step?.('run');
  return own ? { ...own, env: { ...env, ...own.env }, files, privateFiles } : { cmd: ['run'], env, files, privateFiles };
}

async function publishSpec(ctx: Ctx) {
  // Someone else's pull request: push where its head lives, and only on top of the commit the owner approved.
  // Read fresh, because approved_sha may have moved since the run started.
  const outside = ctx.ticket?.kind === 'pr' ? getTicket(ctx.ticket.id) : null;
  const vcs = vcsFor(ctx.repo);
  // Where Workshop can't push to the head, the merge commit goes to a carry branch in the base repository.
  const carry = outside ? carryBranch(outside, ctx.repo) : null;
  const access = carry
    ? await vcs.gitAccess(repoRef(ctx.repo), true)
    : outside
    ? await vcs.gitAccessForPullRequest(repoRef(ctx.repo), { headRepo: outside.head_repo, maintainerCanModify: outside.maintainer_can_modify === 1 })
    : await vcs.gitAccess(repoRef(ctx.repo), true);
  return {
    cmd: ['publish'],
    env: {
      PUSH_URL: access.url,
      BRANCH: branchFor(ctx),
      BASE_BRANCH: ctx.repo.default_branch,
      ...(outside ? { APPROVED_SHA: outside.approved_sha ?? '' } : {}),
      ...(carry ? { CARRY_BRANCH: carry, HEAD_REF: `refs/pull/${outside!.pr_number}/head` } : {}),
      GIT_NAME: access.name,
      GIT_EMAIL: access.email,
    },
  };
}

function describeError(res: NonNullable<ClaudeRun['result']>, maxTurns: number, runCapUsd: number | undefined): string {
  switch (res.subtype) {
    case 'error_max_turns':
      return `Reached the ${maxTurns}-turn limit.`;
    case 'error_max_budget_usd':
      return runCapUsd === undefined ? 'Reached the per-run API budget.' : `Reached the $${runCapUsd} per-run API budget.`;
    case 'error_max_structured_output_retries':
      return "Couldn't produce a valid structured result.";
    default:
      return res.errors.join('; ') || res.text || 'Claude Code reported an error.';
  }
}

const summarize = (r: AgentResult) => {
  if (!('decision' in r)) return r.summary;
  const what =
    r.decision === 'accept'
      ? `Sized ${r.size?.toUpperCase()}`
      : r.decision === 'reject'
        ? 'Declined'
        : r.decision === 'blocked'
          ? `Waiting for ${joinRefs([
              ...(r.blocked_by ?? []).map((n) => `#${n}`),
              ...(r.raise_blockers?.length ? [`${r.raise_blockers.length} new ticket${r.raise_blockers.length === 1 ? '' : 's'}`] : []),
            ])}`
          : 'Asked questions';
  return `${what}: ${r.reason}`;
};

/** Copies the images an agent left in /work/media into the ticket's store. Problems are run warnings, never failures. */
async function copyBackMedia(ctx: Ctx, parsed: AgentResult) {
  const r = ctx.run;
  if (!r.volume || r.ticket_id === null) return;
  try {
    const archive = await ctx.env.readArchive({ image: ctx.image, volume: r.volume, path: '/work/media', labels: ctx.labels, maxBytes: 2 * MAX_TICKET });
    if (!archive) return;
    const captions = new Map<string, string>();
    for (const m of 'media' in parsed ? (parsed.media ?? []) : []) captions.set(m.path.split('/').pop()!, m.caption);
    collectAgentMedia(r.id, r.ticket_id, AGENT_INFO[r.agent].label, untar(archive), captions);
  } catch (err) {
    warn(r.id, `Workshop couldn't copy /work/media into the ticket's store: ${(err as Error).message}`);
  }
}

/** Reads a task run's ticket batch (/work/repo/.workshop-tickets) and stores it with its errors. Read problems are run warnings. */
async function copyBackBatch(ctx: Ctx) {
  const r = ctx.run;
  if (!r.volume || r.task_id === null) return;
  try {
    const archive = await ctx.env.readArchive({ image: ctx.image, volume: r.volume, path: `/work/repo/${BATCH_DIR}`, labels: ctx.labels, maxBytes: MAX_BATCH_BYTES });
    const batch = archive && readBatch(untar(archive));
    if (batch) saveBatch(r.id, batch);
  } catch (err) {
    if (/larger than/.test((err as Error).message)) saveBatch(r.id, { tickets: [], errors: [`The batch folder is larger than ${MAX_BATCH_BYTES / 1048576} MB`] });
    else warn(r.id, `Workshop couldn't read ${BATCH_DIR}: ${(err as Error).message}`);
  }
}

/** The claude step. Returns true when the run should go on to publishing. */
async function runAgent(ctx: Ctx): Promise<boolean> {
  const r = ctx.run;
  const agent = getAgent(r.agent);
  const name = AGENT_INFO[r.agent].label;
  const claude: ClaudeRun = {};
  let lastPublished = 0;
  let recorded = '';
  let recordedAt = 0;
  const recordUsage = () => {
    if (!claude.usage || r.billing !== 'subscription' || !r.model_connection_id) return;
    const reading = JSON.stringify(claude.usage);
    if (reading === recorded) return;
    recorded = reading;
    recordedAt = Date.now();
    recordProbe(r.model_connection_id, claude.usage.fiveHour, claude.usage.sevenDay);
  };
  type PauseFor = { kind: 'manual' | 'connection' | 'threshold' | 'throttle'; reason: string; resetsAt: number | null; heldLimit?: number };
  // Over its subscription's limits: judged on this run's own reading and the account's latest fresh one,
  // which other runs and probes keep current. Below the pause limit, the newest agents give way first (#260).
  const overThreshold = (): PauseFor | null => {
    if (r.billing !== 'subscription' || claude.result) return null;
    if (ctx.ticket?.bypass_limits) return null; // you let this ticket past your limits
    if (ctx.task && getTask(ctx.task.id)?.bypass_limits) return null; // or this task, maybe after it started
    const s = getSettings();
    const now = Date.now();
    const stored = r.model_connection_id ? allowanceOf(r.model_connection_id) : null;
    const over = (limits: Limits) => {
      const own = claude.usage ? thresholdBlock(claude.usage, limits, s, now) : null;
      if (own || !stored) return own;
      return stored.sampledAt && now - stored.sampledAt <= ALLOWANCE_MAX_AGE_MS ? thresholdBlock(stored, limits, s, now) : null;
    };
    const limits = stopLimits(stored?.limits ?? DEFAULT_LIMITS);
    // The weekly burndown line only holds launches: pausing a running agent for it would rebuild its prompt cache
    // each time the line catches up. The 5-hour pause limit and the weekly limit you set still pause it.
    const full = over(limits);
    if (full) return { kind: 'threshold', ...full };
    const auto = stored?.autoStart;
    if (!auto) return null;
    const crowded = over({ ...limits, fiveHour: giveWayLimit(limits.fiveHour, agentsAhead(r), auto.perAgent) });
    return crowded && { kind: 'throttle', reason: `${crowded.reason}, and older agents finish first`, resetsAt: crowded.resetsAt, heldLimit: auto.limit };
  };
  // Why the agent should stop at the next turn boundary, if it should. A pause you asked for wins, then a
  // paused subscription (the tick moves the run to another one).
  const wantPause = (): PauseFor | null => {
    if (claude.result) return null;
    if (getRun(r.id)?.pause_requested_at) return { kind: 'manual', reason: 'you paused it', resetsAt: null };
    const conn = r.billing === 'subscription' ? getConnection(r.model_connection_id) : undefined;
    if (conn?.paused) return { kind: 'connection', reason: `${conn.name} was paused`, resetsAt: null };
    return overThreshold();
  };
  // Set once Workshop stops the agent; the run then pauses instead of failing.
  let pausedFor = null as PauseFor | null;
  let grace: NodeJS.Timeout | undefined;
  const pause = (why: PauseFor) => {
    clearTimeout(grace);
    pausedFor = why;
    activity.set(r.id, `Pausing: ${why.reason}.`);
    publish('runs');
    const id = getRun(r.id)?.container_id;
    if (id) void ctx.env.kill(id).catch(() => {});
  };
  const startGrace = () => {
    grace = setTimeout(() => {
      grace = undefined;
      const still = wantPause(); // null once the result is in, usage is back under, or you said keep working
      if (still) pause(still);
    }, PAUSE_GRACE_MS);
  };
  pauseSignals.set(r.id, () => {
    if (pausedFor) return;
    const want = wantPause();
    if (want && claude.boundary) pause(want);
    else if (want && claude.openTools?.length && !grace) startGrace();
    // Otherwise the agent is mid-reply, and its next line decides.
  });
  // Set while this segment continues a session another subscription started, until its first turn boundary.
  let switched = r.switched_from !== null;
  let trailing: NodeJS.Timeout | undefined;
  // Stops the container once the result is in, nothing is running in the background, and the rest of the output has had time to flush.
  let lingering: NodeJS.Timeout | undefined;
  let lingeringFor = 0;
  // A new session records the limits it starts with; a re-attach keeps the ones it has.
  if (!(r.step === 'run' && r.container_id)) {
    setRun(r.id, { max_turns: agent.max_turns, timeout_min: agent.timeout_min });
    Object.assign(r, { max_turns: agent.max_turns, timeout_min: agent.timeout_min });
  }
  const maxTurns = r.max_turns ?? agent.max_turns;
  const timeoutMin = r.timeout_min ?? agent.timeout_min;
  const running = runContainer(
    ctx,
    'run',
    () => runSpec(ctx, agent),
    (text, replayed) => {
      const before = claude.activity;
      const hadResult = !!claude.result;
      const lastResult = claude.result;
      const hadSkills = !!claude.skills;
      const hadVersion = !!claude.claudeCodeVersion;
      readClaudeLine(claude, text);
      if (!hadVersion && claude.claudeCodeVersion) {
        setRun(r.id, { cc_version: claude.claudeCodeVersion });
        checkDrift(r.agent, r.model, claude.claudeCodeVersion);
      }
      if (!hadSkills && claude.skills && ctx.task) {
        for (const name of taskSkills(ctx.task)) if (!claude.skills.includes(name)) warn(r.id, `Claude Code didn't load the skill "${name}".`);
      }
      if (switched && claude.boundary) {
        switched = false;
        setRun(r.id, { switched_from: null });
      }
      // Every run reports current subscription usage: a free, fresh reading for the allowance gate and
      // the usage bars. Recorded whenever it changes, at most every 30 seconds.
      if (!replayed && Date.now() - recordedAt >= USAGE_RECORD_MS) recordUsage();
      // Stop only where a turn ends, so no tool is cut off half-way. Lines replayed after a re-attach are history.
      if (!replayed && !pausedFor && (claude.boundary || !grace)) {
        const want = wantPause();
        if (want && claude.boundary) pause(want);
        else if (want && claude.openTools?.length) startGrace();
        else if (!want && claude.boundary) {
          clearTimeout(grace);
          grace = undefined;
        }
      }
      if (claude.result && !hadResult) {
        // Say what the log says, the moment it says it: the container may take a while to exit.
        activity.set(r.id, claude.result.isError ? 'The agent stopped with an error.' : 'The agent finished.');
        clearTimeout(trailing);
        trailing = undefined;
        lastPublished = Date.now();
        publish('runs');
      } else if (claude.activity && claude.activity !== before) {
        activity.set(r.id, claude.activity);
        // Throttled, but never drop the latest change: a trailing publish catches up once the window ends.
        // Only the activity text changed, so only the views that show it refetch.
        const wait = lastPublished + 3000 - Date.now();
        if (wait <= 0) {
          lastPublished = Date.now();
          publish('activity');
        } else if (!trailing) {
          trailing = setTimeout(() => {
            trailing = undefined;
            lastPublished = Date.now();
            publish('activity');
          }, wait);
        }
      }
      // Once the result is in and nothing the agent started is still running, stop the container: `claude -p`
      // would otherwise wait on it. While a task is listed, a later result may replace this one, so wait longer,
      // counting from the last thing the agent said: a task that wakes it starts the wait again, and one that
      // never ends (a server left running) doesn't hold the slot.
      // Also after a re-attach: a container that never exited is still holding the slot. Once a new turn starts
      // after the result, wait for that turn's own result: stopping it mid-way would publish the stale one.
      if (claude.superseded) {
        clearTimeout(lingering);
        lingering = undefined;
      } else if (claude.result) {
        const wait = claude.backgroundTasks?.length ? RESULT_TASKS_GRACE_MS : RESULT_GRACE_MS;
        const spoke = claude.result !== lastResult || text.startsWith('{"type":"assistant"');
        if (lingering && (wait !== lingeringFor || (spoke && wait === RESULT_TASKS_GRACE_MS))) {
          clearTimeout(lingering);
          lingering = undefined;
        }
        lingeringFor = wait;
        lingering ??= setTimeout(() => {
          const id = getRun(r.id)?.container_id;
          if (!id) return;
          appendLog(r.id, {
            step: 'workshop',
            stream: 'stdout',
            text:
              wait === RESULT_TASKS_GRACE_MS
                ? 'Workshop stopped the container: the agent had returned its result, and a background command it left running never finished.'
                : 'Workshop stopped the container: the agent had returned its result, but Claude Code was still running.',
          });
          void ctx.env.kill(id).catch(() => {});
        }, wait);
      }
    },
    timeoutMin * 60_000,
  );
  const stopRenewing = keepGitHubAccess(ctx);
  // Record what the run reported even if the container failed.
  const state = await running.finally(() => {
    stopRenewing();
    clearTimeout(grace);
    clearTimeout(lingering);
    pauseSignals.delete(r.id);
    recordUsage();
  });
  clearTimeout(trailing);
  activity.delete(r.id);
  doing.delete(r.id);
  publish('runs');
  const res = claude.result;
  // A session that was killed or paused prints no result, so its usage comes from the responses counted on the way.
  addTurns(r.id, res?.turns ?? claude.ownResponses ?? 0);
  if (res) recordSpend(r, res);
  else if (claude.spent?.responses) recordSpend(r, { ...claude.spent, costUsd: estimateCost(r.model, claude.spent.inputTokens + claude.spent.outputTokens) });
  if (getRun(r.id)!.status !== 'running') return false; // stopped while it ran
  setRun(r.id, { exit_code: state.exitCode });

  if (claude.limit && r.model_connection_id) recordLimit(r.model_connection_id, claude.limit.resetsAt ?? Date.now() + 3600_000);
  if (pausedFor && res?.structured === undefined) {
    // Killed between turns, so the session resumes cleanly. A killed segment prints no result; its usage was
    // recorded above from the responses counted on the way (output and cost as estimates).
    setRun(r.id, { status: 'paused', step: 'run', container_id: null, resets_at: pausedFor.resetsAt, pause_reason: pausedFor.kind, held_start_limit: pausedFor.heldLimit ?? null, pause_requested_at: null, paused_at: Date.now() });
    if (ctx.ticket) await markRunning(ctx.ticket, false);
    return false;
  }
  // Docker sets the flag when the kernel kills any process in the container, such as a test run or a build the
  // agent started. An agent that went on to finish with a result did its work, so only a session without one failed.
  const finished = Boolean(res && !res.isError && res.structured !== undefined);
  if (state.oomKilled && finished) appendLog(r.id, { step: 'workshop', stream: 'stdout', text: 'A command the agent ran was killed for memory. The agent finished with a result, so the run goes on.' });
  if (state.oomKilled && !finished) {
    raiseAlert('warning', 'container-killed', `${ctx.what}: the ${name} agent ran out of memory on ${ctx.host.name}.`, `run:${r.id}`);
    const size = r.size ?? 'standard';
    throw new Error(`${OOM_ERROR} (limit ${limitsFor(ctx.host.cfg, size).memoryGb ?? '?'} GB per ${size} agent on ${ctx.host.name}).`);
  }
  if (hitUsageLimit(claude)) {
    setRun(r.id, { status: 'paused', step: 'run', container_id: null, resets_at: claude.limit?.resetsAt ?? Date.now() + 3600_000, pause_reason: 'limit', paused_at: Date.now() });
    if (ctx.ticket) await markRunning(ctx.ticket, false);
    return false;
  }
  if (switched && (!res || res.isError)) {
    // The session didn't get going on the subscription it moved to: start the stage again instead of failing.
    const to = getConnection(r.model_connection_id)?.name ?? 'the new subscription';
    await abortRun(r.id, ctx.ticket ? `Couldn't continue the session on ${to}, so Workshop starts this stage again.` : `Couldn't continue the session on ${to}, so Workshop stopped this agent. Start another agent from the task's page.`);
    return false;
  }
  if (claude.apiError === 'authentication_failed') {
    raiseAlert('error', 'claude-auth', 'Claude rejected the credentials Workshop used. For a subscription, run "claude setup-token" again and update the Claude connection.', `model:${r.model_connection_id}`);
  }
  if (!res) {
    if (state.timedOut) throw new LimitReached(`Stopped after the ${timeoutMin}-minute time limit.`);
    if (state.exitCode === 137 || state.exitCode === 143) {
      raiseAlert('warning', 'container-killed', `${ctx.what}: the ${name} container was killed on ${ctx.host.name} (exit ${state.exitCode}).`, `run:${r.id}`);
    }
    throw new Error(`Claude Code exited (code ${state.exitCode}) without a result. See the run log.`);
  }
  if (res.isError) throw new (res.subtype === 'error_max_turns' ? LimitReached : Error)(describeError(res, maxTurns, getConnection(r.model_connection_id)?.apiCaps.perRunUsd));
  const parsed = parseResult(r.agent, res.structured, r.agent === 'classifier' ? splitRule(ctx.ticket!, r.mode) : undefined);
  if (typeof parsed === 'string') throw new Error(`The agent's result was invalid: ${parsed}`);
  await copyBackMedia(ctx, parsed);
  await copyBackBatch(ctx);
  // Raised before publishing, so a run that then fails (or can't publish) still reports its environment problems.
  try {
    raiseHarnessProblems(ctx, parsed);
  } catch (err) {
    warn(r.id, `Workshop couldn't raise an alert for the harness problems: ${(err as Error).message}`);
  }
  setRun(r.id, { status: 'publishing', step: null, container_id: null, result: JSON.stringify(parsed), summary: summarize(parsed), pause_requested_at: null });
  return true;
}

/** What the publish step reports: the branch before and after the push, and commits ahead of base. */
interface Pushed {
  before?: string;
  after?: string;
  ahead?: number;
  /** Set when the branch moved and the agent's commits conflict: the branch they were saved on. */
  rescued?: string;
  /** An outside pull request: publish pushed nothing, because the branch moved or the work isn't one merge commit on the approved head. */
  refused?: 'moved' | 'shape';
  /** An outside pull request Workshop can't push to: the carry branch the merge commit went to. */
  carried?: string;
}

/**
 * Opens the pull request, or comments on the one under review, with the Implementation summary in
 * `handoff` and the code review's notes (first when `flagged`: severe problems remain).
 */
async function openOrUpdatePr(ctx: Ctx, t: TicketRow, handoff: Handoff, reviewNotes = '', flagged = false) {
  const repo = repoRef(ctx.repo);
  const vcs = vcsFor(ctx.repo);
  const branch = branchOf(t);
  const result = handoff.result;
  const tests = result.tests ? `\n\n**Tests:** ${result.tests}` : '';
  // Only a recorded PR means "update after review". One opened but never recorded (a retried request, a
  // restart) goes through openPullRequest, which takes it over.
  let number = t.pr_number;
  let url = t.pr_url;
  const shots = screenshotsLine(listMedia(t.id).filter((m) => m.run_id === handoff.runId), config.publicUrl, t.id);
  const screenshots = shots ? `\n\n${shots}` : '';
  const notes = reviewNotes ? `\n\n${reviewNotes}` : '';
  if (number) {
    // After a review, no new commits is a valid answer: the review may only ask to re-run the tests or
    // explain something, so the summary goes to the reviewer.
    const head = handoff.before === handoff.after ? 'Reviewed again with no code changes.' : 'Updated after review.';
    const work = `${result.summary}${tests}${screenshots}`;
    await vcs.commentOnPullRequest(repo, number, flagged ? `${head}${notes}\n\n${work}` : `${head}\n\n${work}${notes}`);
  } else {
    const size = parseLabels(labelsOf(t)).size;
    const design = shapeOf(t) === 'staged' && (size === 'm' || size === 'l' || size === 'xl') ? `\n\n**Design:** [\`${docPathOf(t)}\`](${vcs.fileUrl(repo, branch, docPathOf(t))})` : '';
    const work = `${result.summary}${tests}${screenshots}${design}`;
    const described = flagged && reviewNotes ? `${reviewNotes}\n\n${work}` : `${work}${notes}`;
    const body = `${described}\n\nCloses #${t.number}\n\n---\n_Opened by Workshop. Approve to merge it, or request changes and Workshop will work on them._`;
    const pr = await vcs.openPullRequest(repo, { branch, title: t.title, body });
    number = pr.number;
    url = pr.url;
  }
  run("UPDATE tickets SET pr_number = ?, pr_url = ?, pr_status = 'review' WHERE id = ?", number, url, t.id);
}

/**
 * What a publish has decided and done so far, stored on the run. A retry after a temporary GitHub failure
 * reuses the plan (the labels, rework and rescue it was made from may have changed since) and skips the
 * steps that finished, so nothing is posted twice.
 */
interface PublishState {
  plan: Plan;
  /** The ticket's labels the plan was made from. */
  labels: string[];
  pushed?: Pushed;
  done: string[];
  /** The prerequisite tickets the blockers step linked, for the comment of a retry. */
  prerequisites?: Prerequisite[];
}

/**
 * Whether this run may report work outside its ticket. Not the Classifier, which only sizes; and not on a ticket
 * that was itself opened this way, so noticed work can't keep spawning more.
 */
const mayRaise = (repo: RepoRow, t: TicketRow, agent: AgentName) => Boolean(repo.raise_tickets) && agent !== 'classifier' && !labelsOf(t).includes(label.raised);

/**
 * Whether this run may open prerequisite tickets its ticket waits for: the Classifier and `BLOCKING_AGENTS`, under the
 * same setting, and again not on a ticket that was itself raised, so prerequisites can't chain.
 */
const mayRaiseBlockers = (repo: RepoRow, t: TicketRow, agent: AgentName) =>
  Boolean(repo.raise_tickets) && (agent === 'classifier' || BLOCKING_AGENTS.includes(agent)) && !labelsOf(t).includes(label.raised);

/** Raises a warning for each environment problem the agent reported. Repeats of one stay a single alert until acknowledged. */
function raiseHarnessProblems(ctx: Ctx, result: AgentResult) {
  const problems = (result as WorkResult).harness_problems ?? [];
  for (const p of problems.slice(0, MAX_HARNESS_PROBLEMS)) {
    const detail = p.detail?.trim() ? ` ${p.detail.trim()}` : '';
    const message = `${AGENT_INFO[ctx.run.agent].label} agent on ${ctx.ticket ? `#${ctx.ticket.number}` : 'a task'} in ${ctx.repo.full_name} reported a ${p.kind} problem: ${p.what.trim()}.${detail}`;
    raiseAlert('warning', 'harness-problem', message, `${p.kind}:${p.what.trim().toLowerCase()}`);
  }
}

/**
 * Opens a ticket for each thing the agent noticed outside its ticket, and returns the ones this run opened.
 * Each is recorded as soon as it exists, so a publish retried after a GitHub failure doesn't open it twice; one
 * whose title an open ticket (or an earlier run on this ticket) already has is left out.
 */
async function raiseNoticed(ctx: Ctx, t: TicketRow, result: AgentResult): Promise<Raised[]> {
  const r = ctx.run;
  const noticed = (result as WorkResult).noticed ?? [];
  if (!noticed.length || !mayRaise(ctx.repo, t, r.agent)) return [];
  const source = sourceFor(ctx.repo);
  for (const n of noticed.slice(0, MAX_NOTICED)) {
    const title = n.title.trim().replace(/\s+/g, ' ').slice(0, MAX_RAISED_TITLE);
    const before = raisedOf(getTicket(t.id)!);
    const open = all<{ title: string }>("SELECT title FROM tickets WHERE repo_id = ? AND state = 'open'", t.repo_id);
    if ([...before, ...open].some((x) => sameTitle(x.title, title))) continue;
    const body = `${n.body.trim().slice(0, MAX_RAISED_BODY)}\n\n---\n_Workshop's ${AGENT_INFO[r.agent].label} agent noticed this while working on #${t.number}. It's outside that ticket, so nothing was changed for it there._`;
    const made = await source.createTicket(repoRef(ctx.repo), { title, body, labels: [label.raised] });
    storeCreated(ctx.repo, made, { title, body, labels: [label.raised] });
    run('UPDATE tickets SET raised = ? WHERE id = ?', JSON.stringify([...before, { number: made.number, url: made.url, title, runId: r.id, at: Date.now() }]), t.id);
    checkRaiseRate(ctx.repo);
  }
  // Prerequisites are listed on their own.
  return raisedOf(getTicket(t.id)!).filter((x) => x.runId === r.id && !x.blocker);
}

interface Prerequisite {
  number: number;
  title: string;
  /** An open ticket that already had this title, rather than one Workshop opened. */
  existing: boolean;
  /** Linked because it is similar to this proposed title, rather than the same. */
  instead?: string;
}

/**
 * Opens (or finds) a ticket for each prerequisite the agent says its ticket waits for. A prerequisite this ticket
 * already raised with the same title, in this run or an earlier one, is reused, so a retried publish or a stage
 * run again doesn't open it twice; so is an open ticket with the same title. Each new one is recorded as soon as it exists.
 */
async function raiseBlockers(ctx: Ctx, t: TicketRow, wanted: Noticed[], agent: AgentName): Promise<Prerequisite[]> {
  const r = ctx.run;
  // The setting as it is now: it may have been turned off since the run started.
  if (!mayRaiseBlockers(getRepo(ctx.repo.id) ?? ctx.repo, t, agent)) return [];
  const source = sourceFor(ctx.repo);
  const made: Prerequisite[] = [];
  for (const n of wanted.slice(0, MAX_NOTICED)) {
    const title = n.title.trim().replace(/\s+/g, ' ').slice(0, MAX_RAISED_TITLE);
    const before = raisedOf(getTicket(t.id)!);
    // A prerequisite first, else a ticket noticed earlier that may not be synced yet.
    const earlier = before.find((x) => x.blocker && sameTitle(x.title, title)) ?? before.find((x) => sameTitle(x.title, title));
    if (earlier) {
      made.push({ number: earlier.number, title: earlier.title, existing: false });
      continue;
    }
    const others = all<TicketRow>("SELECT * FROM tickets WHERE repo_id = ? AND state = 'open' AND id != ?", t.repo_id, t.id);
    const open = others.find((x) => sameTitle(x.title, title));
    if (open) {
      made.push({ number: open.number, title: open.title, existing: true });
      continue;
    }
    // A similar open prerequisite-type ticket (one agents raised, including any opened moments ago by another run), or
    // one raised here, is linked instead. Not one that waits for this ticket: that would be a cycle. Only local data: no GitHub requests.
    const self = refKey(`#${t.number}`, ctx.repo.full_name);
    const closed = new Set(all<{ number: number }>("SELECT number FROM tickets WHERE repo_id = ? AND state != 'open'", t.repo_id).map((x) => x.number));
    const candidates = [
      ...others
        .filter((o) => labelsOf(o).includes(label.raised) && isAllowedAuthor(o.author, ctx.repo) && !blockersOf(o).some((b) => refKey(b, ctx.repo.full_name) === self))
        .map((o) => ({ number: o.number, title: o.title, body: o.body })),
      ...before.filter((x) => x.number !== t.number && !closed.has(x.number)).map((x) => ({ number: x.number, title: x.title, body: '' })),
    ];
    const similar = bestMatch({ title, body: n.body }, candidates);
    if (similar) {
      const m = similar.match;
      appendLog(r.id, { step: 'workshop', stream: 'stdout', text: `Linked existing #${m.number} "${m.title}" instead of opening "${title}" (${score(similar.score)}).` });
      made.push({ number: m.number, title: m.title, existing: true, instead: title });
      continue;
    }
    const body = `${n.body.trim().slice(0, MAX_RAISED_BODY)}\n\n---\n_Workshop's ${AGENT_INFO[agent].label} agent raised this as a prerequisite of #${t.number}, which waits until this ticket is closed._`;
    const labels = [label.raised, ...(labelsOf(t).includes(label.nominated) ? [label.nominated] : [])];
    const ticket = await source.createTicket(repoRef(ctx.repo), { title, body, labels });
    storeCreated(ctx.repo, ticket, { title, body, labels });
    run('UPDATE tickets SET raised = ? WHERE id = ?', JSON.stringify([...before, { number: ticket.number, url: ticket.url, title, runId: r.id, blocker: true, at: Date.now() }]), t.id);
    checkRaiseRate(ctx.repo);
    made.push({ number: ticket.number, title, existing: false });
  }
  return made.filter((m, i) => m.number !== t.number && made.findIndex((x) => x.number === m.number) === i);
}

const blockersLine = (made: Prerequisite[]) =>
  made.length
    ? `Prerequisite tickets this one waits for:\n${made
        .map((m) => `- #${m.number} ${m.title}${m.instead ? ` (linked existing #${m.number} instead of opening a new ticket for "${m.instead}")` : m.existing ? ' (already open)' : ''}`)
        .join('\n')}`
    : '';

const raisedLine = (raised: Raised[]) =>
  raised.length ? `Noticed outside this ticket, and opened as ${raised.length === 1 ? 'its own ticket' : 'their own tickets'}:\n${raised.map((x) => `- #${x.number} ${x.title}`).join('\n')}` : '';

const MAX_PART_TITLE = 200;
const MAX_PART_BODY = 20_000;

/**
 * Opens the smaller tickets a large one is broken into, and links the ones that wait for another. Each ticket is
 * recorded as soon as it exists, so a retry after a failure opens only the ones still missing.
 */
async function openParts(ctx: Ctx, t: TicketRow, parts: Part[]) {
  const source = sourceFor(ctx.repo);
  const repo = repoRef(ctx.repo);
  const labels = labelsOf(t).includes(label.nominated) ? [label.nominated] : [];
  for (const [index, p] of parts.entries()) {
    const done = partsOf(getTicket(t.id)!);
    if (done.some((d) => d.index === index)) continue;
    const title = p.title.trim().replace(/\s+/g, ' ').slice(0, MAX_PART_TITLE);
    const body = `${p.body.trim().slice(0, MAX_PART_BODY)}\n\n---\n_Part ${index + 1} of ${parts.length} of #${t.number}, which Workshop broke into smaller tickets._`;
    const made = await source.createTicket(repo, { title, body, labels });
    run('UPDATE tickets SET parts = ? WHERE id = ?', JSON.stringify([...done, { index, number: made.number, url: made.url, title }]), t.id);
  }
  const opened = partsOf(getTicket(t.id)!);
  for (const [index, p] of parts.entries()) {
    const part = opened.find((d) => d.index === index)!;
    for (const n of p.after ?? []) {
      const first = opened.find((d) => d.index === n - 1);
      if (first) await source.addBlocker(repo, part.number, first.number);
    }
  }
}

async function publishRun(ctx: Ctx) {
  const r = ctx.run;
  const t = getTicket(r.ticket_id!)!;
  ctx.ticket = t;
  const repo = repoRef(ctx.repo);
  const vcs = vcsFor(ctx.repo);
  const branch = branchOf(t);
  const docPath = docPathOf(t);
  const result = JSON.parse(r.result!) as AgentResult;
  const rework = reworkOf(t);
  let saved = r.publish_state ? (JSON.parse(r.publish_state) as PublishState) : null;
  if (!saved) {
    const current = labelsOf(t);
    const planned = planTransition(
      {
        agent: r.agent,
        mode: r.mode,
        labels: current,
        state: parseLabels(current),
        author: t.author,
        docPath,
        docUrl: vcs.fileUrl(repo, branch, docPath),
        rescue: rescueOf(t) ?? undefined,
        rework,
        handoffRunId: handoffOf(t)?.runId,
        mergeWithoutReview: Boolean(ctx.repo.merge_without_review),
        pushToDefault: Boolean(ctx.repo.push_to_default),
        hasPr: t.pr_number !== null,
        shape: r.agent === 'classifier' && r.mode === 'normal' ? ctx.repo.pipeline_shape : shapeOf(t),
        reworkOn: ctx.repo.rework_on,
        designAdversary: ctx.repo.design_adversary,
        raiseTickets: Boolean(ctx.repo.raise_tickets),
      },
      result,
    );
    if (planned.failure) throw new Error(planned.failure);
    saved = { plan: planned, labels: current, done: [] };
    setRun(r.id, { publish_state: JSON.stringify(saved) });
  }
  const state = saved;
  const { plan, labels } = state;
  /** Runs one side effect unless an earlier attempt of this publish finished it. */
  const step = async (name: string, fn: () => Promise<unknown>) => {
    if (state.done.includes(name)) return;
    await fn();
    state.done.push(name);
    setRun(r.id, { publish_state: JSON.stringify(state) });
  };

  let pushed: Pushed = state.pushed ?? {};
  if (plan.publish) {
    // A retry after a GitHub failure doesn't push again: the exit code is then the one stored with the report.
    let exitCode = pushed.rescued ? 3 : 0;
    if (!state.pushed) {
      const container = await runContainer(ctx, 'publish', () => publishSpec(ctx), (text) => {
        try {
          pushed = JSON.parse(text);
        } catch {
          // git's own output
        }
      });
      exitCode = container.exitCode;
      if (pushed.refused === 'moved') throw new Error(`\`${branch}\` changed on GitHub while the Merge agent was working. Workshop didn't push, because the new commits aren't approved.`);
      if (pushed.refused === 'shape') throw new Error("The Merge agent's work isn't a single merge commit on the approved head, so Workshop didn't push it to someone else's pull request.");
      if (exitCode === 0 || pushed.rescued) {
        state.pushed = pushed;
        setRun(r.id, { publish_state: JSON.stringify(state) });
        // How the ticket's branch differs from the default branch after this push, for the Runs page. Against the
        // default branch rather than the push's own range, so merging the default branch in doesn't count as the
        // agent's work. Never worth failing a publish over.
        if (exitCode === 0 && pushed.after && pushed.after !== pushed.before) {
          await vcs.diffStats?.(repo, ctx.repo.default_branch, pushed.after).then((diff) => setDiff(r.id, diff), (err) => warn(r.id, `Workshop couldn't count what this run changed: ${(err as Error).message}`));
        }
      }
    }
    if (exitCode !== 0 && pushed.rescued) {
      const reconciling = parseLabels(labels).stage === 'reconcile';
      const stored = rescueOf(t);
      if (!reconciling) {
        // The work is safe: hand it to the Merge agent instead of failing the run.
        const rescue: Rescue = { branch: pushed.rescued, runId: r.id, agent: r.agent, mode: r.mode, result: result as WorkResult };
        run('UPDATE tickets SET rescue = ? WHERE id = ?', JSON.stringify(rescue), t.id);
        const move = moveTo(labels, 'reconcile');
        await step('labels', () => editLabels(t, move.add, [...move.remove, label.running]));
        await step('comment', () =>
          sourceFor(ctx.repo).comment(
            repo,
            t.number,
            `\`${branch}\` changed on GitHub while the ${AGENT_INFO[r.agent].label} agent was working, and its commits conflict with the new ones. Workshop saved the agent's work on \`${pushed.rescued}\`. The Merge agent will merge it into \`${branch}\` next.`,
          ),
        );
        setRun(r.id, {
          status: 'succeeded',
          step: null,
          container_id: null,
          ended_at: Date.now(),
          error: null,
          publish_retry_at: null,
          summary: `Work saved on ${pushed.rescued}; the Merge agent reconciles it next.`,
        });
        if (r.volume) await ctx.env.removeVolume(r.volume).then(() => setRun(r.id, { volume: null }), () => {});
        return;
      }
      if (stored) run('UPDATE tickets SET rescue = ? WHERE id = ?', JSON.stringify({ ...stored, branch: pushed.rescued }), t.id);
      await sourceFor(ctx.repo).comment(
        repo,
        t.number,
        `\`${branch}\` changed on GitHub again while the Merge agent was working, and its commits conflict with the new ones. Workshop saved the agent's work on \`${pushed.rescued}\` and will try again from the current branch.`,
      );
      throw new Error(`Couldn't push ${branch}: it changed on GitHub and the agent's commits conflict with it. The work is saved on ${pushed.rescued}.`);
    }
    if (exitCode !== 0) throw new Error(`Pushing ${branch} failed (exit ${exitCode}). See the run log.`);
    // Workshop's own merge commit on top of the approved commit is approved too; a contributor's push never moves it.
    if (t.kind === 'pr' && pushed.before && pushed.after && !pushed.carried) run('UPDATE tickets SET approved_sha = ? WHERE id = ? AND approved_sha = ?', pushed.after, t.id, pushed.before);
  }
  if (pushed.carried) {
    const carried = pushed.carried;
    await step('carry', async () => {
      const pr = await vcsFor(ctx.repo).openPullRequest(repo, {
        branch: carried,
        title: `${t.title} (carries #${t.number})`,
        body: `Carries #${t.number} by @${t.author}, with its conflicts with \`${ctx.repo.default_branch}\` resolved by Workshop's Merge agent.\n\nWorkshop merges this with a merge commit, so #${t.number}'s commits land as they are and GitHub can mark it merged. Don't push to this branch: Workshop rebuilds it from the approved commit.`,
      });
      const stored: Carry = { branch: carried, sha: pushed.after!, pr: pr.number, url: pr.url };
      run('UPDATE tickets SET carry = ? WHERE id = ?', JSON.stringify(stored), t.id);
    });
  }
  if (plan.handOff) {
    await step('handoff', async () => {
      // A new pull request needs commits on the branch. (Judging it by "ahead" also covers a restart between
      // pushing and recording the handoff, when nothing is new.)
      if (!t.pr_number && !pushed.ahead) throw new Error(`The ${AGENT_INFO[r.agent].label} agent finished without committing any changes.`);
      // When reconciling, the pull request describes the interrupted run's work, not the merge.
      const rescued = plan.clearRescue ? rescueOf(t) : null;
      // A rework compares against where its review round started, so one with no new commits still counts as an update.
      const earlier = rework ? handoffOf(t) : null;
      const handoff: Handoff = {
        runId: rescued ? rescued.runId : r.id,
        result: rescued ? rescued.result : (result as WorkResult),
        before: earlier ? earlier.before : pushed.before,
        after: pushed.after,
      };
      run('UPDATE tickets SET handoff = ? WHERE id = ?', JSON.stringify(handoff), t.id);
    });
  }
  let made: Prerequisite[] = [];
  if (plan.addBlockers || plan.raiseBlockers) {
    const by = plan.raisedBy ?? r.agent;
    const name = AGENT_INFO[by].label;
    // Safe to repeat: tickets already raised are reused. Outside the step, because the comment lists them; once
    // linked they're kept with the publish, so a retry lists the same ones even if the setting changed since.
    made = state.prerequisites ?? (plan.raiseBlockers ? await raiseBlockers(ctx, t, plan.raiseBlockers, by) : []);
    const numbers = plan.addBlockers ?? [];
    await step('blockers', async () => {
      if (plan.raiseBlockers && !made.length && !numbers.length) {
        throw new Error(`The ${name} agent asked Workshop to open prerequisite tickets, but this repository doesn't let agents open tickets (or this ticket was itself raised by an agent).`);
      }
      const wanted = [...new Set([...numbers, ...made.map((m) => m.number)])].filter((n) => n !== t.number);
      // Linking a ticket that already waits for this one would leave both waiting for ever.
      const self = refKey(`#${t.number}`, ctx.repo.full_name);
      const waiting = new Set(
        all<TicketRow>("SELECT * FROM tickets WHERE repo_id = ? AND id != ?", t.repo_id, t.id)
          .filter((o) => blockersOf(o).some((b) => refKey(b, ctx.repo.full_name) === self))
          .map((o) => o.number),
      );
      const source = sourceFor(ctx.repo);
      const links = [];
      const cycles = wanted.filter((n) => waiting.has(n));
      for (const n of cycles) warn(r.id, `#${n} already waits for this ticket, so Workshop didn't link it as a blocker.`);
      for (const n of wanted.filter((n) => !waiting.has(n))) links.push(await source.addBlocker(repo, t.number, n));
      const open = links.filter((l) => l.state === 'open');
      const refs = (ns: number[]) => joinRefs(ns.map((n) => `#${n}`));
      // Nothing open would hold nothing, and the agent would run again straight away.
      if (!open.length && !links.length && cycles.length) {
        throw new Error(`The ${name} agent said this ticket waits for ${refs(cycles)}, but ${cycles.length === 1 ? 'that ticket already waits' : 'those tickets already wait'} for this one.`);
      }
      if (!open.length) throw new Error(`The ${name} agent said this ticket waits for ${refs(wanted)}, but none of those is an open issue in ${ctx.repo.full_name}.`);
      setBlockers(t, open.map((l) => linkRef(l, ctx.repo)));
      addLinks(t, links);
      state.prerequisites = made;
    });
  }
  let partsLine = '';
  if (plan.split) {
    const parts = plan.split;
    await step('split', () => openParts(ctx, t, parts));
    const opened = partsOf(getTicket(t.id)!);
    partsLine = `${opened.map((p) => `- [ ] #${p.number}`).join('\n')}\n\nWorkshop works on those and leaves this ticket alone, then closes it when they are all closed.`;
  }
  if (plan.createBranch) {
    await step('branch', async () => {
      await vcs.createBranch(repo, branch, { number: t.number, nodeId: t.node_id ?? undefined });
      run('UPDATE tickets SET branch = ? WHERE id = ?', branch, t.id);
    });
  }
  // A ticket keeps the shape it was classified with. The plan carries it: the repository's for a new ticket, the ticket's own (staged when none) for requested changes.
  const shape = plan.shape;
  if (shape) await step('shape', async () => run('UPDATE tickets SET pipeline_shape = ? WHERE id = ?', shape, t.id));
  if (plan.ui !== undefined) run('UPDATE tickets SET ui = ? WHERE id = ?', Number(plan.ui), t.id);
  if (plan.deleteMedia) deleteMedia(t.id);
  if (plan.openPr) {
    // Without a handoff (the ticket was moved to code review by hand), the reviewer's summary describes the work.
    await step('pr', () => openOrUpdatePr(ctx, t, handoffOf(t) ?? { runId: r.id, result: result as WorkResult }, plan.reviewNotes, plan.flagged));
    await step('review', () => vcs.requestReview(repo, getTicket(t.id)!.pr_number!, t.author));
  }
  // A rework is stored before the label edit, and cleared only once everything else is done. A retry after a
  // partial failure sends the ticket back again (planReview doesn't count a rework with no new handoff), and
  // an exhausted one opens the pull request rather than sending it back.
  if (plan.rework) run('UPDATE tickets SET rework = ? WHERE id = ?', JSON.stringify(plan.rework), t.id);
  // Raised once the work is pushed to the default branch, when the commit they name exists. A newer review replaces them.
  if (plan.followUps !== undefined) {
    const followUps: FollowUps | null = plan.followUps?.length ? { runId: r.id, findings: plan.followUps } : null;
    run('UPDATE tickets SET follow_ups = ? WHERE id = ?', followUps && JSON.stringify(followUps), t.id);
  }
  if (plan.deleteBranch) await vcs.deleteBranch(repo, plan.deleteBranch).catch((err) => warn(r.id, `Workshop couldn't delete ${plan.deleteBranch}: ${(err as Error).message}`));
  if (plan.clearRescue) run('UPDATE tickets SET rescue = NULL WHERE id = ?', t.id);
  const raised = await raiseNoticed(ctx, t, result);
  await step('labels', () => editLabels(t, plan.add, [...plan.remove, label.running]));
  const comment = [plan.comment, partsLine, blockersLine(made), raisedLine(raised)].filter(Boolean).join('\n\n');
  if (comment) await step('comment', () => sourceFor(ctx.repo).comment(repo, t.number, comment));
  // The handoff goes last too, so a retry after a partial failure still has the Implementation summary.
  run(`UPDATE tickets SET failures = 0${plan.rework === null ? ', rework = NULL' : ''}${plan.openPr || plan.noPr ? ', handoff = NULL' : ''} WHERE id = ?`, t.id);
  setRun(r.id, { status: 'succeeded', step: null, container_id: null, ended_at: Date.now(), error: null, publish_retry_at: null });
  if (r.volume) await ctx.env.removeVolume(r.volume).then(() => setRun(r.id, { volume: null }), () => {});
  if (plan.merge) {
    // The conflict is resolved, so the next merge pass checks the pull request again even if this check fails.
    if (r.agent === 'merge') run("UPDATE tickets SET pr_status = NULL WHERE id = ? AND pr_status = 'conflict'", t.id);
    // The scheduler retries merges every tick, so a failure here isn't a failed run.
    await advanceMerge(getTicket(t.id)!).catch((err) => console.warn(`[merge] ${err.message}`));
  }
}

/**
 * A task run's publish: pushes the task's branch if it has commits, then opens or updates its pull request when the task asks
 * for one, with no ticket updates (the Code reviewer pushes nothing). The agent's outcome decides the status: `failed` pushes too, then ends the run failed.
 */
async function publishTask(ctx: Ctx) {
  const r = ctx.run;
  const branch = branchFor(ctx);
  const result = JSON.parse(r.result!) as WorkResult;
  const saved = r.publish_state ? (JSON.parse(r.publish_state) as { pushed?: Pushed; pr?: boolean }) : {};
  let pushed: Pushed = saved.pushed ?? {};
  if (!saved.pushed && publishes(r.agent)) {
    const container = await runContainer(
      ctx,
      'publish',
      async () => {
        const spec = await publishSpec(ctx);
        return { ...spec, env: { ...spec.env, SKIP_EMPTY: '1' } };
      },
      (text) => {
        try {
          pushed = JSON.parse(text);
        } catch {
          // git's own output
        }
      },
    );
    if (container.exitCode !== 0) throw new Error(`Pushing ${branch} failed (exit ${container.exitCode}). See the run log.`);
    if (pushed.after && !pushed.ahead) {
      // An older agent image ignores SKIP_EMPTY and pushes a branch with nothing on it.
      await vcsFor(ctx.repo)
        .deleteBranch(repoRef(ctx.repo), branch)
        .catch((err) => warn(r.id, `Workshop couldn't delete ${branch}, which has no new commits: ${(err as Error).message}`));
    }
    if (pushed.ahead) run('UPDATE tasks SET pushed = 1 WHERE id = ?', ctx.task!.id);
    // How the branch differs from the default branch after this push, for the Runs page. Never worth failing a publish over.
    if (pushed.ahead && pushed.after && pushed.after !== pushed.before) {
      await vcsFor(ctx.repo)
        .diffStats?.(repoRef(ctx.repo), ctx.repo.default_branch, pushed.after)
        .then((diff) => setDiff(r.id, diff), (err) => warn(r.id, `Workshop couldn't count what this run changed: ${(err as Error).message}`));
    }
    setRun(r.id, { publish_state: JSON.stringify({ pushed }) });
  }
  if (!saved.pr && ctx.task!.open_pr && pushed.ahead && pushed.after && pushed.after !== pushed.before) {
    try {
      await openTaskPullRequest(ctx, result);
      setRun(r.id, { publish_state: JSON.stringify({ pushed, pr: true }) });
    } catch (err) {
      if (isTransient(err)) throw err;
      warn(r.id, `Workshop couldn't open the pull request for ${branch}: ${(err as Error).message}`);
    }
  }
  const failed = result.outcome === 'failed';
  setRun(r.id, { status: failed ? 'failed' : 'succeeded', step: null, container_id: null, ended_at: Date.now(), error: failed ? result.summary : null, publish_retry_at: null });
  touchTask(r.task_id);
  if (r.volume) await ctx.env.removeVolume(r.volume).then(() => setRun(r.id, { volume: null }), () => {});
}

/** Opens the task's pull request, or updates the body of the one it opened. A closed or merged one is replaced. */
async function openTaskPullRequest(ctx: Ctx, result: WorkResult) {
  const task = getTask(ctx.task!.id)!;
  const vcs = vcsFor(ctx.repo);
  const ref = repoRef(ctx.repo);
  const body = taskPrBody(task, result, config.publicUrl);
  if (task.pr_number && (await vcs.pullRequestState(ref, task.pr_number, [])).state === 'open') {
    await vcs.updatePullRequest(ref, task.pr_number, body);
  } else {
    const pr = await vcs.openPullRequest(ref, { branch: task.branch, title: task.title, body });
    run('UPDATE tasks SET pr_number = ?, pr_url = ? WHERE id = ?', pr.number, pr.url, task.id);
  }
  touchTask(task.id);
}

export async function drive(runId: string) {
  if (driving.has(runId)) return;
  driving.add(runId);
  let lost = false;
  try {
    const r = getRun(runId);
    if (!r || !ACTIVE_STATUSES.includes(r.status) || r.status === 'paused' || r.status === 'queued') return;
    clearAlert('run-detached', `run:${runId}`);
    const ctx = context(r);
    if (r.status === 'starting') {
      if (ctx.ticket) await markRunning(ctx.ticket, true);
      if (!r.image) {
        ctx.image = await chooseImage(ctx);
        setRun(runId, { image: ctx.image });
        ctx.run.image = ctx.image;
        if (getRun(runId)!.status !== 'starting') return; // stopped during a build
      }
      if (!r.container_id) {
        await ctx.env.createVolume(r.volume!, ctx.labels);
      }
      const state = await runContainer(ctx, 'prepare', () => prepareSpec(ctx));
      if (getRun(runId)!.status !== 'starting') return; // stopped meanwhile
      if (state.exitCode !== 0) {
        // No network in the container is the host's problem, not the ticket's.
        const problem = hostNetworkProblem(readLog(runId).filter((e) => e.step === 'prepare').map((e) => e.text));
        if (problem) throw new HostNetworkProblem(problem);
        throw new Error(`Preparing the repository failed (exit ${state.exitCode}). See the run log.`);
      }
      setRun(runId, { status: 'running', step: null, container_id: null });
      Object.assign(ctx.run, { status: 'running', step: null, container_id: null });
    }
    while (ctx.run.status === 'running') {
      try {
        if (!(await runAgent(ctx))) return;
        break;
      } catch (err) {
        if (!(err instanceof LimitReached) || !continueAfterLimit(ctx, err.message)) throw err;
      }
    }
    const latest = getRun(runId)!;
    if (latest.status === 'publishing') {
      ctx.run = latest;
      try {
        await (ctx.ticket ? publishRun(ctx) : publishTask(ctx));
      } catch (err) {
        if (err instanceof HostUnreachable || !isTransient(err)) throw err;
        await deferPublish(getRun(runId)!, err);
      }
    }
  } catch (err) {
    if (err instanceof HostUnreachable) {
      // The run still holds its slot, and kicking here would only re-attach to the unreachable host again.
      lost = true;
      raiseAlert('warning', 'run-detached', `${err.message} The agent may still be working; Workshop reconnects when the host is back.`, `run:${runId}`);
      return;
    }
    if (err instanceof HostNetworkProblem) {
      const host = getConnection(getRun(runId)?.environment_id);
      if (host) networkDown(host, err.reason);
      await fail(runId, `Preparing the repository failed because the agent host${host ? ` ${host.name}` : ''} has no network (${err.reason}). This doesn't count as a failed attempt at the ticket.`, false, false);
      return;
    }
    console.error(`[run ${runId}]`, err);
    await fail(runId, errorText(err), err instanceof LimitReached);
  } finally {
    driving.delete(runId);
    if (!lost) settled();
  }
}

/**
 * A ticket run reached its turn or time limit: its session and workspace are still on the volume, so it continues
 * from there with fresh limits. Returns false when that doesn't apply (a Classifier or task run, a stopped run, or the cap).
 */
function continueAfterLimit(ctx: Ctx, message: string): boolean {
  const r = getRun(ctx.run.id);
  if (!r || !ctx.ticket || r.agent === 'classifier' || r.status !== 'running' || r.continuations >= MAX_CONTINUATIONS) return false;
  const n = r.continuations + 1;
  setRun(r.id, { step: 'run', container_id: null, continuations: n, resumes: r.resumes + 1 });
  appendLog(r.id, { step: 'workshop', stream: 'stdout', text: `${message} Workshop continues the session from where it stopped (continuation ${n} of ${MAX_CONTINUATIONS}).` });
  ctx.run = getRun(r.id)!;
  ctx.continued = message;
  return true;
}

function errorText(err: unknown): string {
  // Octokit uses the response body as the message, so a 5xx with an empty body has none.
  const { message, status } = err as Error & { status?: number };
  return message || (status ? `GitHub answered HTTP ${status} with no message.` : String(err));
}

/**
 * GitHub failed temporarily while publishing: keeps the run publishing and lets the tick try again later,
 * without counting a failure or running the agent again. After `PUBLISH_GIVE_UP_MS` it fails the run.
 */
async function deferPublish(r: RunRow, err: unknown) {
  const now = Date.now();
  const since = r.publish_failing_since ?? now;
  const detail = errorText(err);
  if (now - since >= PUBLISH_GIVE_UP_MS) {
    const t = r.ticket_id === null ? null : getTicket(r.ticket_id);
    const repo = getRepo(r.repo_id)!;
    raiseAlert(
      'error',
      'publish-failed',
      `${t ? `${repo.full_name}#${t.number}` : `Task ${r.task_id} in ${repo.full_name}`}: Workshop couldn't publish the ${AGENT_INFO[r.agent].label} agent's work because GitHub kept failing for 6 hours. Last error: ${detail}`,
      `run:${r.id}`,
    );
    await fail(r.id, `GitHub kept failing for 6 hours, so Workshop stopped trying to publish. Last error: ${detail}`);
    return;
  }
  const minutes = publishRetryMinutes(r.publish_retries);
  // At a rate limit, try again just after GitHub says it resets, not on the usual schedule.
  const resets = isRateLimited(err) ? vcsFor(getRepo(r.repo_id)!).rateLimitedUntil?.() : null;
  const at = resets ? resets + 30_000 : now + minutes * 60_000;
  const when = resets ? `after GitHub's rate limit resets at ${formatTime(at, getSettings().timezone, now)}` : `in ${minutes} minute${minutes === 1 ? '' : 's'}`;
  const text = `GitHub didn't answer (${detail}). Workshop tries publishing again ${when}.`;
  setRun(r.id, { error: text, step: null, container_id: null, publish_retries: r.publish_retries + 1, publish_retry_at: at, publish_failing_since: since });
  appendLog(r.id, { step: 'workshop', stream: 'stdout', text });
}

export function launch(p: {
  /** Exactly one of ticketId and taskId is set. */
  ticketId: number | null;
  taskId?: number | null;
  repoId: number;
  /** A task run's instructions. */
  prompt?: string | null;
  browser?: boolean;
  agent: AgentName;
  mode: 'normal' | 'delta';
  attempt: number;
  environmentId: number;
  /** The container size, which picks the host's limits and the slot the run holds. Standard when left out. */
  size?: AgentSize;
  /** The host pool it holds: its size's own when left out, or a larger one it borrows. */
  slot?: AgentSize;
  modelConnectionId: number;
  model: string;
  /** The model a task run was told to use, kept as chosen (null: the agent's own). */
  modelChoice?: string | null;
  billing: Billing;
}): string | null {
  const id = crypto.randomUUID();
  try {
    run(
      `INSERT INTO runs (id, ticket_id, task_id, repo_id, prompt, browser, agent, mode, attempt, environment_id, size, slot, model_connection_id, model, model_choice, billing, status, volume, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?)`,
      id,
      p.ticketId,
      p.taskId ?? null,
      p.repoId,
      p.prompt ?? null,
      Number(p.browser ?? false),
      p.agent,
      p.mode,
      p.attempt,
      p.environmentId,
      p.size ?? 'standard',
      p.slot ?? null,
      p.modelConnectionId,
      p.model,
      p.modelChoice ?? null,
      p.billing,
      `workshop-run-${id}`,
      Date.now(),
    );
  } catch (err) {
    if (String(err).includes('UNIQUE')) return null; // another agent already has this ticket or task
    throw err;
  }
  started(id, p.ticketId, p.taskId ?? null);
  return id;
}

/** What follows a run row that is ready to drive: tell browsers, touch the task, drive it. */
function started(id: string, ticketId: number | null, taskId: number | null) {
  publish('runs');
  if (ticketId !== null) publish('tickets');
  touchTask(taskId);
  void drive(id);
}

/**
 * Stores a task run that can't start yet (no free host slot, or a limit that resets). It holds no host, and the
 * allocation pass starts it with startQueued. Null when the task already has an active or queued run.
 */
export function queueRun(p: {
  taskId: number;
  repoId: number;
  prompt: string | null;
  browser: boolean;
  agent: AgentName;
  size: AgentSize;
  model: string;
  modelChoice?: string | null;
  billing: Billing;
  reason: string;
}): string | null {
  const id = crypto.randomUUID();
  try {
    run(
      `INSERT INTO runs (id, ticket_id, task_id, repo_id, prompt, browser, agent, mode, attempt, size, model, model_choice, billing, status, queue_reason, started_at)
       VALUES (?, NULL, ?, ?, ?, ?, ?, 'normal', 1, ?, ?, ?, ?, 'queued', ?, ?)`,
      id,
      p.taskId,
      p.repoId,
      p.prompt,
      Number(p.browser),
      p.agent,
      p.size,
      p.model,
      p.modelChoice ?? null,
      p.billing,
      p.reason,
      Date.now(),
    );
  } catch (err) {
    if (String(err).includes('UNIQUE')) return null;
    throw err;
  }
  publish('runs');
  touchTask(p.taskId);
  return id;
}

/** Starts a queued run on the host and connection chosen now. False when it was cancelled meanwhile. */
export function startQueued(runId: string, p: { environmentId: number; size: AgentSize; slot: AgentSize; modelConnectionId: number; model: string; billing: Billing }): boolean {
  const { changes } = run(
    "UPDATE runs SET status = 'starting', environment_id = ?, size = ?, slot = ?, model_connection_id = ?, model = ?, billing = ?, volume = ?, queue_reason = NULL, started_at = ? WHERE id = ? AND status = 'queued'",
    p.environmentId,
    p.size,
    p.slot,
    p.modelConnectionId,
    p.model,
    p.billing,
    `workshop-run-${runId}`,
    Date.now(),
    runId,
  );
  if (!changes) return false;
  appendLog(runId, { step: 'workshop', stream: 'stdout', text: 'Started after waiting in the queue.' });
  started(runId, null, getRun(runId)!.task_id);
  return true;
}

/**
 * Continues a paused run (usage limit, its subscription's limits, older agents going first, by hand or a paused subscription) in the same Claude session
 * on the same host, with the credentials of the connection it's on now (another subscription, after a move).
 */
export function resume(runId: string, slot?: AgentSize) {
  const r = getRun(runId);
  if (r?.status !== 'paused') return;
  const pausedMs = r.paused_ms + (r.paused_at === null ? 0 : Date.now() - r.paused_at);
  setRun(runId, { status: 'running', step: 'run', container_id: null, resets_at: null, pause_reason: null, held_start_limit: null, pause_requested_at: null, paused_at: null, paused_ms: pausedMs, resumes: r.resumes + 1, ...(slot && { slot }) });
  void drive(runId);
}

/**
 * Asks a run to pause by hand. A starting or running agent stops at its next turn boundary; a run
 * already paused for usage stays paused after the limit resets. Either way it waits for you to resume it.
 */
export function requestPause(runId: string) {
  const r = getRun(runId);
  check(r, 'Run not found.', 404);
  check(r.status !== 'queued', "This agent hasn't started yet. Cancel it instead.", 409);
  check(r.status !== 'publishing', "The agent has finished and is publishing its work, so it can't be paused.", 409);
  check(ACTIVE_STATUSES.includes(r.status), 'This run has already ended.', 409);
  if (r.status === 'paused') {
    if (r.pause_reason === 'manual') return;
    setRun(runId, { pause_reason: 'manual' });
    appendLog(runId, { step: 'workshop', stream: 'stdout', text: 'Kept paused from Workshop. It waits for you to resume it, even after the usage limit resets.' });
    return;
  }
  if (r.pause_requested_at) return;
  setRun(runId, { pause_requested_at: Date.now() });
  appendLog(runId, { step: 'workshop', stream: 'stdout', text: 'Pause requested from Workshop. The agent stops after its current step.' });
  pauseSignals.get(runId)?.();
}

/**
 * A subscription was just paused: its running agents stop at their next turn boundary (at once if they're
 * between turns), and the tick moves them to another subscription.
 */
export function connectionPaused(connectionId: number) {
  const name = getConnection(connectionId)?.name ?? 'The Claude connection';
  for (const r of all<RunRow>("SELECT * FROM runs WHERE status IN ('starting', 'running') AND billing = 'subscription' AND model_connection_id = ?", connectionId)) {
    appendLog(r.id, { step: 'workshop', stream: 'stdout', text: `${name} was paused. The agent moves to another Claude subscription after its current step.` });
    pauseSignals.get(r.id)?.();
  }
}

/** Moves a paused run to another Claude subscription. It resumes there in the same session when that one allows. */
export function switchConnection(runId: string, toId: number) {
  const r = getRun(runId);
  if (r?.status !== 'paused' || r.model_connection_id === toId) return;
  const from = getConnection(r.model_connection_id)?.name ?? 'its subscription';
  const to = getConnection(toId)?.name ?? 'another subscription';
  // A usage limit or threshold on the old subscription says nothing about the new one; a pause you asked for stays yours.
  const reason = r.pause_reason === 'manual' ? {} : { pause_reason: 'connection', resets_at: null };
  setRun(runId, { model_connection_id: toId, switched_from: r.model_connection_id, ...reason });
  appendLog(runId, { step: 'workshop', stream: 'stdout', text: `Moved from ${from} to ${to} because ${from} is paused.` });
}

/** Cancels a run without counting a failure or changing labels, so the queue starts the same stage again. */
export async function abortRun(runId: string, reason: string) {
  appendLog(runId, { step: 'workshop', stream: 'stdout', text: reason });
  await stopRun(runId, reason, false);
}

/** Takes back a pause you asked for that hasn't happened yet. Returns false if there was none. */
export function cancelPause(runId: string): boolean {
  const r = getRun(runId);
  if (!r || (r.status !== 'starting' && r.status !== 'running') || !r.pause_requested_at) return false;
  setRun(runId, { pause_requested_at: null });
  appendLog(runId, { step: 'workshop', stream: 'stdout', text: 'Pause cancelled from Workshop. The agent keeps working.' });
  return true;
}

/**
 * An agent ran out of turns or time on an L or XL ticket, even after continuing from its progress, so the ticket goes
 * back to the Classifier, which must break it into smaller ones. Returns false when that doesn't apply.
 */
async function sendBackToSplit(r: RunRow, t: TicketRow, message: string): Promise<boolean> {
  const labels = labelsOf(t);
  if (r.agent === 'classifier' || !isLarge(parseLabels(labels).size) || !splitRule(t, r.mode).allowed) return false;
  const repo = getRepo(t.repo_id)!;
  const name = AGENT_INFO[r.agent].label;
  try {
    await editLabels(t, [label.tooBig], [...moveTo(labels, null).remove, label.running]);
    run('UPDATE tickets SET failures = 0 WHERE id = ?', t.id);
    await sourceFor(repo).comment(
      repoRef(repo),
      t.number,
      `**${name}** reached its limits ${r.continuations + 1} times on this ticket, continuing from its progress each time:\n\n> ${message}\n\nIt's too big to work on as one ticket, so the Classifier will break it into smaller ones next.`,
    );
    return true;
  } catch (err) {
    console.warn(`Couldn't send #${t.number} back to be broken down: ${(err as Error).message}`);
    return labelsOf(getTicket(t.id)!).includes(label.tooBig);
  }
}

/** A step failed because its container couldn't reach the network: the host's problem, not the ticket's. */
class HostNetworkProblem extends Error {
  reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/** Ends a run as failed. With `countAttempt` false (the host failed it, not the ticket), the ticket's failure count stays as it was. */
export async function fail(runId: string, message: string, limitReached = false, countAttempt = true) {
  const r = getRun(runId);
  if (!r || !ACTIVE_STATUSES.includes(r.status)) return;
  setRun(runId, { status: 'failed', error: message, step: null, container_id: null, ended_at: Date.now() });
  activity.delete(runId);
  doing.delete(runId);
  touchTask(r.task_id);
  const t = r.ticket_id === null ? undefined : getTicket(r.ticket_id);
  if (!t) return;
  if (limitReached && (await sendBackToSplit(r, t, message))) return;
  if (!countAttempt) return void (await markRunning(t, false));
  const failures = t.failures + 1;
  run('UPDATE tickets SET failures = ? WHERE id = ?', failures, t.id);
  await markRunning(t, false);
  if (failures < MAX_ATTEMPTS) return;
  const repo = getRepo(t.repo_id)!;
  const name = AGENT_INFO[r.agent].label;
  raiseAlert('error', 'ticket-failed', `${repo.full_name}#${t.number}: ${name} failed ${failures} times. Last error: ${message}`, `ticket:${t.id}`);
  try {
    await editLabels(t, [label.failed], []);
    await sourceFor(repo).comment(
      repoRef(repo),
      t.number,
      `Workshop stopped after ${failures} failed attempts at **${name}**:\n\n> ${message}\n\nRemove the \`${label.failed}\` label to try again.`,
    );
  } catch (err) {
    console.warn(`Couldn't mark #${t.number} as failed on the ticket: ${(err as Error).message}`);
  }
}

/** Stops a run. With `hold`, labels the ticket failed so Workshop doesn't immediately start it again. */
export async function stopRun(runId: string, reason: string, hold: boolean) {
  const r = getRun(runId);
  if (!r || !ACTIVE_STATUSES.includes(r.status)) return;
  setRun(runId, { status: 'cancelled', error: reason, queue_reason: null, ended_at: Date.now() });
  activity.delete(runId);
  doing.delete(runId);
  touchTask(r.task_id);
  const conn = getConnection(r.environment_id);
  if (conn && r.container_id) await environmentOf(conn).kill(r.container_id).catch(() => {});
  // A paused run or one waiting to publish isn't being driven, so nothing else tells the scheduler.
  settled();
  const t = r.ticket_id === null ? undefined : getTicket(r.ticket_id);
  if (!t) return;
  await markRunning(t, false);
  if (!hold) return;
  const repo = getRepo(t.repo_id)!;
  try {
    await editLabels(t, [label.failed], []);
    await sourceFor(repo).comment(repoRef(repo), t.number, `Stopped from Workshop. Remove the \`${label.failed}\` label to let Workshop try this stage again.`);
  } catch (err) {
    console.warn(`Couldn't label #${t.number} after stopping: ${(err as Error).message}`);
  }
}
