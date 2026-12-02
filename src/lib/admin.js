import api, { route } from '@forge/api';
import { isQuotaRefusal, quotaFrom, retryAfterMs, recallAdmin, rememberAdmin, busyMessage, spend } from './hourly-limit.js';
import { limitStore } from './store.js';
import { openScreen, closeRun } from './limit.js';

/**
 * Server-side authorization for every resolver.
 *
 * The admin page is only rendered for Confluence administrators, but a
 * resolver can be invoked directly, so where the module appears is not an
 * authorization control. Every resolver asks Confluence, as the calling
 * user, whether that user administers this site, and refuses otherwise.
 * Any failure to confirm (network, 5xx, odd response) refuses too.
 *
 * Two exceptions, both about Confluence's limits rather than about the
 * person. A 429 means Confluence could not be asked just now, never "not an
 * administrator": the answer is 'busy', with how long to wait. And a check
 * that passed is remembered for two minutes (lib/hourly-limit.js), so the
 * page's status poll does not ask Confluence every 15 seconds; only resolvers
 * that read use it. Anything that changes Confluence, the app's settings or
 * the protected list, or starts or cancels work, asks Confluence every time.
 */

export const NOT_ADMIN_MESSAGE =
  'Only Confluence administrators can use Seat Reclaim. Ask a site admin to open it.';
export const CHECK_FAILED_MESSAGE =
  'Could not confirm that you are a Confluence administrator. Refresh the page and try again.';
/** A short "slow down" from Confluence on the check itself. */
export const SLOW_DOWN_MESSAGE = 'Confluence asked the app to slow down. Try again in a minute.';

/** Pure: a /user/current body (expand=operations) -> is this a site admin? */
export function isConfluenceAdmin(user) {
  return (
    Array.isArray(user?.operations) &&
    user.operations.some((o) => o?.operation === 'administer' && o?.targetType === 'application')
  );
}

/** The calling person, as a resolver (`context.accountId`) or an agent action (`context.principal`) gets it. */
const callerOf = (request) => request?.context?.accountId ?? request?.context?.principal?.accountId ?? null;

/**
 * Asks Confluence as the calling user. Never throws. `readOnly`: the
 * resolver only reads, so a check that passed in the last two minutes is
 * enough.
 */
export async function checkAdmin(request, { readOnly = false } = {}) {
  const accountId = callerOf(request);
  if (readOnly && (await recallAdmin(limitStore, accountId, Date.now()))) return { allowed: true, remembered: true };
  const path = route`/wiki/rest/api/user/current?expand=operations`;
  const run = await openScreen();
  try {
    const res = await api.asUser().requestConfluence(path, { headers: { Accept: 'application/json' } });
    if (res.status === 429) {
      const now = Date.now();
      if (isQuotaRefusal(res)) {
        try {
          run.signal(res);
        } catch {
          // Noted for the site's count; the answer is below.
        }
        return { allowed: false, reason: 'busy', quota: true, waitMs: Math.max(0, quotaFrom(res, now).until - now) };
      }
      return { allowed: false, reason: 'busy', quota: false, waitMs: retryAfterMs(res) };
    }
    run.signal(res);
    if (res.status === 401 || res.status === 403) return { allowed: false, reason: 'not-admin' };
    if (!res.ok) return { allowed: false, reason: 'check-failed' };
    const body = await res.json();
    spend(run, path, 'GET', body);
    if (!isConfluenceAdmin(body)) return { allowed: false, reason: 'not-admin' };
    await rememberAdmin(limitStore, accountId, Date.now());
    return { allowed: true };
  } catch {
    return { allowed: false, reason: 'check-failed' };
  } finally {
    await closeRun(run);
  }
}

/** Pure: the response a refused resolver returns. 'busy' is not a refusal of the person: it says to try again. */
export const refusal = (reason, gate = null) =>
  reason === 'busy'
    ? {
        ok: false,
        busy: true,
        waitMs: gate?.waitMs ?? null,
        error: gate?.quota ? busyMessage('Confluence', gate.waitMs) : SLOW_DOWN_MESSAGE,
      }
    : {
        ok: false,
        forbidden: true,
        error: reason === 'not-admin' ? NOT_ADMIN_MESSAGE : CHECK_FAILED_MESSAGE,
      };

/** Marks a resolver that only reads: it may use a check that passed in the last two minutes. */
export const reads = (fn) => Object.assign(fn, { readOnly: true });

/** Wraps a resolver so it runs only for a confirmed administrator. */
export const adminOnly =
  (fn, check = checkAdmin) =>
  async (request) => {
    const gate = await check(request, { readOnly: fn?.readOnly === true });
    return gate?.allowed === true ? fn(request) : refusal(gate?.reason, gate);
  };
