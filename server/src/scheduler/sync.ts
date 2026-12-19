import { all, one, run } from '../db.ts';
import { publish } from '../events.ts';
import { deleteMedia } from '../media.ts';
import { getSettings } from '../settings.ts';
import {
  activeRunId,
  blockersOf,
  editLabels,
  getTicket,
  dropOutsidePull,
  isAllowedAuthor,
  isOutsidePull,
  labelsOf,
  lazy,
  partsOf,
  pendingShapeSwitch,
  linkCount,
  linkRef,
  priorityGraph,
  refKey,
  repoRef,
  setBlockers,
  setLinks,
  sourceFor,
  storeOutsidePull,
  vcsFor,
  workedTickets,
  type RepoRow,
  type TicketRow,
} from '../tickets.ts';
import type { RemoteTicket } from '../providers/types.ts';
import { label, moveTo, parseLabels } from '../workflow/labels.ts';
import { raiseAlert } from '../alerts.ts';
import { cleanUpClosedIssue, finishMerged, reviewedCommits, stopAfterClosedPr, trustHead } from './merge.ts';
import { stopRun } from './runner.ts';
import { isRateLimited, isTransient } from './gates.ts';
import { queueOrder } from './loop.ts';

/**
 * Open tickets the sync has just stored that list open blockers it hasn't read yet. Allocation runs during a sync,
 * so these wait in the queue until their blockers are read (or the sync ends).
 */
export const checkingBlockers = new Set<number>();

/** Pulls changed tickets for one repo, then checks pull requests waiting for your review. */
export async function syncRepo(repo: RepoRow) {
  const ref = repoRef(repo);
  // Overlap the window a little: `since` compares update times, and duplicates are harmless upserts.
  const started = new Date(Date.now() - 60_000).toISOString();
  const changed = await sourceFor(repo).listChanged(ref, repo.synced_at);
  const checking: number[] = [];
  try {
    await storeChanged(repo, changed, checking);
    await closeFinishedSplits(repo);
    const complete = await syncBlockers(repo, changed);
    await syncReviews(repo);
    await syncOutsidePulls(repo);
    await switchShapes(repo);
    if (complete) run('UPDATE repos SET synced_at = ? WHERE id = ?', started, repo.id);
  } finally {
    // A failed or rate-limited sync leaves the stored holds as they were, as before this set existed.
    for (const id of checking) checkingBlockers.delete(id);
    // Even after a failure part way: the tickets stored so far must reach the views and the cached priority graph.
    if (changed.length) publish('tickets');
  }
}

/** Upserts the listed tickets, stopping runs on tickets that were closed or skipped, and tidies up closed ones. */
async function storeChanged(repo: RepoRow, changed: RemoteTicket[], checking: number[]) {
  for (const t of changed) {
    if (!isAllowedAuthor(t.author, repo)) continue;
    const existing = one<TicketRow>('SELECT * FROM tickets WHERE repo_id = ? AND number = ?', repo.id, t.number);
    // Removing workshop/failed is how you ask Workshop to try again.
    const retry = existing && labelsOf(existing).includes(label.failed) && !t.labels.includes(label.failed);
    run(
      `INSERT INTO tickets (repo_id, number, node_id, title, body, url, author, state, labels, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo_id, number) DO UPDATE SET node_id = excluded.node_id, title = excluded.title, body = excluded.body,
         url = excluded.url, state = excluded.state, labels = excluded.labels, updated_at = excluded.updated_at,
         created_at = COALESCE(excluded.created_at, tickets.created_at)
         ${retry ? ', failures = 0' : ''}`,
      repo.id,
      t.number,
      t.nodeId ?? null,
      t.title,
      t.body,
      t.url,
      t.author,
      t.state,
      JSON.stringify(t.labels),
      t.updatedAt,
      t.createdAt ?? null,
    );
    // In the same synchronous step as the upsert, so no allocation pass sees the ticket before it's held.
    const row = one<TicketRow>('SELECT * FROM tickets WHERE repo_id = ? AND number = ?', repo.id, t.number)!;
    if (t.state === 'open' && t.openBlockers && row.blocked_by === '[]') {
      checkingBlockers.add(row.id);
      checking.push(row.id);
    }
    const stopReason = t.state === 'closed' ? 'The ticket was closed.' : t.labels.includes(label.skip) ? `The ticket was labelled ${label.skip}.` : null;
    const active = existing && stopReason ? activeRunId(existing.id) : null;
    if (active) await stopRun(active, stopReason!, false);
    if (existing?.state === 'open' && t.state === 'closed') {
      deleteMedia(existing.id); // before the tidy-up, so it happens even if that throws
      try {
        await cleanUpClosedIssue(getTicket(existing.id)!);
      } catch (err) {
        // The row is already closed, so this isn't retried; the alert says what to tidy by hand.
        raiseAlert('warning', 'close-cleanup', `Couldn't tidy up after ${repo.full_name}#${t.number} was closed: ${(err as Error).message}`, `ticket:${existing.id}`);
      }
    }
  }
}

/**
 * A ticket Workshop broke into smaller ones is finished when every one of them is closed: Workshop then closes it,
 * so tickets that wait for it are released. Before the blockers are read, so they are released in the same sync.
 * A part that was itself broken down closes the same way first, and its parent on a later sync.
 */
export async function closeFinishedSplits(repo: RepoRow) {
  const parents = all<TicketRow>("SELECT * FROM tickets WHERE repo_id = ? AND state = 'open' AND parts IS NOT NULL AND parts != '[]'", repo.id);
  for (const t of parents) {
    if (!labelsOf(t).includes(label.split)) continue; // still being opened, or you took the label off to keep it
    const parts = partsOf(t);
    const closed = parts.filter((p) => one<{ state: string }>('SELECT state FROM tickets WHERE repo_id = ? AND number = ?', repo.id, p.number)?.state === 'closed');
    if (!parts.length || closed.length !== parts.length) continue;
    try {
      const source = sourceFor(repo);
      await source.close(repoRef(repo), t.number);
      run("UPDATE tickets SET state = 'closed' WHERE id = ?", t.id);
      deleteMedia(t.id);
      publish('tickets');
      await source.comment(repoRef(repo), t.number, `Every ticket this one was broken into is closed (${parts.map((p) => `#${p.number}`).join(', ')}), so Workshop closed it.`);
    } catch (err) {
      raiseAlert('warning', 'split-close', `Couldn't close ${repo.full_name}#${t.number} after its parts were finished: ${(err as Error).message}`, `ticket:${t.id}`);
    }
  }
}

/**
 * Tickets moved onto a repository's new pipeline shape per sync, and per hour across syncs. Each move is two writes on
 * GitHub (add the new stage label, remove the old), and GitHub allows about 80 writes a minute and 500 an hour before
 * its secondary rate limit, which would hold every launch. 60 an hour is 120 writes, leaving room for the agents' own,
 * and still moves tickets faster than agents start on them, so the ones next in the queue are always moved in time.
 */
export const SHAPE_SWITCHES_PER_SYNC = 20;
export const SHAPE_SWITCHES_PER_HOUR = 60;
/** When each recent move happened, for the hourly budget. */
const switchedAt: number[] = [];
export const resetShapeSwitches = () => void (switchedAt.length = 0);

/**
 * After the repository's pipeline shape changes, moves the classified tickets that no agent has worked on since the
 * Classifier onto the new shape (`pendingShapeSwitch`): the stage label first, then the stored shape. Until then the
 * queue holds them, so the old shape's first agent never starts on one. They move in queue order (`queueOrder`), so
 * the next tickets to run move first and the rest are backfilled within the per-sync and hourly budgets. A failure
 * leaves that ticket for the next sync; a rate limit ends the round.
 */
async function switchShapes(repo: RepoRow) {
  const rows = all<TicketRow>("SELECT * FROM tickets WHERE repo_id = ? AND state = 'open' AND COALESCE(pipeline_shape, 'staged') != ? ORDER BY id", repo.id, repo.pipeline_shape);
  if (!rows.length) return;
  const now = Date.now();
  while (switchedAt.length && switchedAt[0] <= now - 3600_000) switchedAt.shift();
  const budget = Math.min(SHAPE_SWITCHES_PER_SYNC, SHAPE_SWITCHES_PER_HOUR - switchedAt.length);
  if (budget <= 0) return;
  // Tickets the queue doesn't list (out of scope, say) go after it, oldest first.
  const rank = new Map(queueOrder(repo.id).map((id, i) => [id, i]));
  rows.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || a.id - b.id);
  const worked = lazy(workedTickets);
  let moved = 0;
  for (const t of rows) {
    if (moved >= budget) break;
    const stage = pendingShapeSwitch(t, repo, worked);
    if (!stage) continue;
    try {
      const { add, remove } = moveTo(labelsOf(t), stage);
      await editLabels(t, add, remove);
      run('UPDATE tickets SET pipeline_shape = ? WHERE id = ?', repo.pipeline_shape, t.id);
      switchedAt.push(Date.now());
      moved++;
    } catch (err) {
      console.warn(`Couldn't move ${repo.full_name}#${t.number} to the ${repo.pipeline_shape} pipeline shape: ${(err as Error).message}`);
      if (isRateLimited(err)) break;
    }
  }
  if (moved) publish('tickets');
}

/** Held tickets re-read per repo per sync, beyond those you prioritised or pushed. */
export const HELD_CHECKS_PER_SYNC = 100;
/** Tickets whose links were never read, read per repo per sync, so the Dependencies page fills in over time. */
export const LINK_BACKFILL_PER_SYNC = 20;

/**
 * Open blockers decide whether a ticket is held. The list's count says which tickets not yet held need a look;
 * those are all read, so nothing blocked gets launched. Held tickets are re-read because closing a blocker may not
 * touch their update time, but there can be thousands, so each sync reads first every ticket you prioritised or
 * pushed, then up to HELD_CHECKS_PER_SYNC more: those with a blocker Workshop has seen close, then the least recently
 * read. The cap matters when many blockers close at once: reads are one at a time. Allocation doesn't wait for them;
 * newly blocked tickets not yet read wait in the queue as "Checking what it depends on" (see `checkingBlockers`).
 *
 * Every read also stores the ticket's full list of links (open and closed) for the Dependencies page. Two more groups
 * are read for that alone: listed tickets whose total link count differs from what's stored, then up to
 * LINK_BACKFILL_PER_SYNC tickets never read, closed ones included. A temporary failure to read a changed count hands
 * the ticket to the backfill, since the sync moves on and won't list it again; a permanent one (404) marks it read.
 *
 * A failure for one ticket keeps its stored hold; a rate limit ends the round. Returns false when GitHub's rate limit
 * stopped it before every newly blocked ticket was read, so the next sync lists them again.
 */
async function syncBlockers(repo: RepoRow, changed: RemoteTicket[]): Promise<boolean> {
  const source = sourceFor(repo);
  const ref = repoRef(repo);
  const fresh: TicketRow[] = [];
  const recount: TicketRow[] = [];
  for (const t of changed) {
    const row = one<TicketRow>('SELECT * FROM tickets WHERE repo_id = ? AND number = ?', repo.id, t.number);
    if (!row) continue;
    if (t.state === 'open' && t.openBlockers && row.blocked_by === '[]') fresh.push(row);
    if (t.totalBlockers !== undefined && t.totalBlockers !== linkCount(row.id)) recount.push(row);
  }
  const closed = new Set(
    all<{ ref: string }>("SELECT lower(r.full_name) || '#' || t.number AS ref FROM tickets t JOIN repos r ON r.id = t.repo_id WHERE t.state = 'closed'").map((r) => r.ref),
  );
  const looksFree = (t: TicketRow) => blockersOf(t).some((b) => closed.has(refKey(b, repo.full_name)));
  const held = all<TicketRow>(
    "SELECT * FROM tickets WHERE repo_id = ? AND state = 'open' AND blocked_by != '[]' ORDER BY COALESCE(blockers_checked_at, 0), id",
    repo.id,
  );
  const graph = priorityGraph();
  const isYours = (t: TicketRow) => t.prioritised || t.push || graph.prioritisedFor(t, repo).length > 0;
  const yours = held.filter(isYours);
  const rest = held.filter((t) => !isYours(t));
  const capped = [...rest.filter(looksFree), ...rest.filter((t) => !looksFree(t))].slice(0, HELD_CHECKS_PER_SYNC);
  const holds = [...yours, ...fresh, ...capped];
  const seen = new Set(holds.map((t) => t.id));
  const recounts = recount.filter((t) => !seen.has(t.id) && seen.add(t.id));
  const backfill = all<TicketRow>(
    "SELECT * FROM tickets WHERE repo_id = ? AND kind = 'issue' AND links_checked_at IS NULL ORDER BY state = 'closed', number DESC LIMIT ?",
    repo.id,
    LINK_BACKFILL_PER_SYNC + seen.size,
  ).filter((t) => !seen.has(t.id)).slice(0, LINK_BACKFILL_PER_SYNC);
  const targets = [...holds, ...recounts, ...backfill];
  // A changed count that isn't read goes to the backfill, which retries it on a later sync: the sync moves on and
  // won't list it again. That holds whichever group read it.
  const recounted = new Set(recount.map((t) => t.id));
  const retryLater = (ts: TicketRow[]) => {
    for (const t of ts) if (recounted.has(t.id)) run('UPDATE tickets SET links_checked_at = NULL WHERE id = ?', t.id);
  };
  let linksChanged = false;
  try {
    for (const [i, t] of targets.entries()) {
      try {
        const links = await source.blockers(ref, t.number);
        // Re-read the row: a Classifier run may have set the hold while the request was in flight.
        const current = getTicket(t.id) ?? t;
        if (setLinks(current, links)) linksChanged = true;
        setBlockers(current, links.filter((l) => l.state === 'open').map((l) => linkRef(l, repo)));
        run('UPDATE tickets SET blockers_checked_at = ? WHERE id = ?', Date.now(), t.id);
      } catch (err) {
        console.warn(`Couldn't read the blockers of ${repo.full_name}#${t.number}: ${(err as Error).message}`);
        if (isTransient(err)) retryLater([t]);
        // A read that can't succeed (a deleted or moved issue) counts as done, so the backfill moves past it.
        else run('UPDATE tickets SET links_checked_at = COALESCE(links_checked_at, ?) WHERE id = ?', Date.now(), t.id);
        if (isRateLimited(err)) {
          retryLater(targets.slice(i + 1));
          return i >= yours.length + fresh.length;
        }
      } finally {
        checkingBlockers.delete(t.id); // read or failed: its stored hold applies again
      }
    }
    return true;
  } finally {
    if (linksChanged) publish('tickets');
  }
}

/**
 * Reviews land on the pull request, not the issue, so every PR waiting on you is checked each sync.
 * Closed tickets are included: merging on GitHub closes the issue (through "Closes #n") before we look.
 */
async function syncReviews(repo: RepoRow) {
  const vcs = vcsFor(repo);
  const ref = repoRef(repo);
  const authors = getSettings().authors;
  const tickets = all<TicketRow>("SELECT * FROM tickets WHERE repo_id = ? AND pr_number IS NOT NULL AND kind = 'issue'", repo.id);
  let touched = false;
  for (const t of tickets) {
    try {
      const state = parseLabels(labelsOf(t));
      if (state.skip && t.state === 'open') continue; // you took it out of Workshop
      if (state.stage !== 'pr-review' && state.stage !== 'merge') continue;
      if (state.stage === 'pr-review' && state.needsInfo && t.state === 'open') continue;
      const pr = await vcs.pullRequestState(ref, t.pr_number!, authors);
      // Recorded first, so "Needs you" reflects the review even before the label change lands.
      // A known conflict on a ticket waiting to merge stays: the queue starts the Merge agent on it, and the
      // review decision would hide it. Requested changes still win, since they send the ticket back.
      const keepConflict = state.stage === 'merge' && t.pr_status === 'conflict' && pr.decision !== 'changes_requested';
      const status = pr.state === 'open' ? (keepConflict ? 'conflict' : (pr.decision ?? 'review')) : pr.state;
      if (status !== t.pr_status) touched = true;
      run('UPDATE tickets SET pr_status = ? WHERE id = ?', status, t.id);
      let move: ReturnType<typeof moveTo> | null = null;
      if (pr.state === 'merged') await finishMerged(t);
      else if (t.state === 'closed') move = moveTo(labelsOf(t), null); // you closed the issue: stop quietly
      else if (pr.state === 'closed') {
        const active = activeRunId(t.id); // a Merge agent may be resolving a conflict on that PR
        if (active) await stopRun(active, 'The pull request was closed.', false);
        await stopAfterClosedPr(t);
      }
      else if (pr.decision === 'changes_requested' && (state.stage === 'pr-review' || repo.merge_without_review)) move = moveTo(labelsOf(t), 'reclassify');
      else if (state.stage === 'merge') continue; // still open: the merge step handles it
      else if (pr.decision === 'approved' || repo.merge_without_review) move = moveTo(labelsOf(t), 'merge');
      if (move) await editLabels(t, move.add, move.remove);
    } catch (err) {
      // One failing pull request mustn't stop the others from being checked.
      console.warn(`Couldn't check the pull request of ${repo.full_name}#${t.number}: ${(err as Error).message}`);
    }
  }
  if (touched) publish('tickets');
}

/** The `updated_at` last read for each open pull request from someone else, by `repo id#number`: reviews are re-read only when it changes. */
export const seenPulls = new Map<string, string>();

/**
 * Pull requests from other people that you approved. A pull request is approved when the latest approving or
 * changes-requested review of its current head commit, by one of your authors, is an approval. The row exists only
 * while that holds: it's dropped when the head moves, changes are requested, or the pull request is closed. Workshop's
 * own pull requests (branches under `workshop/`, task branches `workshop/task-*` included) are skipped by branch, not author: with a token they're yours.
 */
async function syncOutsidePulls(repo: RepoRow) {
  const vcs = vcsFor(repo);
  const ref = repoRef(repo);
  const authors = getSettings().authors;
  const pulls = await vcs.listPullRequests(ref);
  const open = new Set(pulls.map((p) => p.number));
  let touched = false;
  /** Takes off Workshop's labels and drops the row, if there is one. */
  const lose = async (number: number, labels: string[], row: TicketRow | undefined) => {
    if (await dropOutsidePull(repo, number, labels, row)) touched = true;
  };
  for (const pull of pulls) {
    if (!isOutsidePull(pull)) continue;
    const key = `${repo.id}#${pull.number}`;
    try {
      const row = one<TicketRow>("SELECT * FROM tickets WHERE repo_id = ? AND number = ? AND kind = 'pr'", repo.id, pull.number);
      if (row && pull.headSha !== row.approved_sha && !(await trustHead(row, pull.headSha))) {
        await lose(pull.number, pull.labels, row);
        seenPulls.delete(key);
        continue;
      }
      if (pull.updatedAt === (row?.updated_at ?? seenPulls.get(key))) {
        if (row) await editLabels(row, [label.stage('merge')], []); // retries a label edit that failed last time
        continue;
      }
      if (row?.approved_here) {
        // Approved in Workshop: no GitHub review backs it. Adding the label changed updated_at, so refresh the row and keep it.
        const stored = storeOutsidePull(repo, pull, { by: null, here: true });
        touched = true;
        await editLabels(stored, [label.stage('merge')], []);
        seenPulls.set(key, pull.updatedAt);
        continue;
      }
      const approver = await vcs.approvedBy(ref, pull.number, row ? reviewedCommits(row) : [pull.headSha], authors);
      if (approver) {
        const stored = storeOutsidePull(repo, pull, { by: approver, here: false });
        touched = true;
        await editLabels(stored, [label.stage('merge')], []);
      } else if (row) await lose(pull.number, pull.labels, row);
      else await lose(pull.number, pull.labels, undefined); // a label someone added by hand, with no approval behind it
      seenPulls.set(key, pull.updatedAt);
    } catch (err) {
      console.warn(`Couldn't check the pull request ${repo.full_name}#${pull.number}: ${(err as Error).message}`);
    }
  }
  // Closed, or merged by someone else: nothing of Workshop's stays on it.
  for (const row of all<TicketRow>("SELECT * FROM tickets WHERE repo_id = ? AND kind = 'pr' AND state = 'open'", repo.id)) {
    if (open.has(row.number)) continue;
    try {
      await lose(row.number, labelsOf(row), row);
    } catch (err) {
      console.warn(`Couldn't clear the labels of ${repo.full_name}#${row.number}: ${(err as Error).message}`);
      run('DELETE FROM tickets WHERE id = ?', row.id); // it's gone on GitHub: don't keep the row
      touched = true;
    }
    seenPulls.delete(`${repo.id}#${row.number}`);
  }
  if (touched) publish('tickets');
}
