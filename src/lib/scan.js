/**
 * Pure scan-state rules. No Forge imports, so this module is testable under
 * plain Node and usable from any entry point.
 */

export const ALLOWED_DAYS = [30, 60, 90, 180, 365];
export const DEFAULT_DAYS = 90;

/** No cursor movement for this long means the queue lost the event. */
export const STALE_AFTER_MS = 20 * 60 * 1000;

export const normaliseDays = (value) =>
  ALLOWED_DAYS.includes(Number(value)) ? Number(value) : DEFAULT_DAYS;

/**
 * A running scan whose cursor has not moved in a long time is stuck. One that
 * waits for Confluence's hourly limit or the site's share (`wait`) is not: it
 * carries on at `wait.until`, and only counts as stuck if it has still not
 * moved 20 minutes after that.
 */
export const isStale = (state, at = Date.now()) =>
  state?.status === 'running' &&
  !(state.wait && Number(state.wait.until) + STALE_AFTER_MS > at) &&
  at - Date.parse(state.updatedAt ?? state.startedAt ?? 0) > STALE_AFTER_MS;

/**
 * The activity sweep stops once it no longer pays for itself. A page of the
 * sweep costs 51 points (50 items and the request). Proving one person active
 * with the per-user check costs from 2 points (something they created) to
 * about 30 (a search of what they edited), so a page that proves fewer than
 * about 10 new people costs more than checking them one by one. Over the last
 * SWEEP_LOOKBACK_PAGES pages, fewer than SWEEP_NEW_PER_PAGE new licensed
 * people a page ends the sweep. The list stays the same: the per-user check
 * runs for everyone the sweep did not prove active, as it does after the
 * 400-page ceiling.
 */
export const SWEEP_LOOKBACK_PAGES = 3;
export const SWEEP_NEW_PER_PAGE = 10;

/** Pure: given how many new licensed people each sweep page proved active, newest last, is another page worth it? */
export const sweepPaysOff = (recent) =>
  !Array.isArray(recent) ||
  recent.length < SWEEP_LOOKBACK_PAGES ||
  recent.slice(-SWEEP_LOOKBACK_PAGES).reduce((sum, n) => sum + (Number(n) || 0), 0) >= SWEEP_LOOKBACK_PAGES * SWEEP_NEW_PER_PAGE;

/**
 * Paid-app gate. Licensing only applies to PRODUCTION installs — development
 * and staging installs carry no licence unless one is simulated with
 * `forge install --license …` — so the gate must never lock a test site.
 *
 * In production the Forge `license` object is authoritative: `active` is the
 * single field that says whether the customer may use the app. An absent
 * object in production means "not licensed", not "unknown".
 */
export function licenseGate(license, environmentType) {
  const production = String(environmentType ?? '').toUpperCase() === 'PRODUCTION';
  if (!production) {
    // Surface a simulated inactive licence so the gate can be tested, but
    // never block a non-production site that simply has no licence object.
    if (license && license.active === false) {
      return { allowed: false, reason: 'simulated-inactive' };
    }
    return { allowed: true, reason: 'non-production' };
  }
  if (!license) return { allowed: false, reason: 'missing' };
  if (license.active === true) {
    return { allowed: true, reason: license.isEvaluation ? 'trial' : 'active' };
  }
  return { allowed: false, reason: 'inactive' };
}

/** What to tell the admin when the gate refuses. */
export function licenseMessage(gate, license) {
  if (gate.allowed) return null;
  if (gate.reason === 'simulated-inactive') {
    return 'This test install is simulating an inactive licence.';
  }
  if (license?.trialEndDate && Date.parse(license.trialEndDate) < Date.now()) {
    return 'Your free trial of Seat Reclaim has ended. Subscribe in Confluence → Settings → Manage apps to keep scanning and reclaiming.';
  }
  return 'Seat Reclaim needs an active subscription. Start a free 30-day trial in Confluence → Settings → Manage apps.';
}
