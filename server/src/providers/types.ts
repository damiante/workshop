// Every external tool sits behind one of these interfaces. Adding GitLab, Jira or another runtime
// means a new folder under providers/ implementing the relevant interface, plus its ProviderInfo.
import type { AgentName, Billing } from '../api-types.ts';

export interface RepoRef {
  fullName: string;
  defaultBranch: string;
  private: boolean;
  url: string;
}

export interface LabelDef {
  name: string;
  color: string;
  description: string;
}

/** An open pull request, as listed. */
export interface RemotePullRequest {
  number: number;
  nodeId?: string;
  title: string;
  body: string;
  author: string;
  url: string;
  labels: string[];
  updatedAt: string;
  createdAt?: string;
  headRef: string;
  /** The fork's full name; null for a branch in the same repository; undefined when the fork was deleted. */
  headRepo: string | null | undefined;
  headSha: string;
  maintainerCanModify: boolean;
  draft: boolean;
}

export interface RemoteTicket {
  number: number;
  nodeId?: string;
  title: string;
  body: string;
  state: 'open' | 'closed';
  author: string;
  labels: string[];
  url: string;
  updatedAt: string;
  createdAt?: string;
  /** How many open tickets block this one. Undefined means the source didn't say. */
  openBlockers?: number;
  /** How many tickets block this one, open and closed. Undefined means the source didn't say. */
  totalBlockers?: number;
}

/** A ticket Workshop just opened, from the reply to the request that opened it. Fields the source didn't return are left out. */
export interface CreatedTicket {
  number: number;
  url: string;
  nodeId?: string;
  author?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** Another ticket this one is linked to. `repo` is the full name. */
export interface TicketLink {
  repo: string;
  number: number;
  state: 'open' | 'closed';
  url: string;
  title?: string;
}

/** An image in ticket text: a fetchable URL and the key that identifies it across URL shapes. */
export interface ImageRef {
  url: string;
  key: string;
}

export interface TicketComment {
  author: string;
  body: string;
  createdAt: string;
  images?: ImageRef[];
}

/** Project-management tool (GitHub Issues first). */
export interface TicketSource {
  /** The identity Workshop posts as, so its own comments stay in agent context. */
  selfLogin(): string;
  /** Tickets changed since `since` (ISO time), or all open tickets when `since` is null. */
  listChanged(repo: RepoRef, since: string | null): Promise<RemoteTicket[]>;
  comments(repo: RepoRef, number: number): Promise<TicketComment[]>;
  /** The images in the ticket's own text. Their links expire quickly, so download them straight away. */
  ticketImages(repo: RepoRef, number: number): Promise<ImageRef[]>;
  setLabels(repo: RepoRef, number: number, add: string[], remove: string[]): Promise<void>;
  comment(repo: RepoRef, number: number, body: string): Promise<void>;
  /** Defaults to completed. */
  close(repo: RepoRef, number: number, reason?: 'completed' | 'not_planned'): Promise<void>;
  ensureLabels(repo: RepoRef, labels: LabelDef[]): Promise<void>;
  /** The tickets this one is blocked by, open and closed. */
  blockers(repo: RepoRef, number: number): Promise<TicketLink[]>;
  /** Marks `blocker` (a ticket in the same repo) as blocking `number`. Idempotent. Returns the blocker. */
  addBlocker(repo: RepoRef, number: number, blocker: number): Promise<TicketLink>;
  /** Opens a ticket as Workshop's own identity. */
  createTicket(repo: RepoRef, t: { title: string; body: string; labels: string[] }): Promise<CreatedTicket>;
}

export interface GitAccess {
  /** Clone/push URL with a short-lived credential embedded. Never stored. */
  url: string;
  /** The same URL without credentials, kept as the clone's remote. */
  cleanUrl: string;
  name: string;
  email: string;
}

/** What an agent on a task gets to work with the repository's issues, pull requests and Actions. */
export interface AgentAccess {
  token: string;
  /** When the token stops working (epoch ms), so Workshop can replace it first. Null for one that Workshop didn't make and can't replace. */
  expiresAt: number | null;
  /** What the token may do on the repository, by GitHub's permission names. Null when Workshop can't tell. */
  permissions: Record<string, 'read' | 'write'> | null;
}

export type Mergeability = 'clean' | 'conflict' | 'behind' | 'blocked' | 'unknown';

export interface PullRequestState {
  number: number;
  url: string;
  state: 'open' | 'closed' | 'merged';
  headSha: string;
  mergeable: Mergeability;
  /** Latest review of the current head commit by an allowed reviewer. */
  decision: 'approved' | 'changes_requested' | null;
}

export interface ReviewFeedback {
  author: string;
  body: string;
  path?: string;
  line?: number;
  images?: ImageRef[];
}

/** What the default branch's rules mean for merging without a human review. */
export interface MergeRules {
  /** An approving review is required and Workshop can't bypass it. */
  reviewRequired: boolean;
  /** At least one status check must pass before merging. */
  checksRequired: boolean;
  /** Things that couldn't be read, phrased to follow "Workshop couldn't check …". Empty when everything was read. */
  unknown: string[];
}

/** Where an outside pull request's head lives. */
export interface OutsidePull {
  /** The fork's full name; null for a branch in the base repository. */
  headRepo: string | null;
  maintainerCanModify: boolean;
}

export interface BranchState {
  ahead: number;
  behind: number;
  subjects: string[];
}

/** Version-control host (GitHub first). */
export interface VcsHost {
  listRepos(): Promise<RepoRef[]>;
  /** When the host's API rate limit, last reported as hit, resets; null when it isn't limited now. */
  rateLimitedUntil?(): number | null;
  /** Logins of people (not bots) who have committed to the repository, most commits first, at most 100. */
  contributors(repo: RepoRef): Promise<string[]>;
  /** The user's login as the host spells it, or null when no such user exists. */
  findUser(repo: RepoRef, login: string): Promise<string | null>;
  createBranch(repo: RepoRef, branch: string, ticket: { number: number; nodeId?: string }): Promise<void>;
  gitAccess(repo: RepoRef, write: boolean): Promise<GitAccess>;
  /** A token for an agent on a task. Null when signed in with a personal access token and none was added for agents. */
  agentAccess(repo: RepoRef): Promise<AgentAccess | null>;
  /** Why Workshop can't push to this pull request's head branch, phrased to follow "because"; null when it can. A reason means Workshop carries the pull request on a branch of its own instead. */
  pullRequestPushBlock(pr: OutsidePull): string | null;
  /** Write access whose url points at the repository the pull request's head lives in. Throws when `pullRequestPushBlock` gives a reason. */
  gitAccessForPullRequest(repo: RepoRef, pr: OutsidePull): Promise<GitAccess>;
  fileUrl(repo: RepoRef, branch: string, path: string): string;
  /** The files directly inside folder `path` on `ref`, by name (subfolders are skipped). Null when the folder doesn't exist. */
  readFolder(repo: RepoRef, ref: string, path: string): Promise<Record<string, Buffer> | null>;
  findPullRequest(repo: RepoRef, branch: string): Promise<number | null>;
  openPullRequest(repo: RepoRef, p: { branch: string; title: string; body: string }): Promise<{ number: number; url: string }>;
  updatePullRequest(repo: RepoRef, number: number, body: string): Promise<void>;
  commentOnPullRequest(repo: RepoRef, number: number, body: string): Promise<void>;
  closePullRequest(repo: RepoRef, number: number): Promise<void>;
  /** Missing branches are ignored. */
  deleteBranch(repo: RepoRef, branch: string): Promise<void>;
  pullRequestState(repo: RepoRef, number: number, reviewers: string[]): Promise<PullRequestState>;
  /** Open pull requests, every page. */
  listPullRequests(repo: RepoRef): Promise<RemotePullRequest[]>;
  /** One pull request in any state; null when there's no such pull request. */
  pullRequest(repo: RepoRef, number: number): Promise<(RemotePullRequest & { state: 'open' | 'closed' | 'merged' }) | null>;
  /** Who approved: the latest approving or changes-requested review of any of `commits` by one of `reviewers`, when that's an approval. A comment review never counts. */
  approvedBy(repo: RepoRef, number: number, commits: string[], reviewers: string[]): Promise<string | null>;
  reviewFeedback(repo: RepoRef, number: number, reviewers: string[]): Promise<ReviewFeedback[]>;
  requestReview(repo: RepoRef, number: number, login: string): Promise<void>;
  /** Merge the base branch into the PR branch server-side (no conflicts). With `expectedHeadSha`, refused when the head has moved. */
  updateBranch(repo: RepoRef, number: number, expectedHeadSha?: string): Promise<void>;
  /** Squash-merge by default; `'merge'` makes a merge commit. With `sha`, refused (merged: false) when the head isn't that commit. */
  merge(repo: RepoRef, number: number, sha?: string, method?: 'squash' | 'merge'): Promise<{ merged: boolean; message?: string; sha?: string; url?: string }>;
  /** Whether `sha` is GitHub's update of a pull request from `from`, made by Workshop: a merge with `from` as first parent, signed by GitHub, authored by Workshop's account. */
  isOwnUpdate(repo: RepoRef, sha: string, from: string): Promise<boolean>;
  /** How `branch` stands against the default branch, with the first line of each of its own commits, oldest first. */
  branchState(repo: RepoRef, branch: string): Promise<BranchState>;
  /** Files and lines changed on `head` since it left `base`. Optional: not every host can say. */
  diffStats?(repo: RepoRef, base: string, head: string): Promise<{ files: number; additions: number; deletions: number }>;
  /** Merge the default branch into `branch` server-side. */
  mergeDefaultInto(repo: RepoRef, branch: string): Promise<'merged' | 'conflict'>;
  /** Put `branch`'s files on the default branch as one commit. Refused (`ok: false`) unless `branch` holds everything on the default branch. */
  pushToDefault(repo: RepoRef, branch: string, message: string): Promise<{ ok: true; sha: string; url: string } | { ok: false; message: string }>;
  /** The rules on the default branch that affect merging. */
  mergeRules(repo: RepoRef): Promise<MergeRules>;
}

export interface HostSpecs {
  name: string;
  cpus: number;
  memoryMb: number;
  os: string;
  arch: string;
  version: string;
}

export interface StepSpec {
  image: string;
  /** Replaces the image's entrypoint, for a step that isn't one of the agent image's own. */
  entrypoint?: string[];
  cmd: string[];
  env: Record<string, string>;
  /** Files written into the container before it starts (path → content). Names ending in "/" are folders. */
  files?: Record<string, string | Buffer>;
  /** Files outside the volume (absolute path → content): they go with the container, and no other step sees them. */
  privateFiles?: Record<string, string>;
  volume?: string;
  /** Other volumes on the host, by name, and where each is mounted. */
  mounts?: { volume: string; target: string }[];
  labels: Record<string, string>;
  cpus?: number;
  memoryMb?: number;
}

export interface LogLine {
  stream: 'stdout' | 'stderr';
  text: string;
}

export interface ContainerState {
  running: boolean;
  exitCode: number;
  oomKilled: boolean;
}

/** Somewhere agent containers run (Docker first). */
export interface Environment {
  ping(): Promise<void>;
  describe(): Promise<HostSpecs>;
  ensureImage(image: string): Promise<void>;
  /** An image's labels; empty when the image isn't on the host. */
  imageLabels(image: string): Promise<Record<string, string>>;
  /** An image's id; null when the image isn't on the host. */
  imageId(image: string): Promise<string | null>;
  /** Builds a context (file name → content, with a Dockerfile at its root) into `tag`, passing each output line to `onLine`. Throws with the build's error. */
  build(p: { tag: string; files: Record<string, Buffer>; args: Record<string, string>; labels: Record<string, string>; onLine: (text: string) => void }): Promise<void>;
  createVolume(name: string, labels: Record<string, string>): Promise<void>;
  removeVolume(name: string): Promise<void>;
  /** Creates and starts a container; returns its id. */
  start(spec: StepSpec): Promise<string>;
  /** Writes files into a running container's own filesystem (absolute path → content), replacing any that exist. */
  putFiles(id: string, files: Record<string, string>): Promise<void>;
  /** Streams the container's log lines, skipping the first `skip`, until the container stops. */
  follow(id: string, skip: number, onLine: (line: LogLine) => void): Promise<void>;
  wait(id: string): Promise<ContainerState>;
  inspect(id: string): Promise<ContainerState | null>;
  kill(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  /**
   * A tar archive of `path` on a run's volume, read through a throwaway container. Null when the path
   * doesn't exist. Throws when the archive would be larger than `maxBytes`.
   */
  readArchive(p: { image: string; volume: string; path: string; labels: Record<string, string>; maxBytes: number }): Promise<Buffer | null>;
  list(labels: Record<string, string>): Promise<{ id: string; labels: Record<string, string>; running: boolean }[]>;
}

export interface ModelInfo {
  id: string;
  label: string;
}

/** An AI model provider and the agent runtime that uses it (Claude Code first). */
/** What a provider changes about a step when its agent isn't Claude Code, which the agent image's entrypoint runs. */
export interface StepOverride {
  entrypoint: string[];
  cmd: string[];
  env: Record<string, string>;
  mounts: { volume: string; target: string }[];
}

/** The models a connection was last found to offer, by how they are billed: a plan and an API key on one connection can differ. */
export interface FoundModels {
  subscription?: ModelInfo[];
  api?: ModelInfo[];
  /** Models the subscription only answers for extra money: left out, and not tried again by the daily check, since trying costs too. */
  credits?: string[];
}

export interface ModelProvider {
  /** The models it offers with this billing, or with any: what was found, or the built-in list before that, plus the connection's extra IDs. */
  models(billing?: Billing): ModelInfo[];
  /** A step that prints which models the subscription offers, as one `workshop_models` line. `skip` names models not to try. */
  modelsStep?(skip: string[]): Omit<StepOverride, 'mounts'> & Partial<Pick<StepOverride, 'mounts'>>;
  /** The models its API key can use. */
  apiModels?(): Promise<ModelInfo[]>;
  billing(): Billing[];
  /** Environment for the agent container; credentials for exactly one billing mode. */
  launchEnv(billing: Billing): Record<string, string>;
  /** Its own way to run the agent (`run`) or read the plan's usage (`probe`); without it, the image's entrypoint does both. */
  step?(kind: 'run' | 'probe'): StepOverride;
  /** How many runs may use the connection at once, when it has a limit of its own. */
  limit?(): number;
  /** The agents whose runs it takes whenever it is free, whatever model they are set to. */
  roles?(): AgentName[];
  /** The model such a run uses, given the agent's own. */
  model?(own?: string | null): string;
  /**
   * How to put one question, with no tools, to its smallest model in a throwaway container: the command, with its
   * credential in the environment. The reply comes back as the `result` of Claude Code's stream-json.
   */
  ask(billing: Billing, system: string, prompt: string): StepOverride;
}
