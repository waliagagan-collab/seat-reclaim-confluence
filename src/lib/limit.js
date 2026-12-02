import { openRun, readSpent, mustWait, busyMessage, waitMessage, inMinutes, nextHour } from './hourly-limit.js';
import { limitStore } from './store.js';

/**
 * How this app keeps to Confluence's hourly limit (lib/hourly-limit.js has
 * the rule and the counting).
 *
 * Shares: the kit's own (SHARES in hourly-limit.js), per site and clock hour:
 *   scan        20,000 points: a scan (its user listing included) and a
 *               reclaim run, all started by an administrator;
 *   site        24,000 points for everything together, so 4,000 or more are
 *               left for the page's own reads (names, History, the seat count);
 *   background  6,000, never used: nothing in this app reads Confluence by
 *               itself (the hourly personal data report makes no Confluence call).
 * The pool is 65,000 points an hour for all sites together, so three sites
 * can scan or reclaim in the same hour (60,000), with 5,000 left for pages.
 * The page's own reads ('screen') are counted but never refused for the share.
 */
export const PRODUCT = 'Confluence';

/** A run of work an administrator started: a scan slice, the user listing, a reclaim batch. */
export const openScan = () => openRun(limitStore, Date.now, 'scan');
/** The page's own reads: counted, never refused for the share. */
export const openScreen = () => openRun(limitStore, Date.now, 'screen');

/** Writes what a run spent to the site's count. Never throws: the count is a guide. */
export async function closeRun(run) {
  try {
    await run?.close();
  } catch {
    // Only the count.
  }
}

/**
 * Why work has to stop: `{ until, why }`, why 'quota' (Confluence refused,
 * or said its pool is nearly used up) or 'share' (this site's own share).
 * A run opened while Confluence had said its pool is used up has no room at
 * all, which the kit reports as the share; the saved count tells them apart.
 */
export async function stopOf(err, now = Date.now()) {
  if (err?.quota) return { until: err.until, why: 'quota' };
  try {
    const spent = await readSpent(limitStore, now);
    if (Number(spent.until) > now) return { until: Math.max(Number(spent.until), err?.until ?? 0) || nextHour(now), why: 'quota' };
  } catch {
    // Storage did not answer: call it the share.
  }
  return { until: err?.until ?? nextHour(now), why: 'share' };
}

/** A screen action refused because the site used its share this hour. */
export const shareBusyMessage = (waitMs) =>
  `Seat Reclaim has read as much from Confluence as it may in one hour on this site. Try again ${inMinutes(waitMs)}.`;

/** The words for a screen action that cannot read just now, from a stop (`{ until, why }`). */
export const stopMessage = (stop, now = Date.now()) =>
  stop?.why === 'share' ? shareBusyMessage(stop.until - now) : busyMessage(PRODUCT, stop.until - now);

/** What a resolver answers when the hourly limit or the share stopped it. Not a refusal, not "Access denied". */
export async function busyAnswer(err, now = Date.now()) {
  const stop = await stopOf(err, now);
  return { ok: false, busy: true, wait: stop, waitMs: Math.max(0, stop.until - now), error: stopMessage(stop, now) };
}

/**
 * Why a reclaim run did not get to a person, for their "Not processed" line
 * (the page puts "Not processed for <name>:" before it). Nothing was changed
 * for them.
 */
export function notProcessedText(stop, now = Date.now()) {
  const when = inMinutes(stop.until - now);
  return stop?.why === 'share'
    ? `Seat Reclaim has read as much from Confluence as it may in one hour on this site, so nothing was changed for this person. Try again ${when}.`
    : `Confluence's hourly limit for this app is used up, so nothing was changed for this person. Try again ${when}.`;
}

/** A group change Confluence refused because the hourly limit is used up. */
export const quotaChangeMessage = (waitMs) =>
  `Confluence's hourly limit for this app is used up. Nothing was changed for this group; try again ${inMinutes(waitMs)}.`;

/**
 * The words for a scan that waits. Listing the users runs from the open page
 * as the administrator, so it carries on only while the page is open; the
 * rest of the scan carries on by itself.
 */
export function scanWaitMessage(state, now = Date.now()) {
  if (!state?.wait) return null;
  if (state.phase !== 'directory') return waitMessage(PRODUCT, state.wait, now, 'The scan');
  const when = inMinutes(Number(state.wait.until) - now);
  const first =
    state.wait.why === 'share'
      ? `Listing the users has read as much from ${PRODUCT} as this app may in one hour on one site.`
      : `${PRODUCT}'s hourly limit for this app is used up.`;
  return `${first} Listing the users carries on ${when} while this page is open; nothing is lost, and if you leave, it carries on when you open this page again.`;
}

export { mustWait };
