import { config } from '../config.ts';

// Hand-written OpenAPI 3.1 description of `apiRouter`. A test checks that every route is listed
// and that the main responses' top-level fields match, so add new routes here.

type Schema = Record<string, unknown>;
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const array = (items: Schema): Schema => ({ type: 'array', items });
const str: Schema = { type: 'string' };
const int: Schema = { type: 'integer' };
const num: Schema = { type: 'number' };
const bool: Schema = { type: 'boolean' };
const nullable = (s: Schema): Schema => ({ oneOf: [s, { type: 'null' }] });
const object = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({ type: 'object', properties, required });
const enumOf = (...values: string[]): Schema => ({ type: 'string', enum: values });

const agentProfile: Record<string, Schema> = {
  description: str,
  prompt: str,
  defaultPrompt: str,
  customised: bool,
  defaultBefore: { ...nullable(str), description: 'The default the customised instructions were based on, when it differs from defaultPrompt' },
  defaultUnknown: { ...bool, description: 'Customised before Workshop recorded which default they were based on' },
};

const schemas: Record<string, Schema> = {
  Error: object({ error: str }),
  Ok: object({ ok: bool }),
  Mode: enumOf('paused', 'always'),
  TicketOrder: enumOf('updated-asc', 'updated-desc', 'created-asc', 'created-desc'),
  Billing: enumOf('subscription', 'api'),
  Stage: enumOf('design', 'design-review', 'implement', 'build', 'code-review', 'pr-review', 'merge', 'reclassify', 'reconcile'),
  Size: enumOf('xs', 's', 'm', 'l', 'xl'),
  AgentName: enumOf('classifier', 'design', 'design-review', 'implement', 'build', 'code-review', 'merge', 'task'),
  PipelineShape: enumOf('staged', 'build'),
  RunStatus: enumOf('queued', 'starting', 'running', 'publishing', 'paused', 'succeeded', 'failed', 'cancelled', 'lost'),
  Settings: object({
    mode: ref('Mode'),
    ticketOrder: ref('TicketOrder'),
    timezone: str,
    pollMinutes: int,
    authors: array(str),
    retentionDays: int,
    raiseAlertPerHour: int,
    splitTickets: bool,
    summaries: bool,
  }),
  HostSchedule: object({
    days: { ...array(int), description: 'Days new agents may start, 0 (Sunday) to 6.' },
    start: { ...str, description: 'HH:MM. The same start and end means all day; a start after the end spans midnight.' },
    end: str,
    timezone: { ...nullable(str), description: "A time zone name like Australia/Melbourne. null means the instance's time zone." },
  }),
  Limits: object({
    fiveHour: { ...num, description: 'No new agents start above this; those already running carry on. In an allowance entry with autoStart, this is the limit in force now.' },
    fiveHourStop: { ...num, description: 'Running agents pause above this. Never below fiveHour.' },
    weekly: { ...num, description: 'No new agents start above this, and running agents pause.' },
  }),
  AutoStart: object({
    limit: { ...num, description: 'limits.fiveHour before it is cut off at 0. Below 0, nothing new starts even in an empty window.' },
    running: { ...int, description: "This subscription's agents starting or running now." },
    throttled: { ...int, description: 'Its agents paused to let older ones finish. They count as running, and while there are any the limit does not rise as others finish.' },
    perAgent: { ...num, description: 'Points of the 5-hour window each of them, and the next one, is expected to use.' },
    fixed: { ...num, description: 'The fixed start limit it goes back to when this is turned off.' },
  }),
  UsageWindow: object({ pct: num, resetsAt: nullable(int) }),
  Burndown: object({
    enabled: bool,
    ceiling: nullable(num),
    target: num,
    otherPerHour: num,
    workshopPerHour: nullable(num),
    duty: nullable(num),
    bound: nullable(enumOf('linear', 'catchUp', 'userCap', 'target')),
    basis: object({ otherHours: num, workshopHours: num }),
  }),
  BurndownWeek: object({ resetsAt: int, enabled: bool, finalPct: nullable(num), heldHours: num, blocked: bool, marginBefore: num, marginAfter: num }),
  AllowanceView: object({
    connectionId: int,
    connectionName: str,
    fiveHour: nullable(ref('UsageWindow')),
    sevenDay: nullable(ref('UsageWindow')),
    sampledAt: nullable(int),
    blockedUntil: nullable(int),
    unknown: bool,
    tokens: object({ fiveHour: int, sevenDay: int }),
    limits: ref('Limits'),
    autoStart: nullable(ref('AutoStart')),
    burndown: ref('Burndown'),
  }),
  ApiCaps: object({ perRunUsd: num, dailyUsd: num }),
  ApiCapView: object({ connectionId: int, connectionName: str, caps: ref('ApiCaps'), spentTodayUsd: num }),
  Usage: object({
    allowance: array(ref('AllowanceView')),
    apiSpendTodayUsd: num,
    apiCaps: array(ref('ApiCapView')),
  }),
  SpendTotals: object({ runs: int, inputTokens: int, outputTokens: int, costUsd: num }),
  LifetimeSpend: object({
    since: nullable(int),
    total: ref('SpendTotals'),
    subscription: ref('SpendTotals'),
    api: ref('SpendTotals'),
    byModel: array({ allOf: [ref('SpendTotals'), object({ model: str })] }),
    byProject: array({ allOf: [ref('SpendTotals'), object({ project: nullable(str) })] }),
    byConnection: array({ allOf: [ref('SpendTotals'), object({ connectionId: nullable(int), connection: nullable(str), billing: str })] }),
    byMonth: array({ allOf: [ref('SpendTotals'), object({ month: str })] }),
  }),
  TicketSpend: object({ repo: str, number: int, title: nullable(str), url: nullable(str), runs: int, inputTokens: int, outputTokens: int, costUsd: num }),
  SpendSeries: object({ key: str, name: str, points: array(ref('SpendTotals')), totals: ref('SpendTotals') }),
  WindowProjection: object({ pct: num, resetsAt: int, ratePerHour: num, limitAt: nullable(int), fullAt: nullable(int), over: bool }),
  Burn: object({ usd: num, tokens: num }),
  BurnRate: object({ fiveHours: ref('Burn'), day: ref('Burn'), perDay: ref('Burn') }),
  BacklogPool: object({
    usd: num,
    tokens: num,
    perHourUsd: num,
    finishAt: nullable(int),
    unlimitedAt: nullable(int),
    limitedBy: nullable(enumOf('five-hour', 'weekly', 'daily')),
    reason: nullable(enumOf('no-pace', 'no-subscription', 'api-off', 'beyond')),
    curve: array({ type: 'array', items: num, minItems: 2, maxItems: 2, description: '[time, fraction of the work left]' }),
    unsized: array(str),
    unmetered: array(str),
  }),
  BacklogProjection: object({
    tickets: int,
    byStage: array(object({ stage: { oneOf: [ref('Stage'), enumOf('new')] }, count: int })),
    unestimated: int,
    basis: int,
    subscription: nullable(ref('BacklogPool')),
    api: nullable(ref('BacklogPool')),
    finishAt: nullable(int),
  }),
  AllowanceHistory: object({
    connectionId: int,
    connectionName: str,
    limits: ref('Limits'),
    autoStart: nullable(ref('AutoStart')),
    burndown: ref('Burndown'),
    weeks: array(ref('BurndownWeek')),
    samples: array(object({ ts: int, fiveHour: nullable(num), sevenDay: nullable(num), ceiling: nullable(num), burndown: nullable(bool) })),
    sampledAt: nullable(int),
    blockedUntil: nullable(int),
    unknown: bool,
    fiveHour: nullable(ref('WindowProjection')),
    sevenDay: nullable(ref('WindowProjection')),
    burn: ref('BurnRate'),
  }),
  ShapeStats: object({
    shape: enumOf('staged', 'build'),
    tickets: int,
    mergedPrs: int,
    costUsd: num,
    costPerMergedPr: nullable(num),
    tracked: int,
    sendBacks: int,
    reworkPerTicket: nullable(num),
    prs: int,
    changesRequested: int,
    changesRequestedShare: nullable(num),
    medianMsToPr: nullable(num),
  }),
  PipelineShapeStats: object({
    range: enumOf('24h', '7d', '30d', '90d', 'all'),
    retentionDays: int,
    shapes: array(ref('ShapeStats')),
  }),
  UsageHistory: object({
    range: enumOf('24h', '7d', '30d', '90d', 'all'),
    bucket: enumOf('hour', 'day', 'month'),
    buckets: array(str),
    byBilling: array(ref('SpendSeries')),
    byModel: array(ref('SpendSeries')),
    byProject: array(ref('SpendSeries')),
    byConnection: array(ref('SpendSeries')),
    byTicket: array(ref('TicketSpend')),
    allowance: array(ref('AllowanceHistory')),
    projection: object({
      api: object({ todayUsd: num, dailyCapUsd: num, capAt: nullable(int), perDayUsd: num, monthToDateUsd: num, monthEndUsd: num, burn: ref('BurnRate') }),
      subscription: object({ perDayUsd: num, perDayTokens: num, monthToDateUsd: num, monthEndUsd: num, burn: ref('BurnRate') }),
      backlog: ref('BacklogProjection'),
    }),
  }),
  DiffStats: object({ files: int, additions: int, deletions: int }),
  TicketTotals: object({
    ticketId: int,
    ticket: str,
    title: str,
    url: str,
    state: enumOf('open', 'closed'),
    size: nullable(ref('Size')),
    stage: nullable(ref('Stage')),
    skipped: bool,
    failed: bool,
    prNumber: nullable(int),
    prUrl: nullable(str),
    runs: int,
    failedRuns: int,
    working: bool,
    agentMs: int,
    costUsd: nullable(num),
    tokens: nullable(int),
    turns: nullable(int),
    firstStartedAt: int,
    lastEndedAt: nullable(int),
    diff: nullable(ref('DiffStats')),
  }),
  RunView: object({
    id: str,
    ticketId: { ...nullable(int), description: 'null for a task, like the other ticket fields.' },
    ticket: nullable(str),
    ticketTitle: nullable(str),
    ticketUrl: nullable(str),
    repo: str,
    environmentId: nullable(int),
    task: { ...nullable(ref('TaskRef')), description: 'The task a task run belongs to; null for ticket runs.' },
    prompt: { ...nullable(str), description: "A task run's instructions; null for ticket runs and task runs without any." },
    result: { ...nullable(ref('TaskResult')), description: "A task run's reported outcome, once the agent returned one; null for ticket runs." },
    agent: ref('AgentName'),
    mode: enumOf('normal', 'delta'),
    attempt: int,
    environment: nullable(str),
    model: str,
    billing: ref('Billing'),
    status: ref('RunStatus'),
    queueReason: nullable(str),
    browser: bool,
    modelChoice: nullable(str),
    step: nullable(str),
    summary: nullable(str),
    activity: nullable(str),
    doing: nullable(str),
    doingAt: nullable(int),
    error: nullable(str),
    inputTokens: nullable(int),
    outputTokens: nullable(int),
    costUsd: nullable(num),
    startedAt: int,
    endedAt: nullable(int),
    resetsAt: nullable(int),
    pauseReason: nullable(enumOf('limit', 'threshold', 'throttle', 'manual', 'connection')),
    pauseRequested: bool,
    mediaCount: int,
    batch: { ...nullable(ref('RunBatch')), description: 'The ticket batch a task run left in .workshop-tickets/; null for ticket runs and runs without one.' },
    maxTurns: nullable(int),
    continuations: int,
    timeoutMin: nullable(int),
    stepStartedAt: nullable(int),
    publishRetryAt: nullable(int),
    turns: nullable(int),
    diff: nullable(ref('DiffStats')),
  }),
  TaskRef: object({ id: int, title: str }),
  BatchTicket: object({ id: str, title: str, body: str, deps: array(str), labels: array(str) }, ['id', 'title', 'body', 'deps']),
  RunBatch: object({
    tickets: { ...array(ref('BatchTicket')), description: 'In load order when the batch is valid, otherwise in file-name order.' },
    errors: { ...array(str), description: "Why the batch can't be loaded; empty when it's valid." },
    load: {
      type: 'object',
      additionalProperties: object({ number: int, url: str, creating: int, linked: array(str), released: bool }, []),
      description: 'Load state by ticket id: the issue each became, the deps linked so far, and whether workshop/skip was removed. Empty until loading starts.',
    },
    status: { ...enumOf('idle', 'loading', 'loaded', 'failed'), description: "'idle' until POST /tasks/{id}/runs/{runId}/tickets starts the load." },
    error: { ...nullable(str), description: 'Why the last load stopped.' },
    waitingUntil: { ...nullable(int), description: "Epoch ms. Set while the load waits out GitHub's limits." },
  }),
  Finding: object(
    {
      severity: enumOf('severe', 'moderate', 'minor'),
      cause: enumOf('design', 'implementation'),
      title: str,
      detail: str,
      evidence: str,
      fix: str,
      consequence: str,
      file: str,
      line: int,
      repeat: bool,
    },
    ['severity', 'cause', 'title', 'detail', 'evidence', 'fix'],
  ),
  TaskResult: object({
    outcome: enumOf('done', 'needs_info', 'failed'),
    summary: { ...str, description: "The agent's report, in Markdown. When the task asked a question, it holds the answer." },
    questions: array(str),
    tests: nullable(str),
    findings: { ...array(ref('Finding')), description: "The Code reviewer's findings; empty for other agents." },
  }),
  TaskSummary: object({
    id: int,
    repo: str,
    title: str,
    closed: bool,
    branch: { ...str, description: 'The branch every agent on the task shares, workshop/task-<id>-<title>.' },
    branchUrl: { ...nullable(str), description: 'Set once Workshop pushed the branch with commits on it.' },
    skills: { ...array(str), description: 'The names of the shipped skills every run on the task loads.' },
    openPullRequest: { ...bool, description: 'Workshop opens or updates a pull request when a run pushes commits.' },
    bypassLimits: { ...bool, description: "Agents on the task ignore your 5-hour, weekly and burndown limits; limits Claude reports still hold them. Cleared when it closes." },
    pullRequestUrl: { ...nullable(str), description: 'The pull request Workshop opened for the branch, if any.' },
    createdAt: int,
    updatedAt: int,
    runs: { ...int, description: 'How many agents have run on the task.' },
    latest: nullable(ref('RunView')),
  }),
  TaskView: object({
    id: int,
    repo: str,
    title: str,
    closed: bool,
    branch: str,
    branchUrl: nullable(str),
    skills: array(str),
    openPullRequest: bool,
    bypassLimits: bool,
    pullRequestUrl: nullable(str),
    createdAt: int,
    updatedAt: int,
    latest: nullable(ref('RunView')),
    body: str,
    runs: { ...array(ref('RunView')), description: 'Every run on the task, oldest first.' },
    agents: array(ref('TaskAgent')),
  }),
  TaskAgent: enumOf('task', 'design', 'design-review', 'implement', 'build', 'code-review'),
  TaskRepo: object({ id: int, fullName: str }),
  SkillInfo: object({ name: str, description: str }),
  TasksView: object({ repos: array(ref('TaskRepo')), agents: array(ref('TaskAgent')), tasks: array(ref('TaskSummary')), skills: { ...array(ref('SkillInfo')), description: 'The skills Workshop ships, which a new task can load.' } }),
  OutsidePullView: object({
    number: int,
    title: str,
    url: str,
    author: str,
    headRepo: { ...nullable(str), description: "The fork's full name; null for a branch in this repository." },
    headRef: str,
    headSha: str,
    draft: bool,
    ticketId: { ...nullable(int), description: 'The Workshop ticket while the current head is approved, in Workshop or on GitHub.' },
    approvedInWorkshop: { ...nullable(bool), description: 'Approved in Workshop (true), on GitHub (false), or not approved (null).' },
    approvedBy: { ...nullable(str), description: 'The GitHub reviewer, when approved on GitHub.' },
  }),
  TicketRef: object({ ref: str, ticketId: nullable(int) }),
  TicketView: object({
    id: int,
    repo: str,
    number: int,
    title: str,
    url: str,
    author: str,
    kind: { ...enumOf('issue', 'pr'), description: "'pr' for a pull request from someone else that you approved." },
    headRepo: { ...nullable(str), description: "The fork's full name; null for a branch in the same repository and for an issue." },
    approvedSha: { ...nullable(str), description: 'The commit you approved, for a pull request.' },
    approvedBy: { ...nullable(str), description: 'Who approved this pull request on GitHub; null when you approved it in Workshop, and for an issue.' },
    approvedInWorkshop: { ...bool, description: 'You approved this pull request in Workshop; unapprove withdraws it.' },
    state: enumOf('open', 'closed'),
    labels: array(str),
    size: nullable(ref('Size')),
    pipelineShape: { ...nullable(enumOf('staged', 'build')), description: 'How this ticket is built, fixed when it was classified; null until then.' },
    stage: nullable(ref('Stage')),
    needsInfo: bool,
    skipped: bool,
    failed: bool,
    next: nullable(str),
    branch: nullable(str),
    prNumber: nullable(int),
    prUrl: nullable(str),
    prStatus: nullable(str),
    activeRunId: nullable(str),
    attention: nullable(enumOf('question', 'failed', 'review')),
    dismissed: bool,
    push: nullable(enumOf('stage', 'lifecycle')),
    nominated: nullable(bool),
    prioritised: bool,
    bypassLimits: bool,
    dependsOn: { ...array(ref('TicketRef')), description: 'Open tickets this one waits for.' },
    prioritisedFor: { ...array(ref('TicketRef')), description: 'Prioritised tickets that wait on this one, directly or through others; it goes first for them.' },
    mediaCount: int,
    updatedAt: str,
  }),
  DependencyNode: object({
    ref: { ...str, description: '"#12", or "other/repo#5" for a ticket in another repository.' },
    number: int,
    title: nullable(str),
    url: str,
    state: enumOf('open', 'closed'),
    held: { ...bool, description: 'Workshop holds this ticket for an open blocker. Always false outside Workshop.' },
    ticket: { ...nullable(ref('TicketView')), description: "Null when the ticket isn't in Workshop (another repository, or an author Workshop doesn't work for)." },
  }),
  DependencyEdge: { ...object({ blocker: str, ticket: str }), description: '`blocker` must finish before `ticket`; both are node refs.' },
  DependencyGraph: object({ repoId: int, repo: str, nodes: array(ref('DependencyNode')), edges: array(ref('DependencyEdge')) }),
  MediaItem: object({ name: str, source: str, runId: nullable(str), caption: nullable(str), size: int, createdAt: int, url: str }),
  SyncProgress: {
    ...object({
      state: { ...enumOf('idle', 'requested', 'waiting', 'running'), description: 'requested: the request was received. waiting: queued behind the sync pass that is running.' },
      kind: enumOf('sync', 'refresh', 'scheduled'),
      phase: { ...nullable(enumOf('sync', 'usage', 'allocate')), description: 'sync: done and total count repositories. usage (Refresh only): Claude usage checks. allocate (Refresh only): starting work.' },
      repo: { ...nullable(str), description: 'The repository being synced.' },
      done: int,
      total: int,
      requestedAt: nullable(int),
      lastFinishedAt: { ...nullable(int), description: 'Null until the first sync since Workshop started.' },
      lastError: { ...nullable(str), description: 'Why repositories failed to sync in the last pass.' },
    }),
    description: 'What the GitHub sync is doing (on the timer, Sync now or Refresh). Kept in memory, so it resets when Workshop restarts.',
  },
  TicketLifecycle: object({ ticket: ref('TicketView'), runs: array(ref('RunView')), media: array(ref('MediaItem')) }),
  TicketMedia: object({ ticketId: int, ticket: str, title: str, items: array(ref('MediaItem')) }),
  TicketStatePatch: object(
    {
      stage: { ...nullable(ref('Stage')), description: 'The ticket\'s stage. null removes the stage label.' },
      size: { ...nullable(ref('Size')), description: 'The ticket\'s size. null removes the size label.' },
      needsInfo: { ...bool, description: 'Whether the ticket is waiting for an answer from the owner.' },
      skip: { ...bool, description: 'Whether Workshop should leave the ticket alone.' },
      failed: { ...bool, description: 'Whether the ticket has failed. Setting it to false also resets the attempt count so the ticket can run again.' },
    },
    [],
  ),
  HostView: object({ id: int, name: str, status: enumOf('ok', 'error', 'unknown'), available: { ...bool, description: 'False when switched off for new agents. Separate from the schedule.' }, schedule: nullable(ref('HostSchedule')), inSchedule: { ...bool, description: 'Whether the schedule lets new agents start now; true with no schedule.' }, slots: int, busy: int, pools: nullable(array(object({ size: enumOf('small', 'standard', 'large'), slots: int, busy: int, borrowed: { ...int, description: 'Slots here held by smaller agents that borrowed them' } }))), specs: nullable(str) }),
  QueueItem: object({ ticketId: int, ticket: str, title: str, next: str, blockedBy: nullable(str), push: nullable(enumOf('stage', 'lifecycle')), prioritised: bool, bypassLimits: bool, prioritisedFor: array(str), unblocks: int, after: { ...array(str), description: "Higher-priority repositories whose queued tickets go ahead of this one. It orders the queue; a ticket that fits a free slot they can't use still starts." } }),
  AlertView: object({
    id: int,
    level: enumOf('error', 'warning', 'info'),
    kind: str,
    message: str,
    ref: nullable(str),
    runId: nullable(str),
    createdAt: int,
    ackAt: nullable(int),
  }),
  Overview: object({
    mode: ref('Mode'),
    allowance: array(ref('AllowanceView')),
    running: array(ref('RunView')),
    queuedRuns: array(ref('RunView')),
    publishWaiting: array(ref('RunView')),
    needsYou: array(ref('TicketView')),
    needsYouTasks: { ...array(ref('TaskSummary')), description: 'Open tasks whose latest agent has finished, however it ended. A task leaves the list when you start another agent on it or close it.' },
    dismissed: array(ref('TicketView')),
    queue: array(ref('QueueItem')),
    queueTotal: int,
    queueWaiting: array(object({ reason: nullable(str), count: int })),
    hosts: array(ref('HostView')),
    alerts: array(ref('AlertView')),
  }),
  StatusSummary: object({
    mode: ref('Mode'),
    allowance: array(ref('AllowanceView')),
    openAlerts: int,
  }),
  AgentProfile: object(agentProfile),
  AgentClassView: object({
    name: ref('AgentName'),
    label: str,
    ...agentProfile,
    shapes: { ...array(ref('PipelineShape')), description: 'The pipeline shapes that run this agent; empty for Task' },
    build: { ...nullable(ref('AgentProfile')), description: "The agent's description and instructions in the build shape, when both shapes run it; its own are then the staged ones" },
    model: nullable(str),
    effort: nullable(str),
    billing: ref('Billing'),
    protocol: str,
    maxTurns: int,
    timeoutMin: int,
    reviewedModel: { ...nullable(str), description: 'The model the instructions and limits were last reviewed for; null until the first Claude run records it' },
    reviewedClaudeCode: { ...nullable(str), description: 'The Claude Code version they were last reviewed for' },
    claudeCode: { ...nullable(str), description: "The Claude Code version this agent's latest run used" },
    drift: { ...array(enumOf('model', 'claudeCode')), description: 'What differs from the reviewed values now' },
  }),
  ModelOption: object({ id: str, label: str, billing: array(ref('Billing')) }),
  LogEntry: object({ step: enumOf('prepare', 'run', 'publish', 'workshop'), stream: enumOf('stdout', 'stderr'), text: str, container: str }, ['step', 'stream', 'text']),
};

const content = (schema: Schema) => ({ 'application/json': { schema } });
const errorResponse = (description: string) => ({ description, content: content(ref('Error')) });
const ERRORS: Record<string, string> = {
  400: 'The request was invalid.',
  401: 'Missing, wrong or revoked credentials.',
  403: 'The token is read-only, or the request came from another site.',
  404: 'Not found.',
  409: 'Workshop cannot do that right now.',
  502: 'GitHub refused the change.',
};

interface Op {
  summary: string;
  ok?: Schema;
  status?: string;
  body?: Schema;
  /** The body can be left out. */
  optionalBody?: boolean;
  errors?: number[];
  params?: string[];
  query?: Record<string, string>;
  stream?: string;
  /** Content type of a `stream` response; event-stream by default. */
  streamType?: string;
}

function operation(method: string, op: Op) {
  const responses: Record<string, unknown> = {
    [op.status ?? '200']: op.stream
      ? { description: op.stream, content: { [op.streamType ?? 'text/event-stream']: { schema: str } } }
      : { description: 'Success.', content: content(op.ok ?? ref('Ok')) },
    401: errorResponse(ERRORS[401]),
  };
  for (const code of op.errors ?? []) responses[code] = errorResponse(ERRORS[code]);
  return {
    summary: op.summary,
    ...(method === 'get' ? {} : { 'x-workshop-scope': 'write' }),
    parameters: [
      ...(op.params ?? []).map((name) => ({ name, in: 'path', required: true, schema: str })),
      ...Object.entries(op.query ?? {}).map(([name, description]) => ({ name, in: 'query', required: false, description, schema: str })),
    ],
    ...(op.body ? { requestBody: { required: !op.optionalBody, content: content(op.body) } } : {}),
    responses,
  };
}

const paths: Record<string, Record<string, Op>> = {
  '/overview': { get: { summary: 'Status: mode, running agents, the front of the queue, hosts, allowance and open alerts.', ok: ref('Overview') } },
  '/status': { get: { summary: 'Mode, Claude allowance and the number of open alerts: what the top bar and sidebar show.', ok: ref('StatusSummary') } },
  '/usage': { get: { summary: 'Claude allowance and limits per subscription, and today\'s API spend against each API key\'s limits.', ok: ref('Usage') } },
  '/usage/limits/{connectionId}': {
    put: {
      summary: "Changes a Claude subscription's 5-hour and weekly limits (percentages, 0 to 100) and whether its weekly limit follows the burndown. With fiveHourAuto, Workshop works out the 5-hour start limit from the agents running; sending fiveHour without it sets a fixed one. Send only the ones to change; fiveHourStop can't end up below a fixed fiveHour.",
      params: ['connectionId'],
      body: { type: 'object', properties: { ...(schemas.Limits as { properties: Record<string, Schema> }).properties, fiveHourAuto: bool, burndown: bool } },
      ok: ref('AllowanceView'),
      errors: [400, 403, 404],
    },
  },
  '/usage/api-caps/{connectionId}': {
    put: {
      summary: "Changes the limits on an API key's runs: per run and per day, in US dollars. Send only the ones to change.",
      params: ['connectionId'],
      body: { type: 'object', properties: (schemas.ApiCaps as { properties: Record<string, Schema> }).properties },
      ok: ref('ApiCapView'),
      errors: [400, 403, 404],
    },
  },
  '/usage/lifetime': { get: { summary: "Lifetime token use and token-equivalent cost of Workshop's agent runs, by billing, model, project and month.", ok: ref('LifetimeSpend') } },
  '/usage/history': {
    get: {
      summary:
        "Token use and token-equivalent cost over time (hours for the last 24 hours, days, or months for all time), as one series per billing, model, project and connection, the tickets that used the most, plus each subscription's readings over the last 7 days and projections: when each usage window reaches your limit, when API spend reaches the daily limit, and month-end totals.",
      query: { range: '24h, 7d, 30d (the default), 90d or all.' },
      ok: ref('UsageHistory'),
      errors: [400],
    },
  },
  '/pipeline-shapes': {
    get: {
      summary:
        'Compares pipeline shapes (staged and build) over tickets whose first agent activity is in the range: merged pull requests, cost per merged pull request, code-review send-backs per ticket, the share of pull requests you asked changes on, and the median time from first run to pull request. The last three are inferred from runs, so they only cover tickets whose runs are all still kept (see retentionDays); tracked and prs say how many that is.',
      query: { range: '24h, 7d, 30d (the default), 90d or all.' },
      ok: ref('PipelineShapeStats'),
      errors: [400],
    },
  },
  '/openapi.json': { get: { summary: 'This document.', ok: { type: 'object' } } },
  '/settings': {
    get: { summary: 'Operating settings.', ok: ref('Settings') },
    put: { summary: 'Changes the settings you send; the rest stay as they are. Send {"mode":"paused"} to stop automatic starts.', body: { type: 'object', properties: (schemas.Settings as { properties: Record<string, Schema> }).properties }, ok: ref('Settings'), errors: [400, 403] },
  },
  '/agents': { get: { summary: 'Agent classes and their model settings and prompts.', ok: array(ref('AgentClassView')) } },
  '/agents/{name}': {
    put: { summary: 'Changes one agent class. Send only the fields to change. For an agent both pipeline shapes run, shape says which instructions prompt replaces (staged when left out); the other fields apply to both.', params: ['name'], body: { type: 'object' }, ok: ref('AgentClassView'), errors: [400, 403, 404] },
  },
  '/agents/{name}/accept-default': {
    post: { summary: "Marks a customised agent's instructions as checked against the current default, which clears the out-of-date flag. For an agent both pipeline shapes run, send shape to say which instructions (staged when left out).", params: ['name'], body: object({ shape: ref('PipelineShape') }, []), optionalBody: true, ok: ref('AgentClassView'), errors: [400, 403, 404] },
  },
  '/agents/{name}/mark-reviewed': {
    post: { summary: "Records the agent's configured model and the Claude Code version its latest run used as reviewed, which clears the drift flag and its alert.", params: ['name'], ok: ref('AgentClassView'), errors: [403, 404] },
  },
  '/hosts': { get: { summary: 'Agent hosts, with their schedules and whether each is in its schedule now.', ok: array(ref('HostView')) } },
  '/hosts/{id}': {
    put: {
      summary: 'Switches an agent host on (active) or off (paused) for new agents. A host that is off stays connected and its running agents carry on. This is separate from the schedule, and an off host stays off whatever its schedule says.',
      params: ['id'],
      body: object({ available: bool }),
      ok: ref('HostView'),
      errors: [400, 403, 404],
    },
  },
  '/hosts/{id}/schedule': {
    put: {
      summary: "Replaces the host's schedule. New agents start on the host only inside it; running agents carry on. Omit timezone (or send null) to use the instance's.",
      params: ['id'],
      body: ref('HostSchedule'),
      ok: ref('HostView'),
      errors: [400, 403, 404],
    },
    delete: { summary: "Removes the host's schedule, so it takes new agents at any time.", params: ['id'], ok: ref('HostView'), errors: [403, 404] },
  },
  '/models': { get: { summary: 'Models your connections offer, once each, with the billing some connection has for them. usable=1 leaves out paused connections and lists the best model first.', query: { usable: 'Send 1 for the models a task can start on.' }, ok: array(ref('ModelOption')) } },
  '/dependencies': { get: { summary: 'Every "blocked by" link Workshop knows of, open and closed, as one graph per enabled repository.', ok: array(ref('DependencyGraph')) } },
  '/tickets': { get: { summary: 'Tickets Workshop knows about.', query: { closed: 'Send 1 to include closed tickets.' }, ok: array(ref('TicketView')) } },
  '/tickets/{id}/launch': {
    post: {
      summary: 'Starts an agent on the ticket now, ignoring the operation mode and hours. Dependencies, model, allowance, API cap and host gates still apply.',
      params: ['id'],
      status: '202',
      ok: ref('RunView'),
      errors: [400, 403, 404, 409],
    },
  },
  '/tickets/{id}/push': {
    post: {
      summary: 'Pushes the ticket by hand: it runs even while Workshop is paused or outside hours. Send scope "stage" or "lifecycle".',
      params: ['id'],
      body: { type: 'object' },
      ok: ref('TicketView'),
      errors: [400, 403, 404, 409],
    },
    delete: { summary: 'Cancels a push.', params: ['id'], ok: ref('TicketView'), errors: [403, 404] },
  },
  '/tickets/{id}/state': {
    put: {
      summary: "Sets the ticket's stage, size or flags by changing its workshop labels on GitHub. Send only the fields to change; stage and size may be null to clear them. Clearing failed also resets the attempt count. Refused (409) while an agent works on the ticket or its run is paused; GitHub rejecting the change gives 502.",
      params: ['id'],
      body: ref('TicketStatePatch'),
      ok: ref('TicketView'),
      errors: [400, 403, 404, 409, 502],
    },
  },
  '/tickets/{id}/nominated': {
    put: {
      summary: 'Nominates or un-nominates a ticket in a repository that only works on nominated tickets. Send { "nominated": true | false }.',
      params: ['id'],
      body: { type: 'object' },
      ok: ref('TicketView'),
      errors: [400, 403, 404, 409],
    },
  },
  '/tickets/{id}/dismissed': {
    put: {
      summary:
        'Dismisses a ticket from Needs you on the dashboard, or brings it back. Send { "dismissed": true | false }. It comes back by itself when the reason changes: a new question, failure or pull request to review. Changes nothing on GitHub.',
      params: ['id'],
      body: object({ dismissed: bool }),
      ok: ref('TicketView'),
      errors: [400, 403, 404, 409],
    },
  },
  '/tickets/{id}/prioritised': {
    put: {
      summary:
        'Puts the ticket ahead of every ticket you haven\'t prioritised, for its whole lifecycle, or removes that. Send { "prioritised": true | false }. Open tickets it depends on, directly or through others, go first too, without being marked prioritised. Workshop\'s mode and hours still apply. Cleared when the ticket closes.',
      params: ['id'],
      body: object({ prioritised: bool }),
      ok: ref('TicketView'),
      errors: [400, 403, 404, 409],
    },
  },
  '/tickets/{id}/bypass-limits': {
    put: {
      summary:
        'Lets this ticket\'s agents start, run and resume past your subscription usage limits for its whole lifecycle, or removes that. Send { "bypassLimits": true | false }. Limits Claude reports, the API key\'s daily limit, mode and hours still apply. Cleared when the ticket closes.',
      params: ['id'],
      body: object({ bypassLimits: bool }),
      ok: ref('TicketView'),
      errors: [400, 403, 404, 409],
    },
  },
  '/repos/{id}/pull-requests': {
    get: {
      summary: "Open pull requests on a repository from other people (a fork, or a branch that isn't Workshop's own), read live from GitHub, with whether the current head is approved. Nothing is stored.",
      params: ['id'],
      ok: array(ref('OutsidePullView')),
      errors: [400, 404, 502],
    },
  },
  '/repos/{id}/pull-requests/{number}/approve': {
    post: {
      summary:
        "Approves a pull request from someone else so Workshop merges it, pinned to the commit you saw. Send { \"sha\": \"<head commit>\" }. Session only: an API token can't approve code (403). Refused (409) for a closed, merged or draft pull request, one Workshop opened, a deleted fork, or a head that moved since the sha you sent. Approving the same commit again is a no-op.",
      params: ['id', 'number'],
      body: object({ sha: str }),
      ok: ref('TicketView'),
      errors: [400, 403, 404, 409, 502],
    },
  },
  '/repos/{id}/pull-requests/{number}/unapprove': {
    post: {
      summary: "Withdraws an approval made in Workshop and takes Workshop's labels off the pull request. An approval made on GitHub is refused (409): request changes there. Refused (409) while an agent works on it.",
      params: ['id', 'number'],
      ok: object({ ok: bool }),
      errors: [400, 403, 404, 409, 502],
    },
  },
  '/tickets/{id}': { get: { summary: "A ticket with every agent run on it, oldest first, and its media: the ticket's lifecycle in Workshop.", params: ['id'], ok: ref('TicketLifecycle'), errors: [400, 404] } },
  '/tickets/{id}/media': { get: { summary: "The images in the ticket's media store: screenshots agents added and images copied from the issue.", params: ['id'], ok: ref('TicketMedia'), errors: [400, 404] } },
  '/tickets/{id}/media/{name}': {
    get: {
      summary: 'One image from the ticket\'s media store, with its own Content-Type (image/png, image/jpeg, image/gif or image/webp).',
      params: ['id', 'name'],
      stream: 'The image file.',
      streamType: 'image/*',
      errors: [400, 404],
    },
  },
  '/sync': {
    get: { summary: 'Progress of the GitHub sync: whether one is requested, waiting or running, how far it is, and when the last one finished.', ok: ref('SyncProgress') },
    post: { summary: 'Asks Workshop to sync tickets from GitHub now (or right after the sync that is running). Answers at once with the progress record; follow it at GET /api/sync.', status: '202', ok: ref('SyncProgress'), errors: [403] },
  },
  '/refresh': {
    post: {
      summary:
        "Runs the checks Workshop's timer runs, now: syncs tickets from GitHub, re-reads the Claude usage of subscriptions that are over your limits or haven't been checked recently (waiting up to about 2.5 minutes for those checks), then starts or resumes agents in every free slot that a ready ticket fits. Answers at once with the progress record; follow it at GET /api/sync.",
      status: '202',
      ok: ref('SyncProgress'),
      errors: [403],
    },
  },
  '/tasks': {
    get: { summary: 'Every repository a task can use, the agents you can start on one, and every task: open ones first, then the most recently changed.', ok: ref('TasksView') },
    post: {
      summary:
        "Creates a task, a virtual ticket outside the label workflow, and starts its first agent now (the Task agent unless you choose another). Agents on a task share one branch, workshop/task-<id>-<title>, which Workshop pushes when it has commits; it opens a pull request only when openPullRequest is set. Takes optional skills, which every run on the task loads; an unknown skill name is refused (400) with the available names. Ignores the operation mode and hours; the model, allowance, API cap and host gates still apply, and a closed gate refuses it (409) with nothing stored, unless it only waits for a free host slot or a limit that resets (an allowance, your limits, an API key's daily cap, GitHub's rate limit): then the task is stored with its first run queued (latest.status 'queued', with queueReason) and starts ahead of ticket work when it can. title defaults to the description's first line. Read-only tokens can read the description, so don't put long-lived secrets in it.",
      body: object({ repoId: int, title: nullable(str), body: str, agent: ref('TaskAgent'), browser: bool, model: nullable(str), openPullRequest: bool, skills: { ...array(str), description: 'Names of shipped skills (see GET /tasks) that every run on the task loads. An unknown name is refused (400).' } }, ['repoId', 'body']),
      status: '202',
      ok: ref('TaskView'),
      errors: [400, 403, 404, 409],
    },
  },
  '/tasks/{id}': { get: { summary: 'One task with every run on it, oldest first, including each run\'s instructions and reported outcome.', params: ['id'], ok: ref('TaskView'), errors: [404] } },
  '/tasks/{id}/runs': {
    post: {
      summary:
        "Starts another agent on a task now, with optional instructions (answers to the last agent's questions, or what to do next). The agent sees the task and every earlier run's instructions and report. One agent at a time per task, counting a queued one. If it only waits for a free host slot or a limit that resets, the 202 run has status 'queued' and a queueReason, and starts ahead of ticket work, oldest first; cancel it with POST /runs/{id}/stop. A closed task, a missing model or connection, no hosts, or an agent already active or queued refuses it (409).",
      params: ['id'],
      body: object({ agent: ref('TaskAgent'), prompt: nullable(str), browser: bool, model: nullable(str) }, ['agent']),
      status: '202',
      ok: ref('RunView'),
      errors: [400, 403, 404, 409],
    },
  },
  '/tasks/{id}/runs/{runId}/tickets': {
    post: {
      summary:
        "Loads a task run's stored ticket batch onto GitHub, in the stored order (least dependent first). Per ticket Workshop creates the issue with workshop/skip and its labels, adds a 'blocked by' link for each dep (the new issue for a batch id, the issue for a #N), then removes workshop/skip. Each step is recorded, so a restart or a repeat call after status 'failed' resumes without duplicates. Writes are held under about 450 an hour and 70 a minute, and GitHub's own limits are waited out (RunBatch.waitingUntil). The 202 returns at once; follow progress in RunView.batch. Refused: 400 when the run left no batch or the batch has errors, 409 while the run is active, while the batch is loading and once it is loaded. Needs a write token.",
      params: ['id', 'runId'],
      status: '202',
      ok: ref('RunView'),
      errors: [400, 403, 404, 409],
    },
  },
  '/tasks/{id}/closed': {
    put: {
      summary: "Closes or reopens a task. A closed task can't start agents. Closing cancels a queued run, and is refused (409) while an agent is working on it; the branch is kept.",
      params: ['id'],
      body: object({ closed: bool }),
      ok: ref('TaskView'),
      errors: [400, 403, 404, 409],
    },
  },
  '/tasks/{id}/open-pull-request': {
    put: {
      summary: "Turns the task's pull request on or off. When it's on, a run that pushes new commits opens a pull request for the branch, or updates the one Workshop opened. Turning it on doesn't open one for commits already pushed.",
      params: ['id'],
      body: object({ openPullRequest: bool }),
      ok: ref('TaskView'),
      errors: [400, 403, 404],
    },
  },
  '/tasks/{id}/bypass-limits': {
    put: {
      summary:
        'Lets every agent on this task start, run and resume past your subscription usage limits, or removes that. Send { "bypassLimits": true | false }. Limits Claude reports, the API key\'s daily limit and host slots still apply. Refused (409) on a closed task; cleared when the task closes.',
      params: ['id'],
      body: object({ bypassLimits: bool }),
      ok: ref('TaskView'),
      errors: [400, 403, 404, 409],
    },
  },
  '/ticket-totals': { get: { summary: 'One line per ticket agents have worked on, finished ones included: what its runs added up to and its final diff. Newest work first.', ok: array(ref('TicketTotals')) } },
  '/runs': { get: { summary: 'Agent runs, newest first.', query: { ticket: 'Only runs for this ticket id.' }, ok: array(ref('RunView')) } },
  '/runs/{id}': { get: { summary: 'One run.', params: ['id'], ok: ref('RunView'), errors: [404] } },
  '/runs/{id}/stop': { post: { summary: 'Stops a run.', params: ['id'], ok: ref('RunView'), errors: [403, 404] } },
  '/runs/{id}/pause': {
    post: {
      summary: "Pauses a run at its next turn boundary and frees its host slot. It stays paused until you resume it. On a run paused for usage, it stays paused after the limit resets.",
      params: ['id'],
      ok: ref('RunView'),
      errors: [403, 404, 409],
    },
  },
  '/runs/{id}/resume': {
    post: {
      summary: "Resumes a run you paused, in the same Claude session, ignoring the operation mode and hours. Needs a free slot on the run's host and enough Claude allowance. On a run that hasn't stopped yet, cancels the pause.",
      params: ['id'],
      ok: ref('RunView'),
      errors: [403, 404, 409],
    },
  },
  '/runs/{id}/log': {
    get: {
      summary: 'The run log as server-sent events: everything so far, then live lines. Each event is a LogEntry; the event id is the line index (send Last-Event-ID or ?after=<index> to resume). Once the run is no longer active the stream sends an `end` event and closes.',
      params: ['id'],
      stream: 'A stream of LogEntry JSON objects.',
      errors: [404],
    },
  },
  '/runs/{id}/export': {
    get: {
      summary: 'The run log as a downloadable JSON Lines file (application/x-ndjson): one LogEntry per line.',
      params: ['id'],
      stream: 'A JSON Lines file of LogEntry objects.',
      errors: [404],
    },
  },
  '/alerts': { get: { summary: 'Recent alerts.', ok: array(ref('AlertView')) } },
  '/alerts/{id}/ack': { post: { summary: 'Acknowledges an alert.', params: ['id'], errors: [403] } },
  '/alerts/ack-all': { post: { summary: 'Acknowledges every open alert.', errors: [403] } },
  '/events': { get: { summary: 'Server-sent events naming the topics whose data changed ({"topic":"runs"}), plus a `ping` event when it opens and every 15 seconds.', stream: 'A stream of {"topic": string} objects.' } },
};

export const OPENAPI = {
  openapi: '3.1.0',
  info: {
    title: 'Workshop',
    version: config.version,
    description:
      'Workshop\'s HTTP API. Authenticate with `Authorization: Bearer wks_…` (create a token in Settings) or the web session cookie. ' +
      'Read-only tokens may only use GET. Tokens may expire; an expired token gets 401. Connections and API tokens can only be managed from a signed-in browser session, so they are not described here.',
  },
  servers: [{ url: '/api' }],
  security: [{ bearer: [] }, { session: [] }],
  components: {
    securitySchemes: {
      bearer: { type: 'http', scheme: 'bearer', description: 'An API token from Settings.' },
      session: { type: 'apiKey', in: 'cookie', name: 'workshop_session' },
    },
    schemas,
  },
  paths: Object.fromEntries(Object.entries(paths).map(([path, ops]) => [path, Object.fromEntries(Object.entries(ops).map(([method, op]) => [method, operation(method, op)]))])),
};
