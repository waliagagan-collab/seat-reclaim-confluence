// Every retry request (InvocationError) carries retryData: Forge's runtime fails one without it (seen November 2026).
import { createHash } from 'node:crypto';
import { Queue, InvocationError, InvocationErrorCode } from '@forge/events';
import { fetchContentPage, verifyCandidate, fetchUserGroups, newVersionCache, PRODUCT } from './lib/confluence.js';
import {
  SHARDS,
  getScanState,
  setScanState,
  markActive,
  getShardUsers,
  getShardActive,
  appendDormant,
  buildReport,
  clearRun,
} from './lib/store.js';
import { isWaiting, waitStep } from './lib/hourly-limit.js';
import { openScan, closeRun, stopOf, mustWait } from './lib/limit.js';
import { sweepPaysOff, SWEEP_LOOKBACK_PAGES } from './lib/scan.js';

const queue = new Queue({ key: 'scan-queue' });

/**
 * The scan is a state machine driven by the async event queue:
 *
 *   (directory, in the resolver as the admin) -> content -> verify -> finalize
 *
 * Listing who holds a seat, and which groups grant Confluence, happens before
 * the first event, in src/index.js, because those reads must run as the
 * admin. Each invocation here does a bounded slice, commits its cursor, and
 * re-queues itself. Work inside a slice is accumulated in memory and written
 * to storage ONCE at the end, so a slice costs a handful of storage
 * operations, not hundreds. If a slice dies mid-way, the next event resumes
 * from the last committed cursor; every write is idempotent, so replaying is
 * safe.
 *
 * Confluence's hourly limit (lib/limit.js): each slice is a run of kind
 * 'scan', checked for room before every request. When Confluence's hourly
 * pool is used up (a QuotaError) or this site has used its share of the hour
 * (a ShareError), the slice saves its place as it does for a short 429,
 * records `wait: { until, why }` in the scan state and queues its next event
 * with a delay. An event that arrives before `until` reads nothing from
 * Confluence: it only queues the next one, up to 15 minutes later each time,
 * until the time has passed. A waiting scan is never "stuck" (isStale in
 * lib/scan.js) and never starts again from zero.
 */
// Forge stops a chain of queue events after 1,000 pushes, so a slice does as
// much as its time allows: the manifest gives the function 300 seconds. One
// user can cost about a hundred calls, so a slice stops itself at 220 and
// keeps 80 seconds for the user it is on. The counts below only bound what
// one slice holds in memory before it writes.
const SLICE = {
  contentPages: 75,
  verifyUsers: 200,
  softBudgetMs: 220_000, // stop early; the manifest gives the function 300s
};
const CONTENT_PAGE = 50;
const MAX_CONTENT_PAGES = 400; // sweep ceiling; verify makes a partial sweep harmless
const MAX_TRANSIENT_RETRIES = 6;

export const SWEEP_TRUNCATED_WARNING =
  `This site had more than ${MAX_CONTENT_PAGES * CONTENT_PAGE} pages, posts, comments or files modified in the window, so the activity sweep stopped at the most recent ${MAX_CONTENT_PAGES * CONTENT_PAGE}. Every remaining user was still verified individually against all content the app can see, so the list is unaffected — the scan just took longer.`;

export const unverifiedWarning = (n) =>
  `${n} ${n === 1 ? 'user contributes' : 'users contribute'} to more content than the check can examine, or to a whiteboard or database (apps cannot read who edited those), so ${n === 1 ? 'that user was' : 'they were'} counted as active rather than risk a wrong name on the list.`;

export const GROUPS_UNREADABLE_WARNING =
  "The app could not read users' groups during the scan, so each person's groups are read live when you reclaim.";

const now = () => Date.now();
const overBudget = (t0) => now() - t0 > SLICE.softBudgetMs;

// @forge/events v2+ invokes a consumer function directly with an AsyncEvent;
// the pushed payload is on `event.body`. Resolvers are not used here.
export async function handler(event) {
  const body = event?.body ?? {};
  const state = await getScanState();
  if (!state || state.status !== 'running' || state.run !== body.run) {
    return; // superseded or cancelled: drop the event, do not re-queue
  }
  // Events are delivered at least once, and two open tabs can both push the
  // first one. Every commit bumps `seq` and sends it with the next event, so
  // a duplicate or late copy is dropped instead of running the slice twice.
  if ((body.seq ?? 0) !== (state.seq ?? 0)) return;
  if (state.phase === 'directory') return; // the resolver is still listing users; it pushes the first event when done

  // Still waiting for the hourly limit or the share: read nothing, look again later.
  if (isWaiting(state.wait, now())) {
    await sleepOn(state);
    return undefined;
  }

  const run = await openScan();
  try {
    let live;
    switch (state.phase) {
      case 'content':
        live = await doContent(state, run);
        break;
      case 'verify':
        live = await doVerify(state, run);
        break;
      case 'finalize':
        live = await doFinalize(state);
        break;
      default:
        return await fail(state, `Unknown scan phase "${state.phase}"`);
    }
    // A cancel or a new scan landed while this slice ran: its scratch writes
    // would otherwise sit in storage for ever. (`null` is different: another
    // copy of this slice committed first and the run goes on, so nothing is
    // deleted.)
    if (live === false) await clearRun(state.run);
    return undefined;
  } catch (err) {
    if (mustWait(err)) {
      // A phase saves its own place before a wait; this is only for one that
      // did not get that far. Nothing was committed, so the wait starts from
      // the last good cursor.
      await waitFor(state, {}, err);
      return undefined;
    }
    if (err.rateLimited) {
      // Progress made before the limit hit was committed by the slice (same
      // seq, no re-queue), so the retried event resumes from there.
      return new InvocationError({
        retryAfter: err.retryAfter,
        retryReason: InvocationErrorCode.FUNCTION_UPSTREAM_RATE_LIMITED,
        retryData: { retry: true },
      });
    }
    // Nothing was committed, so a retry resumes from the last good cursor.
    // Bounded: an outage should surface as a failed scan, not a scan that
    // spins for the whole retention window.
    const retries = event?.retryContext?.retryCount ?? 0;
    if (err.retryable && retries < MAX_TRANSIENT_RETRIES) {
      return new InvocationError({
        retryAfter: 15 * (retries + 1),
        retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
        retryData: { retry: true },
      });
    }
    return fail(state, String(err?.message ?? err));
  } finally {
    await closeRun(run);
  }
}

/**
 * Commit a patch only if this run is still the live one. A cancel that lands
 * mid-slice must win; without this check the slice would overwrite it with
 * its stale `status: 'running'` snapshot and carry on.
 *
 * Returns true when the patch was written, false when the run is over
 * (cancelled or replaced), and null when another copy of this slice has
 * already committed: queue events are delivered at least once, and two copies
 * can start before either commits. The late copy writes nothing and pushes
 * nothing.
 */
async function commit(state, patch, { requeue = true, delayInSeconds = 0 } = {}) {
  const fresh = await getScanState();
  if (!fresh || fresh.run !== state.run || fresh.status !== 'running') {
    // This slice's scratch writes belong to a run nobody will finish.
    await clearRun(state.run);
    return false;
  }
  if ((fresh.seq ?? 0) !== (state.seq ?? 0)) return null;
  // The seq only moves when a new event is sent; a pause (rate limit) keeps
  // it, so the platform's retry of the same event is still accepted.
  const seq = requeue ? (fresh.seq ?? 0) + 1 : (fresh.seq ?? 0);
  // A commit that does not name a wait ends one: the slice got to read again.
  const next = { ...fresh, ...patch, seq, paused: false, wait: patch.wait ?? null };
  await setScanState(next);
  if (requeue) {
    try {
      await queue.push({ body: { run: state.run, seq }, ...(delayInSeconds ? { delayInSeconds } : {}) });
    } catch (err) {
      // The cursor is saved, so nothing is lost. Forge refuses the push after
      // 1,000 in one chain; any other failure is treated the same. The run is
      // marked paused, and the page's status poll (a fresh chain) sends the
      // next event.
      await setScanState({
        ...next,
        paused: true,
        pauses: (next.pauses ?? 0) + 1,
        pauseReason: String(err?.message ?? err).slice(0, 300),
      });
    }
  }
  return true;
}

/**
 * A rate limit mid-slice: save what the slice collected so far, commit the
 * cursor without re-queueing, then rethrow so the handler asks the platform
 * to retry after Retry-After. The retry resumes from the committed cursor.
 */
async function pause(state, patch, err) {
  await commit(state, patch, { requeue: false });
  throw err;
}

/**
 * Confluence's hourly limit, or this site's share of it, stopped the slice:
 * save what the slice collected and its cursor, note the wait, and queue the
 * next event for later (Forge lets an event wait 15 minutes at most, so a
 * longer wait is a chain of them). One push per wait step, never one per item.
 */
async function waitFor(state, patch, err) {
  const wait = await stopOf(err, now());
  return commit(state, { ...patch, wait }, { delayInSeconds: waitStep(wait.until, now()) });
}

/** An event that came before the wait is over: queue the next look, read nothing. */
const sleepOn = (state) => commit(state, { wait: state.wait }, { delayInSeconds: waitStep(state.wait.until, now()) });

async function fail(state, error) {
  const fresh = await getScanState();
  if (!fresh || fresh.run !== state.run || fresh.status !== 'running') return;
  // A late copy of a slice must not fail a run that has moved on without it.
  if ((fresh.seq ?? 0) !== (state.seq ?? 0)) return;
  await setScanState({
    ...fresh,
    status: 'failed',
    error,
    finishedAt: new Date().toISOString(),
  });
  // Scratch data from a failed run has no further use; do not leave it behind.
  await clearRun(state.run);
}

// --- content (sweep) --------------------------------------------------------

/**
 * The licensed users the sweep has not yet seen contribute: the only people
 * a further sweep page can still save a per-user check for.
 */
async function unseenUsers(runId) {
  const unseen = new Set();
  for (let s = 0; s < SHARDS; s++) {
    const [users, active] = await Promise.all([getShardUsers(runId, s), getShardActive(runId, s)]);
    for (const id of Object.keys(users)) if (!active[id]) unseen.add(id);
  }
  return unseen;
}

async function doContent(state, run) {
  const t0 = now();
  let cursor = state.contentCursor ?? null;
  let pages = state.contentPages ?? 0;
  let scanned = state.itemsScanned ?? 0;
  let done = false;
  let truncated = false;
  let paidOff = true;
  // New licensed people each recent page proved active, newest last (sweepPaysOff).
  let recent = Array.isArray(state.sweepRecent) ? state.sweepRecent.slice(-SWEEP_LOOKBACK_PAGES) : [];
  const unseen = await unseenUsers(state.run);
  const active = new Set();

  let paused = null;
  let waiting = null;
  for (let i = 0; i < SLICE.contentPages && !overBudget(t0); i++) {
    // Everyone listed has been seen contributing: nothing is left to prove.
    if (!unseen.size) {
      done = true;
      break;
    }
    let page;
    try {
      page = await fetchContentPage(state.days, cursor, CONTENT_PAGE, run);
    } catch (err) {
      if (mustWait(err)) {
        waiting = err;
        break;
      }
      if (err.rateLimited) {
        paused = err;
        break;
      }
      throw err;
    }
    let proved = 0;
    for (const id of Object.keys(page.activity)) {
      active.add(id);
      if (unseen.delete(id)) proved += 1;
    }
    recent = [...recent, proved].slice(-SWEEP_LOOKBACK_PAGES);
    scanned += page.count;
    pages += 1;
    cursor = page.nextCursor;

    if (page.isLast) {
      done = true;
      break;
    }
    if (pages >= MAX_CONTENT_PAGES) {
      done = true;
      truncated = true;
      break;
    }
    if (!sweepPaysOff(recent)) {
      done = true;
      paidOff = false;
      break;
    }
  }

  if (active.size) await markActive(state.run, [...active]);

  const patch = {
    contentCursor: cursor,
    contentPages: pages,
    itemsScanned: scanned,
    sweepRecent: recent,
    sweepTruncated: Boolean(state.sweepTruncated) || truncated,
    // Stopped because further pages cost more than the per-user check they save; the list is the same.
    sweepEndedEarly: Boolean(state.sweepEndedEarly) || !paidOff,
    phase: done ? 'verify' : 'content',
    ...(done ? { verifyShard: 0, verifyIndex: 0, verified: 0, dormantFound: 0, unverified: 0 } : {}),
  };
  if (waiting) return waitFor(state, patch, waiting);
  if (paused) return pause(state, patch, paused);
  return commit(state, patch);
}

// --- verify -----------------------------------------------------------------

/** A person's place in `verifyPartial`: a hash, so the scan state names nobody. */
const tagOf = (accountId) => createHash('sha256').update(String(accountId)).digest('hex').slice(0, 32);

/**
 * For every user the sweep could not vouch for, ask Confluence directly. This
 * is exhaustive across all content, so it is correct even when the sweep was
 * truncated — the sweep only decides how much verification is needed.
 *
 * Each inactive user also gets their groups read, so the page can show which
 * groups a reclaim would remove. The reclaim itself re-reads them live.
 *
 * Version lists are read once per slice (newVersionCache): one read answers
 * every window and everyone who worked on the page. When the slice stops
 * part way through a person (a 429, the hourly limit or the share), the
 * windows already answered are kept with the cursor (`verifyPartial`, under a
 * hash of the account ID, not the ID), so that person carries on from there.
 */
async function doVerify(state, run) {
  const t0 = now();
  let shard = state.verifyShard ?? 0;
  let index = state.verifyIndex ?? 0;
  let verified = state.verified ?? 0;
  let dormantFound = state.dormantFound ?? 0;
  let unverified = state.unverified ?? 0;
  let groupsUnreadable = Boolean(state.groupsUnreadable);
  const groupsMeta = state.groupsMeta ?? {};
  const versions = newVersionCache();
  let carried = state.verifyPartial ?? null;
  let partial = null;
  let checked = 0;
  let paused = null;
  let waiting = null;
  // A 429 of either kind stops the slice where it is; the person it was on is kept as far as they got.
  const stop = (err, accountId, known) => {
    if (mustWait(err)) waiting = err;
    else if (err?.rateLimited) paused = err;
    else return false;
    partial = { who: tagOf(accountId), known };
    return true;
  };

  while (shard < SHARDS && checked < SLICE.verifyUsers && !overBudget(t0) && !paused && !waiting) {
    const users = await getShardUsers(state.run, shard);
    const activeSet = await getShardActive(state.run, shard);
    const ids = Object.keys(users).sort();
    const dormantRows = [];

    while (index < ids.length && checked < SLICE.verifyUsers && !overBudget(t0)) {
      const accountId = ids[index];
      if (activeSet[accountId]) {
        index += 1;
        continue; // sweep already proved them active
      }

      // What an earlier slice already found out about this person.
      const known = carried && carried.who === tagOf(accountId) ? { ...carried.known } : {};
      carried = null;
      let result;
      let groups = null;
      try {
        result = await verifyCandidate(accountId, state.days, { run, versions, known });
      } catch (err) {
        if (stop(err, accountId, known)) break;
        if (err.status === 400) {
          // Confluence rejects the account (removed since the listing, or an
          // unusual id). Counted as unverified: never listed as inactive.
          result = { active: true, unverified: true };
        } else {
          throw err;
        }
      }
      if (!result.active && !groupsUnreadable) {
        try {
          // Only the groups that grant Confluence are kept: they are all a
          // reclaim plan reads, and a person can be in hundreds of others.
          groups = (await fetchUserGroups(accountId, { run })).map((g) => g.id).filter((id) => groupsMeta[id]);
        } catch (err) {
          // Every window is answered by now, so only the groups are read again.
          if (stop(err, accountId, known)) break;
          if (err.retryable) throw err;
          // The app is not allowed to read groups: that would repeat for every
          // user. Note it once; the reclaim step reads groups live as the
          // admin instead. Any other refusal is about this one account.
          if (err.status === 401 || err.status === 403) groupsUnreadable = true;
        }
      }
      index += 1;
      checked += 1;
      verified += 1;
      if (result.unverified) unverified += 1;
      if (!result.active) {
        dormantFound += 1;
        dormantRows.push({
          accountId,
          products: [PRODUCT],
          groups,
          bucket: result.bucket,
          label: result.label,
          severity: result.severity,
        });
      }
    }

    if (dormantRows.length) await appendDormant(state.run, shard, dormantRows);

    if (index >= ids.length) {
      shard += 1;
      index = 0;
    }
  }

  const done = shard >= SHARDS && !paused && !waiting;
  const patch = {
    verifyShard: shard,
    verifyIndex: index,
    verified,
    dormantFound,
    unverified,
    groupsUnreadable,
    verifyPartial: partial,
    phase: done ? 'finalize' : 'verify',
  };
  if (waiting) return waitFor(state, patch, waiting);
  if (paused) return pause(state, patch, paused);
  return commit(state, patch);
}

// --- finalize ---------------------------------------------------------------

async function doFinalize(state) {
  // Count seats from the stored user map so the total matches what was audited.
  let totalUsers = 0;
  for (let s = 0; s < SHARDS; s++) {
    totalUsers += Object.keys(await getShardUsers(state.run, s)).length;
  }

  const unverified = state.unverified ?? 0;
  const groupsMeta = state.groupsMeta ?? {};
  const report = await buildReport(
    state.run,
    {
      days: state.days,
      // When the scan started: an action on a user from before this moment
      // says nothing about a row of this report.
      startedAt: state.startedAt ?? null,
      products: [{ key: 'confluence', name: PRODUCT }],
      groupsMeta,
      // Which groups grant Confluence, for the page and the agent.
      accessGroups: Object.entries(groupsMeta)
        .map(([id, g]) => ({ id, name: g.name, admin: Boolean(g.admin) }))
        .sort((a, b) => Number(a.admin) - Number(b.admin) || a.name.localeCompare(b.name)),
      accessSource: state.accessSource ?? 'none',
      totalUsers,
      activeUsers: totalUsers - (state.dormantFound ?? 0),
      guests: state.guests ?? 0,
      unverified,
      verified: state.verified ?? 0,
      itemsScanned: state.itemsScanned ?? 0,
      sweepTruncated: Boolean(state.sweepTruncated),
      warnings: [
        ...(state.warnings ?? []),
        ...(state.sweepTruncated ? [SWEEP_TRUNCATED_WARNING] : []),
        ...(unverified ? [unverifiedWarning(unverified)] : []),
        ...(state.groupsUnreadable ? [GROUPS_UNREADABLE_WARNING] : []),
      ],
    },
    {
      // Asked after the scratch data was read and before the report is
      // written: a late copy of this slice must not publish.
      confirm: async () => {
        const fresh = await getScanState();
        return Boolean(fresh && fresh.run === state.run && fresh.status === 'running' && (fresh.seq ?? 0) === (state.seq ?? 0));
      },
    }
  );
  if (!report) return null;

  const closed = await commit(
    state,
    { status: 'complete', phase: 'done', finishedAt: report.generatedAt },
    { requeue: false }
  );
  // The scratch data goes only once the report is out and the run is closed,
  // so a second copy of this slice never reads half-deleted data.
  if (closed === true) await clearRun(state.run);
  return closed;
}
