import { checkAdmin, refusal } from './lib/admin.js';
import { getReportMeta, getAllReportRows, getSettings, getLogPage } from './lib/store.js';
import { fetchProfiles } from './lib/confluence.js';
import { decorate } from './lib/decorate.js';
import { openScreen, closeRun, stopOf, stopMessage, mustWait } from './lib/limit.js';
import {
  NO_REPORT,
  listOptions,
  filterCandidates,
  reclaimSummary,
  listAnswer,
  historyLine,
  historyLimit,
  logLine,
  closedAccounts,
} from './lib/agent.js';

/**
 * Rovo agent actions. Every one is read-only and runs only for a confirmed
 * Confluence administrator, checked as the calling user exactly like the
 * page's resolvers. Nothing here can reclaim or undo: those stay on the page,
 * behind a confirmation. Inputs come from a language model, so they are never
 * trusted for anything but filtering.
 *
 * They only read, so a check that passed in the last two minutes is enough
 * (lib/admin.js). The names they look up are counted with the page's own
 * reads (lib/limit.js); when Confluence's hourly limit refuses them, the
 * answer is a sentence saying when to try again.
 */

const ROW_LIMIT = 5000;

const action = (fn) => async (payload, context) => {
  const gate = await checkAdmin({ context: { accountId: context?.principal?.accountId ?? context?.accountId } }, { readOnly: true });
  if (gate?.allowed !== true) return refusal(gate?.reason, gate).error;
  const run = await openScreen();
  try {
    return await fn(payload ?? {}, context, run);
  } catch (err) {
    if (mustWait(err)) return stopMessage(await stopOf(err));
    console.error('agent action failed:', logLine(err));
    return 'Seat Reclaim could not read its data just now. Try again in a minute, or open the app in Confluence administration → Settings → Apps.';
  } finally {
    await closeRun(run);
  }
};

// The page marks "this is you" from the caller's account ID; Rovo passes it in
// the action context, so the agent applies the same rule.
// Agent functions get the caller as `context.principal`; resolvers as `context.accountId`.
const caller = (payload, context) => ({
  accountId: context?.principal?.accountId ?? context?.accountId ?? payload?.context?.accountId,
});

export const getReclaimSummary = action(async (payload, context, run) => {
  const meta = await getReportMeta();
  if (!meta) return NO_REPORT;
  const [rows, settings] = await Promise.all([
    getAllReportRows(ROW_LIMIT).then((r) => decorate(r, caller(payload, context), run)),
    getSettings(),
  ]);
  return { ...reclaimSummary(meta, rows, settings), ...closedAccounts(meta, rows.length, ROW_LIMIT) };
});

export const listReclaimCandidates = action(async (payload, context, run) => {
  const meta = await getReportMeta();
  if (!meta) return NO_REPORT;
  const opts = listOptions(payload);
  const rows = await decorate(await getAllReportRows(ROW_LIMIT), caller(payload, context), run);
  return { ...listAnswer(meta, opts, filterCandidates(rows, opts)), ...closedAccounts(meta, rows.length, ROW_LIMIT) };
});

export const getReclaimHistory = action(async (payload, context, run) => {
  const { entries, total } = await getLogPage(0, historyLimit(payload));
  if (!entries.length) return 'No seats have been reclaimed with Seat Reclaim on this site yet.';
  const people = await fetchProfiles(entries.flatMap((e) => [e.accountId, e.by, e.restoredBy]), run);
  const name = (id) => (id ? (people[id]?.displayName ?? '(unknown)') : null);
  return { totalActions: total, shown: entries.length, actions: entries.map((e) => historyLine(e, name)) };
});
