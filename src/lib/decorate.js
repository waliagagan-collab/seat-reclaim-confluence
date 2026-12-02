import { getReportMeta, getProtected, getLatestFor } from './store.js';
import { fetchProfiles } from './confluence.js';
import { planReclaim, reasonText } from './reclaim.js';

/** Who is protected from reclaim, and why. */
export const protectedReasonFor = (accountId, protectedList, me) =>
  accountId === me ? 'self' : protectedList[accountId] ? 'protected' : null;

/**
 * Pure: the last action that still says something about a row. A scan lists
 * only people who hold a seat while it runs, so an action from before the
 * scan started (a reclaim since reversed outside the app, an old failure) is
 * out of date and is ignored. Reports built before the start time was kept
 * have no `startedAt`; for those every action counts, as it did then.
 */
export const currentAction = (action, startedAt) =>
  action && (!startedAt || String(action.at ?? '') >= String(startedAt)) ? action : null;

/**
 * Stored rows carry account IDs only. Names and emails are attached here, at
 * read time, so they are always current and never sit in storage. Each row
 * also gets its reclaim plan from the scan snapshot and the latest action.
 *
 * The plan ignores the protected list on purpose: `isProtected` is reported
 * beside it, so the page can flip protection on one row without reloading
 * everything. The reclaim resolver enforces the list itself.
 */
export async function decorate(rows, context, run = null) {
  // `run`: the page's own reads are counted against the site's hourly count
  // (lib/limit.js); a name look-up refused by Confluence's hourly limit throws.
  const [people, meta, protectedList, latest] = await Promise.all([
    fetchProfiles(rows.map((r) => r.accountId), run),
    getReportMeta(),
    getProtected(),
    getLatestFor(rows.map((r) => r.accountId)),
  ]);
  const me = context?.accountId;
  const groupsMeta = meta?.groupsMeta ?? {};
  const accessSource = meta?.accessSource ?? 'permissions';
  // The row's group ids are for the plan only. They are not sent to the page:
  // rows stored by earlier versions carry every group the person is in.
  return rows.map(({ groups, ...r }) => {
    const plan = planReclaim({
      userGroupIds: groups,
      groupsMeta,
      protectedReason: r.accountId === me ? 'self' : null,
    });
    return {
      ...r,
      displayName: people[r.accountId]?.displayName ?? '(unknown)',
      email: people[r.accountId]?.email ?? null,
      reclaimable: plan.reclaimable,
      pending: Boolean(plan.pending),
      reason: reasonText(plan, { accessSource }),
      freedProducts: plan.freedProducts,
      removeGroups: plan.remove.map((g) => g.name),
      isProtected: Boolean(protectedList[r.accountId]),
      lastAction: currentAction(latest[r.accountId], meta?.startedAt),
    };
  });
}
