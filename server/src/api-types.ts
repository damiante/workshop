// Types shared with the client (imported type-only). Keep this file free of runtime imports.

export type Topic = 'runs' | 'tickets' | 'alerts' | 'connections' | 'settings' | 'allowance' | 'repos' | 'agents' | 'tokens' | 'media' | 'activity' | 'sync' | 'tasks';

export type Mode = 'paused' | 'always';

export type TicketOrder = 'updated-asc' | 'updated-desc' | 'created-asc' | 'created-desc';

export interface Settings {
  mode: Mode;
  timezone: string;
  pollMinutes: number;
  /** GitHub logins whose tickets Workshop acts on. */
  authors: string[];
  /** Order of tickets within the same push, prioritisation, repo priority and step. */
  ticketOrder: TicketOrder;
  retentionDays: number;
  /** An alert shows when agents open more tickets than this in one repository in an hour. */
  raiseAlertPerHour: number;
  /** Whether the Classifier breaks a ticket it would size L or XL into smaller tickets. Off: every ticket is worked on whole. */
  splitTickets: boolean;
  /** Whether a small model writes a sentence on what each running agent is working on. Uses a little of a subscription every two minutes while agents run. */
  summaries: boolean;
}

export type ConnectionKind = 'vcs' | 'tickets' | 'environment' | 'model';
export type ConnectionStatus = 'ok' | 'error' | 'unknown';

export interface FieldDef {
  key: string;
  label: string;
  type: 'text' | 'password' | 'textarea' | 'number' | 'select' | 'connection';
  /** Stored encrypted and never sent back to the browser. */
  secret?: boolean;
  required?: boolean;
  help?: string;
  placeholder?: string;
  options?: { value: string; label: string }[];
  showIf?: { key: string; equals: string[] };
  /** For type 'connection': which provider's connections to offer. */
  connectionProvider?: string;
  defaultValue?: string | number;
}

export interface ProviderInfo {
  id: string;
  kind: ConnectionKind;
  name: string;
  description: string;
  fields: FieldDef[];
  /** Providers with a guided setup instead of (or as well as) a form. */
  setup?: 'github-app';
}

export interface ConnectionView {
  id: number;
  kind: ConnectionKind;
  provider: string;
  name: string;
  config: Record<string, unknown>;
  /** Secret field key → masked hint such as '…a1b2'. */
  secrets: Record<string, string>;
  status: ConnectionStatus;
  checkedAt: number | null;
  error: string | null;
  /** AI model connections only: the names of the models it offers, and when they were last looked up (null: never, so this is Workshop's built-in list). */
  models?: string[];
  modelsCheckedAt?: number | null;
  /** AI model connections only: subscription agents don't use it and move off it, but API-billed agents still use its key. Its settings are kept. */
  paused: boolean;
}

export interface TestResult {
  ok: boolean;
  message: string;
}

/** Which of a repository's tickets Workshop works on: all open ones, or only those labelled workshop/nominated. */
export type RepoSelection = 'all' | 'nominated';

export interface RepoView {
  id: number;
  connectionId: number;
  fullName: string;
  defaultBranch: string;
  private: boolean;
  url: string;
  enabled: boolean;
  image: string | null;
  /** Higher goes first. It orders the queue across repositories; it holds nothing back. */
  priority: number;
  selection: RepoSelection;
  /** Merge pull requests once they're mergeable, without waiting for your approval. */
  mergeWithoutReview: boolean;
  /** What the branch check couldn't confirm when the setting was turned on (null when all was well or it's off). */
  mergeWarning: string | null;
  /** Agents may report work they noticed outside their ticket, and Workshop opens a ticket for each. */
  raiseTickets: boolean;
  /** Push reviewed work straight to the default branch as one commit, with no pull request and no review by you. */
  pushToDefault: boolean;
  /** The lowest code review severity that sends a ticket back to design or implementation. */
  reworkOn: ReworkOn;
  /** How tickets are built. Tickets keep the shape they were classified with. */
  pipelineShape: PipelineShape;
  /** When the Design adversary reviews a design. */
  designAdversary: DesignAdversary;
  /** Whose tickets this repository works on. Your ticket authors (Settings) and Workshop's App always count. */
  authors: RepoAuthors;
  selectedAuthors: string[];
}

export type RepoAuthors = 'yours' | 'selected' | 'any';

/** The lowest code review severity that sends a ticket back for rework. */
export type ReworkOn = 'severe' | 'moderate' | 'minor';

/** How a ticket is built: in stages (design, then implementation) or by one Build agent. */
export type PipelineShape = 'staged' | 'build';

/** When the Design adversary reviews a design: L and XL tickets, only tickets labelled workshop/adversary, or never. A labelled ticket always gets it unless it's off. */
export type DesignAdversary = 'large' | 'label' | 'off';

export type AgentName = 'classifier' | 'design' | 'design-review' | 'implement' | 'build' | 'code-review' | 'merge' | 'task';
export type Billing = 'subscription' | 'api';
/** How big a container an agent gets. A host may keep separate slots and limits for small and large ones. */
export type AgentSize = 'small' | 'standard' | 'large';
export const AGENT_SIZES: AgentSize[] = ['small', 'standard', 'large'];

/** What an agent does and the instructions it gets. An agent that both pipeline shapes run has one for each. */
export interface AgentProfile {
  description: string;
  prompt: string;
  defaultPrompt: string;
  customised: boolean;
  /** The default the customisation was based on, when it differs from today's `defaultPrompt`. */
  defaultBefore: string | null;
  /** Customised before Workshop recorded which default it was based on, so it can't tell whether that changed. */
  defaultUnknown: boolean;
}

/** The agent's own profile fields are its staged ones when both shapes run it, and its only ones otherwise. */
export interface AgentClassView extends AgentProfile {
  name: AgentName;
  label: string;
  /** The pipeline shapes that run this agent; empty for Task. */
  shapes: PipelineShape[];
  /** Its profile in the build shape, when both shapes run it. Everything else here applies to both. */
  build: AgentProfile | null;
  model: string | null;
  effort: string | null;
  billing: Billing;
  /** Fixed instructions Workshop appends; shown read-only. */
  protocol: string;
  maxTurns: number;
  timeoutMin: number;
  /** The model the instructions and limits were last reviewed for; null until the first Claude run records it. */
  reviewedModel: string | null;
  /** The Claude Code version they were last reviewed for. */
  reviewedClaudeCode: string | null;
  /** The Claude Code version this agent's latest run used. */
  claudeCode: string | null;
  /** What differs from the reviewed values now. */
  drift: ('model' | 'claudeCode')[];
}

export interface ModelOption {
  id: string;
  label: string;
  billing: Billing[];
}

export type Size = 'xs' | 's' | 'm' | 'l' | 'xl';
export type Stage = 'design' | 'design-review' | 'implement' | 'build' | 'code-review' | 'pr-review' | 'merge' | 'reclassify' | 'reconcile';

/** Fields of a ticket's state to change by hand; fields left out stay as they are. */
export interface TicketStatePatch {
  stage?: Stage | null;
  size?: Size | null;
  needsInfo?: boolean;
  skip?: boolean;
  failed?: boolean;
}

/** How you've pushed a ticket by hand: one stage, or on until Workshop would wait for you. */
export type Push = 'stage' | 'lifecycle';

export interface TicketView {
  id: number;
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  /** 'pr' for a pull request from someone else that you approved. */
  kind: 'issue' | 'pr';
  /** The fork's full name; null for a branch in the same repository and for an issue. */
  headRepo: string | null;
  /** The commit you approved, for a pull request; null otherwise. */
  approvedSha: string | null;
  /** Who approved this pull request on GitHub; null when you approved it in Workshop, and for an issue. */
  approvedBy: string | null;
  /** You approved this pull request in Workshop; Stop merging withdraws it. */
  approvedInWorkshop: boolean;
  state: 'open' | 'closed';
  labels: string[];
  size: Size | null;
  /** How this ticket is built, fixed when it was classified; null until then. */
  pipelineShape: PipelineShape | null;
  stage: Stage | null;
  needsInfo: boolean;
  skipped: boolean;
  failed: boolean;
  /** Null when the repository works on its whole backlog, otherwise whether this ticket has the nominated label. */
  nominated: boolean | null;
  /** What Workshop will do next, in words, or null when it's waiting on you or finished. */
  next: string | null;
  branch: string | null;
  prNumber: number | null;
  prUrl: string | null;
  prStatus: string | null;
  activeRunId: string | null;
  /** Why the ticket is waiting on you, or null when it isn't. */
  attention: 'question' | 'failed' | 'review' | null;
  /** You dismissed it from Needs you; it comes back when the reason changes. */
  dismissed: boolean;
  /** Set while you've pushed this ticket by hand. */
  push: Push | null;
  /** You put this ticket ahead of the rest of the queue; it stays until you remove it or the ticket closes. */
  prioritised: boolean;
  /** Workshop's usage limits don't hold this ticket's agents; limits Claude reports still do. Cleared when it closes. */
  bypassLimits: boolean;
  /** Open tickets this one waits for. */
  dependsOn: TicketRefView[];
  /** Prioritised tickets that wait on this one, directly or through others; it goes first for them. */
  prioritisedFor: TicketRefView[];
  /** How many images the ticket's media store holds. */
  mediaCount: number;
  updatedAt: string;
}

/** A ticket on the Dependencies page. */
export interface DependencyNode {
  /** "#12", or "other/repo#5" for a ticket in another repository. */
  ref: string;
  number: number;
  title: string | null;
  url: string;
  state: 'open' | 'closed';
  /** Workshop holds this ticket for an open blocker. Always false outside Workshop. */
  held: boolean;
  /** Null when the ticket isn't in Workshop (another repository, or an author Workshop doesn't work for). */
  ticket: TicketView | null;
}

/** `blocker` must finish before `ticket`; both are node refs. */
export interface DependencyEdge {
  blocker: string;
  ticket: string;
}

/** Every "blocked by" link Workshop knows of among one repository's tickets, open and closed. */
export interface DependencyGraph {
  repoId: number;
  repo: string;
  nodes: DependencyNode[];
  edges: DependencyEdge[];
}

export type RunStatus = 'queued' | 'starting' | 'running' | 'publishing' | 'paused' | 'succeeded' | 'failed' | 'cancelled' | 'lost';

export interface RunView {
  id: string;
  /** The ticket fields are null for a task run (an agent you started on a task, outside the ticket workflow). */
  ticketId: number | null;
  /** owner/repo#12 */
  ticket: string | null;
  ticketTitle: string | null;
  ticketUrl: string | null;
  /** The repository's full name, owner/repo. */
  repo: string;
  /** The agent host's connection id. */
  environmentId: number | null;
  /** The task a task run belongs to; null for ticket runs. */
  task: TaskRef | null;
  /** A task run's instructions, as you wrote them; null for ticket runs and task runs without any. */
  prompt: string | null;
  /** A task run's reported outcome, once the agent returned one; null for ticket runs. */
  result: TaskResult | null;
  agent: AgentName;
  mode: 'normal' | 'delta';
  attempt: number;
  environment: string | null;
  model: string;
  billing: Billing;
  status: RunStatus;
  /** Why a queued task run hasn't started yet, e.g. 'Every agent host is busy or offline'. Null otherwise. */
  queueReason: string | null;
  /** Whether a task run was given the browser image (Playwright with Chromium). False for ticket runs. */
  browser: boolean;
  /** A task run's model you chose at launch; null when it uses the agent's own. */
  modelChoice: string | null;
  step: string | null;
  summary: string | null;
  /** The latest thing a running agent did, e.g. "Bash: npm test". */
  activity: string | null;
  /** What a running agent is working on, in a sentence a small model wrote from its latest steps; null until one is written. */
  doing: string | null;
  /** When that sentence was written (epoch ms). */
  doingAt: number | null;
  error: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  startedAt: number;
  endedAt: number | null;
  resetsAt: number | null;
  /** Why a paused run waits: 'limit' (Claude reported a usage limit), 'threshold' (usage is over your Settings limit) 'throttle' (usage nears that limit, and it lets older agents finish first), 'manual' (you paused it; it waits for you to resume it) or 'connection' (its Claude subscription was paused, and it moves to another one). */
  pauseReason: PauseReason | null;
  /** You asked a starting or running agent to pause; it stops after its current step. */
  pauseRequested: boolean;
  /** How many images this run added to the ticket's media store. */
  mediaCount: number;
  /** The ticket batch a task run left; null for ticket runs and runs without one. */
  batch: RunBatch | null;
  /** The turn limit the agent's current or last session ran with; null for runs from before Workshop recorded it. */
  maxTurns: number | null;
  /** Times the agent's session was continued after it reached its turn or time limit. */
  continuations: number;
  /** The time limit in minutes for each agent session (it restarts when a paused run resumes); null for older runs. */
  timeoutMin: number | null;
  /** When the current step's container started: the time limit counts from here. */
  stepStartedAt: number | null;
  /** The agent finished, but GitHub failed while publishing: when Workshop tries again. Such a run holds no agent slot. */
  publishRetryAt: number | null;
  /** How many turns the agent took, over every session of the run; null when Workshop didn't see any. */
  turns: number | null;
  /** How the ticket's branch differed from the default branch once this run had pushed; null for a run that pushed nothing. */
  diff: DiffStats | null;
}

/** Files changed and lines added and removed. */
export interface DiffStats {
  files: number;
  additions: number;
  deletions: number;
}

/** What every run on one ticket added up to. */
export interface TicketTotals {
  ticketId: number;
  ticket: string;
  title: string;
  url: string;
  state: 'open' | 'closed';
  size: Size | null;
  stage: Stage | null;
  skipped: boolean;
  failed: boolean;
  prNumber: number | null;
  prUrl: string | null;
  runs: number;
  failedRuns: number;
  /** An agent is on it now. */
  working: boolean;
  /** Time agents spent on it, added over its runs. */
  agentMs: number;
  costUsd: number | null;
  tokens: number | null;
  turns: number | null;
  firstStartedAt: number;
  lastEndedAt: number | null;
  /** The ticket's branch against the default branch after its last push; null when nothing was pushed. */
  diff: DiffStats | null;
}

export interface TaskRef {
  id: number;
  title: string;
}

/** One problem the Code reviewer found. */
export interface Finding {
  severity: 'severe' | 'moderate' | 'minor';
  cause: 'design' | 'implementation';
  title: string;
  detail: string;
  /** How the reviewer checked it. */
  evidence: string;
  fix: string;
  /** The specific input or situation and what goes wrong. Severe and moderate findings without one count as minor. Older stored findings have none. */
  consequence?: string;
  file?: string;
  line?: number;
  /** A finding an earlier review this round sent the ticket back for, and it still holds. */
  repeat?: boolean;
}

/** What an agent on a task reported when it finished. */
export interface TaskResult {
  outcome: 'done' | 'needs_info' | 'failed';
  /** The agent's report, in Markdown. When the task asked a question, it holds the answer. */
  summary: string;
  /** Questions for you (needs_info); answer them when you start the next agent. */
  questions: string[];
  tests: string | null;
  /** The Code reviewer's findings; empty for other agents. */
  findings: Finding[];
}

export interface TaskSummary {
  id: number;
  /** owner/repo */
  repo: string;
  title: string;
  closed: boolean;
  /** The branch every agent on the task shares, workshop/task-<id>-<title>. */
  branch: string;
  /** Set once Workshop pushed the branch with commits on it. */
  branchUrl: string | null;
  /** The names of the shipped skills every run on the task loads. */
  skills: string[];
  /** Workshop opens or updates a pull request when a run pushes commits. */
  openPullRequest: boolean;
  /** Agents on the task ignore your 5-hour, weekly and burndown limits. */
  bypassLimits: boolean;
  /** The pull request Workshop opened for the branch, if any. */
  pullRequestUrl: string | null;
  createdAt: number;
  updatedAt: number;
  /** How many agents have run on the task. */
  runs: number;
  /** The newest run, if any. */
  latest: RunView | null;
}

export interface TaskView extends Omit<TaskSummary, 'runs'> {
  /** The description, as you wrote it. */
  body: string;
  /** Every run on the task, oldest first. */
  runs: RunView[];
  /** The agents you can start on a task. */
  agents: AgentName[];
}

export interface TaskRepo {
  id: number;
  fullName: string;
}

/** A skill Workshop ships, from its SKILL.md. */
export interface SkillInfo {
  name: string;
  description: string;
}

export interface TasksView {
  /** Every repository Workshop can see, enabled ones first. */
  repos: TaskRepo[];
  /** The agents you can start on a task. */
  agents: AgentName[];
  /** Open tasks first, then by when they last changed, newest first. */
  tasks: TaskSummary[];
  /** The skills Workshop ships, which a new task can load. */
  skills: SkillInfo[];
}

export type PauseReason = 'limit' | 'threshold' | 'throttle' | 'manual' | 'connection';

export interface MediaItem {
  name: string;
  /** 'issue', 'comment', or the agent that added it. */
  source: string;
  runId: string | null;
  /** What the image shows; may contain line breaks. */
  caption: string | null;
  size: number;
  createdAt: number;
  /** Where to fetch the image, e.g. /api/tickets/3/media/issue-1.png */
  url: string;
}

export interface TicketLifecycle {
  ticket: TicketView;
  /** Every run on the ticket still kept, oldest first. */
  runs: RunView[];
  media: MediaItem[];
}

export interface TicketMedia {
  ticketId: number;
  ticket: string;
  title: string;
  items: MediaItem[];
}

export interface UsageWindow {
  pct: number;
  resetsAt: number | null;
}

/** Usage limits as percentages of a subscription's 5-hour and weekly windows. */
export interface Limits {
  /** No new agents start above this. Those already running carry on. In a view this is the limit in force now, which moves when `autoStart` is set. */
  fiveHour: number;
  /** Running agents pause above this; never below `fiveHour`. */
  fiveHourStop: number;
  /** No new agents start above this, and running agents pause. */
  weekly: number;
}

export interface AllowanceView {
  connectionId: number;
  connectionName: string;
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  sampledAt: number | null;
  /** Set when Claude itself reported a rate limit during a run. */
  blockedUntil: number | null;
  /** The account works but Claude doesn't report its 5-hour and weekly usage, so Workshop can't hold launches on its limits. */
  unknown: boolean;
  /** Tokens (input including cache, plus output) that runs on this connection used in the last 5 hours and 7 days. */
  tokens: { fiveHour: number; sevenDay: number };
  /** With the burndown on, new agents wait for the weekly window at `min(limits.weekly, burndown.ceiling)`. */
  limits: Limits;
  autoStart: AutoStart | null;
  burndown: Burndown;
}

/** How Workshop worked out the 5-hour start limit from the agents running; null in a view when you set it yourself. */
export interface AutoStart {
  /** `limits.fiveHour` before it's cut off at 0. Below 0, nothing new starts even in an empty window. */
  limit: number;
  /** This subscription's agents starting or running now. */
  running: number;
  /** Its agents paused to let older ones finish. They count as running, and while there are any the limit doesn't rise as others finish. */
  throttled: number;
  /** 5-hour points each of them, and the next one, is expected to use before it finishes or the window resets. */
  perAgent: number;
  /** The fixed start limit it goes back to when you turn this off. */
  fixed: number;
}

/** Which term of the burndown set its ceiling: the even share of the week, raised to catch up, held for your own use, or the target. */
export type BurndownBound = 'linear' | 'catchUp' | 'userCap' | 'target';

/** A subscription's weekly burndown: a weekly limit that rises to `target` by the reset. */
export interface Burndown {
  enabled: boolean;
  /** Where weekly usage may reach now (percent); null without a weekly reading. Computed when off too. */
  ceiling: number | null;
  /** What it aims for at the reset: 100 minus a margin Workshop adjusts each week. */
  target: number;
  /** Weekly percentage points per hour: use that isn't Workshop's agents, and the agents' own while running (null until known). */
  otherPerHour: number;
  workshopPerHour: number | null;
  /** Share of the time the 5-hour limit lets agents run, 0 to 1; null until known. */
  duty: number | null;
  /** Which term set the ceiling now; null with no ceiling. */
  bound: BurndownBound | null;
  /** Hours of readings behind otherPerHour and workshopPerHour. */
  basis: { otherHours: number; workshopHours: number };
}

/** How one weekly window ended, and what it did to the burndown's margin. */
export interface BurndownWeek {
  resetsAt: number;
  /** The burndown was on for most of the week's readings. */
  enabled: boolean;
  finalPct: number | null;
  /** Hours the burndown held agents back. */
  heldHours: number;
  /** Claude reported a usage limit near the reset. */
  blocked: boolean;
  marginBefore: number;
  marginAfter: number;
}

export interface HostSchedule {
  /** 0 = Sunday. */
  days: number[];
  /** 'HH:MM'. Same start and end means all day; start after end spans midnight. */
  start: string;
  end: string;
  /** null means the instance's time zone. */
  timezone: string | null;
}

export interface HostView {
  id: number;
  name: string;
  status: ConnectionStatus;
  /** False when switched off for new agents; running agents carry on. */
  available: boolean;
  /** When new agents may start on this host; null means any time. */
  schedule: HostSchedule | null;
  /** Whether the schedule lets new agents start now; true with no schedule. Separate from `available`. */
  inSchedule: boolean;
  slots: number;
  busy: number;
  /** Slots by agent size, when the host keeps separate ones for small or large agents; null when every agent shares one pool. `borrowed` counts slots in that pool held by smaller agents that borrowed them. */
  pools: { size: AgentSize; slots: number; busy: number; borrowed: number }[] | null;
  specs: string | null;
}

/** Another ticket, by its display ref (`#2`, `other/repo#5`), and its Workshop id when Workshop tracks it. */
export interface TicketRefView {
  ref: string;
  ticketId: number | null;
}

export interface QueueItem {
  ticketId: number;
  ticket: string;
  title: string;
  next: string;
  blockedBy: string | null;
  push: Push | null;
  prioritised: boolean;
  bypassLimits: boolean;
  /** Refs of the prioritised tickets this one goes first for. */
  prioritisedFor: string[];
  /** Higher-priority repositories whose queued tickets go ahead of this one. It orders the queue, it doesn't hold it. */
  after: string[];
  /** Open tickets that wait on this one, directly or through others. */
  unblocks: number;
}

export interface AlertView {
  id: number;
  level: 'error' | 'warning' | 'info';
  kind: string;
  message: string;
  ref: string | null;
  /** The run to open for more detail, when the alert is about a run or a ticket that has run. */
  runId: string | null;
  createdAt: number;
  ackAt: number | null;
}

export interface Overview {
  mode: Mode;
  allowance: AllowanceView[];
  /** Runs using an agent slot, plus paused ones. */
  running: RunView[];
  /** Task runs waiting to start, oldest first. They start ahead of the ticket queue. */
  queuedRuns: RunView[];
  /** Finished agents whose work Workshop publishes once GitHub answers again. */
  publishWaiting: RunView[];
  needsYou: TicketView[];
  /** Open tasks whose latest agent has finished, however it ended: review them, then start another agent or close the task. */
  needsYouTasks: TaskSummary[];
  /** Needs-you items you dismissed. */
  dismissed: TicketView[];
  queue: QueueItem[];
  /** Every queued ticket; `queue` holds only the first few. */
  queueTotal: number;
  /** Why the whole queue waits: each reason with how many queued tickets it holds back, most first. `null` counts tickets that could start. */
  queueWaiting: { reason: string | null; count: number }[];
  hosts: HostView[];
  alerts: AlertView[];
}

export interface StatusSummary {
  mode: Mode;
  allowance: AllowanceView[];
  /** Unacknowledged alerts. */
  openAlerts: number;
}

/** What an API key's runs may spend. */
export interface ApiCaps {
  perRunUsd: number;
  dailyUsd: number;
}

export interface ApiCapView {
  connectionId: number;
  connectionName: string;
  caps: ApiCaps;
  spentTodayUsd: number;
}

export interface Usage {
  allowance: AllowanceView[];
  /** Today's API spend over every connection. */
  apiSpendTodayUsd: number;
  apiCaps: ApiCapView[];
}

export interface SpendTotals {
  runs: number;
  /** Includes cache reads and writes, as runs report it. */
  inputTokens: number;
  outputTokens: number;
  /** Claude Code's token-equivalent cost; for subscription runs it isn't billed. */
  costUsd: number;
}

export interface LifetimeSpend {
  /** Earliest recorded usage; null when nothing is recorded. */
  since: number | null;
  total: SpendTotals;
  subscription: SpendTotals;
  api: SpendTotals;
  byModel: (SpendTotals & { model: string })[];
  /** Repository `owner/name`; null for spend whose run was deleted before Workshop recorded it. Sorted by cost. */
  byProject: (SpendTotals & { project: string | null })[];
  /** The Claude connection and which of its credentials (`billing`: subscription token or API key) it was billed to; null for spend recorded before Workshop kept track. Sorted by cost. */
  byConnection: (SpendTotals & { connectionId: number | null; connection: string | null; billing: string })[];
  /** 'YYYY-MM' in the settings time zone, newest first. */
  byMonth: (SpendTotals & { month: string })[];
}

export type UsageRange = '24h' | '7d' | '30d' | '90d' | 'all';

/** One group's totals per bucket; `points[i]` belongs to `buckets[i]`. */
export interface SpendSeries {
  key: string;
  name: string;
  points: SpendTotals[];
  /** Over the whole range; a run in two buckets counts once here, so this isn't the sum of `points`. */
  totals: SpendTotals;
}

export interface WindowProjection {
  pct: number;
  resetsAt: number;
  /** Average use since the window began, in percentage points per hour. */
  ratePerHour: number;
  /** When usage reaches your limit at that pace; the reading's time if already there; null if it resets first or nothing is used. */
  limitAt: number | null;
  /** The same for 100%, where Claude itself stops. */
  fullAt: number | null;
  /** Above your limit, strictly, as the launch gate judges it. */
  over: boolean;
}

export interface Burn {
  usd: number;
  tokens: number;
}

/** Last 5 hours, last 24 hours, and the average per day over the last 7 days (or since first use). */
export interface BurnRate {
  fiveHours: Burn;
  day: Burn;
  perDay: Burn;
}

/** One billing's share of the backlog and when it finishes. */
export interface BacklogPool {
  /** Expected spend left: token-equivalent for subscriptions. */
  usd: number;
  tokens: number;
  /** The pace the projection uses: the last 7 days' average. */
  perHourUsd: number;
  finishAt: number | null;
  /** At the pace alone, ignoring limits. */
  unlimitedAt: number | null;
  /** The limit that holds the work back, or null when the pace alone decides. */
  limitedBy: 'five-hour' | 'weekly' | 'daily' | null;
  /** Why finishAt is null. */
  reason: 'no-pace' | 'no-subscription' | 'api-off' | 'beyond' | null;
  /** [time, fraction of this work left], hourly from now. */
  curve: [number, number][];
  /** Windows the projection ignores because they can't be sized yet, e.g. "Claude-1 5-hour". */
  unsized: string[];
  /** Subscriptions in the pool that don't report usage. */
  unmetered: string[];
}

export interface BacklogProjection {
  tickets: number;
  /** In pipeline order; 'new' is waiting to be classified. */
  byStage: { stage: Stage | 'new'; count: number }[];
  /** Tickets with nothing to estimate from; counted but not costed. */
  unestimated: number;
  /** Finished tickets the estimate comes from. */
  basis: number;
  /** Null when no work of that billing is left. */
  subscription: BacklogPool | null;
  api: BacklogPool | null;
  /** The later pool's finishAt; null if either pool can't finish. */
  finishAt: number | null;
}

export interface AllowanceHistory {
  connectionId: number;
  connectionName: string;
  limits: Limits;
  autoStart: AutoStart | null;
  burndown: Burndown;
  /** Closed weeks, newest first, up to 8. */
  weeks: BurndownWeek[];
  /** Readings from the last 7 days, oldest first. `ceiling` is the burndown's at the reading, `burndown` whether it was on (null on older readings). */
  samples: { ts: number; fiveHour: number | null; sevenDay: number | null; ceiling: number | null; burndown: boolean | null }[];
  sampledAt: number | null;
  blockedUntil: number | null;
  unknown: boolean;
  /** Null without a reading from the current window. */
  fiveHour: WindowProjection | null;
  sevenDay: WindowProjection | null;
  /** This connection's subscription use. */
  burn: BurnRate;
}

/** What one ticket's runs used in the range. */
export interface TicketSpend extends SpendTotals {
  /** Repository `owner/name`. */
  repo: string;
  number: number;
  /** Null when Workshop no longer has the ticket. */
  title: string | null;
  url: string | null;
}

/** One pipeline shape's figures for the Usage page (#232). */
export interface ShapeStats {
  shape: PipelineShape;
  /** Tickets of this shape whose first agent activity is in the range. */
  tickets: number;
  mergedPrs: number;
  /** Token-equivalent cost of all those tickets, merged or not. */
  costUsd: number;
  costPerMergedPr: number | null;
  /** Tickets whose runs are all still kept (earliest is the first Classifier run); the next figures cover only these. */
  tracked: number;
  sendBacks: number;
  reworkPerTicket: number | null;
  /** Tracked tickets with a pull request. */
  prs: number;
  changesRequested: number;
  changesRequestedShare: number | null;
  medianMsToPr: number | null;
}

export interface PipelineShapeStats {
  range: UsageRange;
  retentionDays: number;
  /** staged, then build. */
  shapes: ShapeStats[];
}

export interface UsageHistory {
  range: UsageRange;
  bucket: 'hour' | 'day' | 'month';
  /** 'YYYY-MM-DDTHH', 'YYYY-MM-DD' or 'YYYY-MM' in the settings time zone, oldest first, no gaps. */
  buckets: string[];
  /** Each sorted by cost over the range, highest first. */
  byBilling: SpendSeries[];
  byModel: SpendSeries[];
  byProject: SpendSeries[];
  byConnection: SpendSeries[];
  /** The tickets that used the most in the range, by cost, highest first; at most 500. */
  byTicket: TicketSpend[];
  allowance: AllowanceHistory[];
  projection: {
    /** `capAt`: when today's API spend reaches the daily limit at today's pace; null when it doesn't today or the limit is $0. */
    api: { todayUsd: number; dailyCapUsd: number; capAt: number | null; perDayUsd: number; monthToDateUsd: number; monthEndUsd: number; burn: BurnRate };
    /** Token-equivalent; subscriptions aren't billed per token. */
    subscription: { perDayUsd: number; perDayTokens: number; monthToDateUsd: number; monthEndUsd: number; burn: BurnRate };
    /** Open tickets, what they should cost and when they finish at the last 7 days' pace. */
    backlog: BacklogProjection;
  };
}

export type TokenScope = 'read' | 'write';

export interface ApiTokenView {
  id: number;
  name: string;
  scope: TokenScope;
  createdAt: number;
  lastUsedAt: number | null;
  /** When the token stops working; null if it never expires, or if it belongs to a run. */
  expiresAt: number | null;
  /** The task run Workshop made it for: it stops working when that agent stops. Null for tokens you created. */
  runId: string | null;
}

/** Returned once, when a token is created. */
export interface NewApiToken {
  token: string;
  view: ApiTokenView;
}

export interface AuthState {
  authenticated: boolean;
  enrolled: boolean;
  version: string;
}

/** One line of a run's log (DATA_DIR/runs/<id>.jsonl). Lines from the `run` step's stdout are Claude Code stream-json. */
export interface LogEntry {
  step: 'prepare' | 'run' | 'publish' | 'workshop';
  stream: 'stdout' | 'stderr';
  text: string;
  /** Short container id, so a re-attached follower knows how many lines it already has. */
  container?: string;
}

export interface Installation {
  id: number;
  account: string;
  repositorySelection: string;
  approved: boolean;
}

export interface LoginResponse {
  ok?: boolean;
  /** First sign-in: scan this with an authenticator app, then sign in again with a code. */
  enroll?: { secret: string; uri: string };
}

/** GET /api/sync: what the GitHub sync is doing (scheduled, Sync now or Refresh). In memory, so it resets on restart. */
export interface SyncProgress {
  /** requested: a click was received. waiting: queued behind the pass that's running. */
  state: 'idle' | 'requested' | 'waiting' | 'running';
  kind: 'sync' | 'refresh' | 'scheduled';
  /** sync: done/total count repositories. usage (Refresh only): allowance checks. allocate (Refresh only): starting work. */
  phase: 'sync' | 'usage' | 'allocate' | null;
  /** The repository being synced. */
  repo: string | null;
  done: number;
  total: number;
  requestedAt: number | null;
  lastFinishedAt: number | null;
  /** The sync failures of the last pass, if any. */
  lastError: string | null;
}

/** An open pull request from someone else on a repository (GET /repos/{id}/pull-requests). */
export interface OutsidePullView {
  number: number;
  title: string;
  url: string;
  author: string;
  /** The fork's full name; null for a branch in this repository. */
  headRepo: string | null;
  headRef: string;
  headSha: string;
  draft: boolean;
  /** The Workshop ticket while the current head is approved, in Workshop or on GitHub; null when it isn't. */
  ticketId: number | null;
  /** Approved in Workshop (true), on GitHub (false), or not approved (null). */
  approvedInWorkshop: boolean | null;
  /** The GitHub reviewer, when approved on GitHub. */
  approvedBy: string | null;
}

/** A ticket in a batch to load. A dep is another ticket's `id`, or "#123" for an issue already on GitHub. */
export interface BatchTicket {
  id: string;
  title: string;
  body: string;
  deps: string[];
  labels?: string[];
}

/** How loading one batch ticket went. */
export interface BatchTicketLoad {
  /** The issue it became. */
  number?: number;
  url?: string;
  /** When the create was sent, until its number is stored: a restart looks for the issue instead of opening another. */
  creating?: number;
  /** Deps linked so far: batch ids or #numbers. */
  linked?: string[];
  /** workshop/skip removed, so Workshop works on it. */
  released?: boolean;
}

export type BatchLoadStatus = 'idle' | 'loading' | 'loaded' | 'failed';

/** The ticket batch a task run left in .workshop-tickets/. */
export interface RunBatch {
  /** In load order when the batch is valid, otherwise in file-name order. */
  tickets: BatchTicket[];
  /** Why the batch can't be loaded; empty when it's valid. */
  errors: string[];
  /** Load state by ticket id. */
  load: Record<string, BatchTicketLoad>;
  status: BatchLoadStatus;
  /** Why the last load stopped. */
  error: string | null;
  /** Set while the load waits for GitHub's limits: when it may go on. */
  waitingUntil: number | null;
}

/** The result of validating a batch: the load order (least dependent first), or readable errors. */
export type BatchPlan =
  | { ok: true; order: BatchTicket[]; waves: number; writes: number }
  | { ok: false; errors: string[] };
