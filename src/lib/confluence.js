import api, { route } from '@forge/api';
import { isQuotaRefusal, quotaFrom, QuotaError, mustWait, spend } from './hourly-limit.js';

/**
 * Every Confluence read the app makes, and every rule about what counts as
 * "active", lives in this file. That rule is the product's central claim and
 * the thing customers will argue with, so it stays explicit and in one place.
 *
 * Two layers:
 *   1. A cheap SWEEP over recently-modified content proves most users active.
 *   2. An exhaustive per-user VERIFY runs only for the remaining candidates,
 *      so a wrong answer can't come from the sweep being partial.
 *
 * What Confluence can and cannot tell an app: it records who created and who
 * edited every page, blog post, comment and attachment, with a timestamp. It
 * records nothing about who VIEWED anything, and exposes no login dates. So
 * "active" here means "contributed", and the UI says so in plain words.
 */

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

const HEADERS = { Accept: 'application/json' };

/**
 * `route` encodes each interpolated query value itself, so values must be
 * passed RAW. A URLSearchParams instance is passed through verbatim, which is
 * the one safe way to build a multi-parameter query string.
 */
export function searchParams(obj) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  }
  return p;
}

/** The path without its query string: enough to name the call, never the CQL. */
const endpointOf = (path) => {
  const s = String(path ?? '');
  const q = s.indexOf('?');
  return q >= 0 ? s.slice(0, q) : s;
};

function explain(status, body, path) {
  const detail = body?.message ? ` — ${body.message}` : '';
  const at = ` (${endpointOf(path)})`;
  if (status === 401 || status === 403) {
    return `Confluence refused the request (${status})${at}. The app is probably missing a permission that came with an update. Open Confluence → Settings → Manage apps and update Seat Reclaim if an update is offered, then try again. Do not uninstall the app: a new install starts with an empty History, so nothing could be undone.${detail}`;
  }
  if (status === 400) return `Confluence rejected the query (400)${at}${detail}`;
  return `Confluence returned ${status}${at}${detail}`;
}

/**
 * `asUser` runs the call as the admin who opened the page. The site's user
 * search answers the app inconsistently between sites (one site returned
 * nothing to the app while listing every user to the admin), so everything
 * about WHO holds a seat is read as the admin, from resolvers. Content is
 * read as the app, from the background worker, where no user context exists.
 *
 * Every answer goes to the hourly-limit kit (lib/hourly-limit.js). `run` is
 * the meter of the work this read belongs to: it is checked for room before
 * the request (`most`: the most the request can cost), counts what it cost,
 * and hears what Confluence says about its hourly pool. A page's own reads (a
 * 'screen' run) are counted but never refused for the share. A 429 that is
 * the hourly limit is thrown as a QuotaError and never asked again here:
 * asking again before the hour turns cannot help, so the caller saves its
 * place and waits. A short "slow down" 429 is thrown with `rateLimited` and
 * `retryAfter`, as before.
 */
async function getJson(path, { asUser = false, run = null, most = 1 } = {}) {
  if (run && run.kind !== 'screen') run.check(Date.now, most);
  let res;
  try {
    const ctx = asUser ? api.asUser() : api.asApp();
    res = await ctx.requestConfluence(path, { headers: HEADERS });
  } catch (err) {
    // No response at all: a dropped connection or platform hiccup. Retry.
    err.retryable = true;
    throw err;
  }

  if (res.status === 429) {
    if (isQuotaRefusal(res)) {
      run?.signal(res); // throws the QuotaError, and notes the refusal for the site's count
      throw new QuotaError(quotaFrom(res, Date.now()).until);
    }
    const err = new Error('Rate limited by Confluence');
    err.rateLimited = true;
    err.retryAfter = Math.max(1, Number(res.headers.get('Retry-After')) || 5);
    throw err;
  }
  run?.signal(res);
  if (!res.ok) {
    spend(run, path, 'GET', null); // an answer that is not a 429 is taken to cost its 1
    let body = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON error body */
    }
    const err = new Error(explain(res.status, body, path));
    err.status = res.status;
    // A 5xx is Confluence having a moment, not a reason to abandon a scan.
    err.retryable = res.status >= 500;
    throw err;
  }
  const data = await res.json();
  spend(run, path, 'GET', data);
  return data;
}

// The most a request can cost, as Atlassian counts it (see costOf in
// lib/hourly-limit.js): 1, plus 1 for each object asked for, or 2 for each
// user or group.
const mostFor = (limit, identity = false) => 1 + Number(limit) * (identity ? 2 : 1);

const searchContent = (params, run = null) =>
  getJson(route`/wiki/rest/api/content/search?${params}`, { run, most: mostFor(params.get('limit') ?? 25) });

// ---------------------------------------------------------------------------
// Who holds a seat
// ---------------------------------------------------------------------------

/**
 * Confluence has no application-role endpoint, and product access can be
 * granted through any group, so group membership is not a seat count. The one
 * list that matches the "Users" figure Atlassian shows for Confluence in the
 * admin hub is the site's own user search: it returns only accounts that can
 * use THIS Confluence site. Checked against the admin hub on two sites.
 *
 * Pure: a page of user-search results -> seat-consuming account ids.
 * accountType 'app' (bots, Connect apps) and 'customer' never hold a seat.
 * When Confluence reports the account's operations, it must include "use".
 */
export function filterLicensedUsers(results) {
  return (Array.isArray(results) ? results : [])
    .map((r) => r?.user ?? r)
    .filter((u) => u?.accountId && u?.accountType === 'atlassian' && canUse(u))
    .map((u) => ({ accountId: u.accountId }));
}

const canUse = (u) =>
  !Array.isArray(u.operations) ||
  u.operations.some((o) => o?.operation === 'use' && o?.targetType === 'application');

const USER_PAGE = 200;

/**
 * Pure: is this page of a v1 list the last one? Confluence may hand back fewer
 * items than asked for in the middle of a list, so a short page alone proves
 * nothing. The list ends on an empty page, or on a short page that carries no
 * link to a next one.
 */
export const isLastPage = (body, count, limit) => count === 0 || (!body?._links?.next && count < limit);

/** The most one page of the user listing can cost: the search, then the profiles of everyone on it. */
export const USER_PAGE_POINTS = mostFor(USER_PAGE, true) + Math.ceil(USER_PAGE / 50) * mostFor(50, true);

/** One page of the site's users, by offset. */
export async function fetchUserPage(start, run = null) {
  const params = searchParams({ cql: 'type = user', start, limit: USER_PAGE, expand: 'operations' });
  const body = await getJson(route`/wiki/rest/api/search/user?${params}`, { asUser: true, run, most: mostFor(USER_PAGE, true) });
  const results = body?.results ?? [];
  const total = Number.isFinite(body?.totalSize) ? body.totalSize : null;
  return {
    users: filterLicensedUsers(results),
    // Pagination follows the RAW page length, not the filtered length, or a
    // page of bots would end the listing early.
    // Confluence may hand back fewer than asked for, so the next page starts
    // where this one ended, and only an empty page (or the reported total)
    // ends the listing.
    isLast: total !== null ? results.length === 0 || start + results.length >= total : isLastPage(body, results.length, USER_PAGE),
    nextStart: start + results.length,
  };
}

const BULK_PAGE = 50;
const BULK_CONCURRENCY = 5;

/**
 * Profiles for account ids: display name and email for the report (resolved
 * at read time, never stored), plus the two facts the seat count needs —
 * whether the account is still active, and whether it is a guest. Guests do
 * not consume a Confluence licence.
 *
 * The user search above does not show either fact in the code or the tests
 * (filterLicensedUsers reads only the ID, the type and the operations), so
 * every listed user is still looked up here once more.
 */
export async function fetchProfiles(accountIds, run = null) {
  const ids = [...new Set((accountIds ?? []).filter(Boolean))];
  const chunks = [];
  for (let i = 0; i < ids.length; i += BULK_PAGE) chunks.push(ids.slice(i, i + BULK_PAGE));
  const out = {};
  const fetchChunk = async (chunk) => {
    const params = searchParams({ accountId: chunk.join(','), limit: BULK_PAGE });
    const body = await getJson(route`/wiki/rest/api/user/bulk?${params}`, { asUser: true, run, most: mostFor(chunk.length, true) });
    for (const u of body?.results ?? []) {
      if (u?.accountId) out[u.accountId] = normaliseProfile(u);
    }
  };
  for (let i = 0; i < chunks.length; i += BULK_CONCURRENCY) {
    await Promise.all(chunks.slice(i, i + BULK_CONCURRENCY).map(fetchChunk));
  }
  return out;
}

/** Pure: a raw user object -> the few fields the app uses. */
export function normaliseProfile(u) {
  return {
    displayName: u?.displayName || u?.publicName || '(unknown)',
    email: u?.email ? u.email : null,
    // An absent status is treated as active: the account came from the
    // site's user search, which does not list closed accounts.
    active: u?.accountStatus ? u.accountStatus === 'active' : true,
    guest: Boolean(u?.isGuest),
    accountType: u?.accountType ?? null,
  };
}

// ---------------------------------------------------------------------------
// Sweep: what changed recently, and who did it
// ---------------------------------------------------------------------------

const epoch = (iso) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Start of the audit window, matching CQL's now("-Nd"). */
export const windowStart = (days, at = Date.now()) => at - Number(days) * DAY_MS;

export const CONTENT_TYPES = ['page', 'blogpost', 'comment', 'attachment', 'whiteboard', 'database'];

export const buildSweepCql = (days) =>
  `type in (${CONTENT_TYPES.join(', ')}) and lastmodified >= now("-${Number(days)}d") order by lastmodified desc`;

/**
 * Pure reducer: a page of content -> { accountId -> { at, via } }, keeping
 * only actions that happened inside the window.
 *
 * Content modified recently may have been CREATED years ago by someone else,
 * so the creator counts only if the creation itself is inside the window.
 * Without that rule a departed author would look active whenever a colleague
 * touches their old page — the exact case the report exists to catch.
 */
export function reduceContent(items, since) {
  const activity = {};
  const floor = Number.isFinite(since) ? since : -Infinity;

  const mark = (person, at, via) => {
    const id = person?.accountId;
    const ts = id && at ? epoch(at) : null;
    if (ts === null || ts < floor) return;
    const prev = activity[id];
    if (!prev || ts > prev.ts) activity[id] = { at, via, ts };
  };

  for (const item of items ?? []) {
    mark(item?.version?.by, item?.version?.when, 'edited');
    mark(item?.history?.createdBy, item?.history?.createdDate, 'created');
  }

  for (const entry of Object.values(activity)) delete entry.ts;
  return activity;
}

/** Pure: the cursor (or offset) carried by a `_links.next` value. */
export function nextCursor(nextLink) {
  if (!nextLink || typeof nextLink !== 'string') return null;
  const q = nextLink.includes('?') ? nextLink.slice(nextLink.indexOf('?') + 1) : '';
  const p = new URLSearchParams(q);
  const cursor = p.get('cursor');
  if (cursor) return { cursor };
  const start = Number(p.get('start'));
  return Number.isFinite(start) && start > 0 ? { start } : null;
}

/** One page of recently modified content. */
export async function fetchContentPage(days, cursor, pageSize, run = null) {
  const params = searchParams({
    cql: buildSweepCql(days),
    limit: pageSize,
    expand: 'version,history',
    ...(cursor?.cursor ? { cursor: cursor.cursor } : {}),
    ...(cursor?.start ? { start: cursor.start } : {}),
  });
  const body = await searchContent(params, run);
  const results = body?.results ?? [];
  const next = nextCursor(body?._links?.next);
  return {
    activity: reduceContent(results, windowStart(days)),
    count: results.length,
    nextCursor: next,
    isLast: !next || results.length === 0,
  };
}

// ---------------------------------------------------------------------------
// Verify: an exhaustive per-user check that does not depend on the sweep
// ---------------------------------------------------------------------------

const quote = (accountId) => JSON.stringify(String(accountId));

/** Pure. Anything the user created inside the window — exact. */
export const buildCreatedCql = (accountId, days) =>
  `creator = ${quote(accountId)} and created >= now("-${Number(days)}d")`;

/**
 * Pure. Content the user ever created or edited that was modified inside the
 * window by ANYONE. A superset of what we want: if it is empty the user made
 * no edit in the window; if not, the version history decides.
 */
export const buildContributedCql = (accountId, days) =>
  `contributor = ${quote(accountId)} and lastmodified >= now("-${Number(days)}d") order by lastmodified desc`;

const CONTRIB_PAGE = 25; // candidate items examined per user
const VERSION_PAGE = 100;
const MAX_VERSION_ITEMS = 10; // items whose history is walked
const MAX_VERSION_PAGES = 3; // 300 versions per item

const byUser = (version, accountId, since) =>
  version?.by?.accountId === accountId && (epoch(version?.when) ?? -Infinity) >= since;

/**
 * Only pages and blog posts get a full history walk: they are the content
 * many people edit in turn. A comment or attachment is edited by its author
 * or nobody, so its latest version already says who acted. Whiteboards and
 * databases are also edited by many people in turn, but expose no version
 * list to apps: when someone else made the latest change to one, the app
 * cannot tell whether this user edited it too, and says so ('unknown').
 */
const VERSIONED = { page: 'pages', blogpost: 'blogposts' };

/** Pure: content many people edit whose history an app cannot read. */
export const historyUnreadable = (item) => item?.type === 'whiteboard' || item?.type === 'database';

/** Pure: a v2 versions page -> true | false | 'more' (older versions remain). */
export function scanVersions(results, accountId, since) {
  let sawInWindow = false;
  for (const v of results ?? []) {
    const ts = epoch(v?.createdAt) ?? -Infinity;
    if (ts < since) continue; // sorted newest-first, but never rely on it
    sawInWindow = true;
    if (v?.authorId === accountId) return true;
  }
  // Newest-first: if the oldest version on this page is already outside the
  // window, nothing further back can be inside it.
  const last = results?.[results.length - 1];
  const oldest = last ? (epoch(last?.createdAt) ?? -Infinity) : -Infinity;
  if (!results?.length || oldest < since) return false;
  return sawInWindow ? 'more' : false;
}

/**
 * Version lists already read, by page or blog post. The same list answers
 * every window (the period, 180 and 365 days) and every person who worked
 * on the page, so it is read once: a scan slice and a reclaim batch each
 * keep one of these. Only what scanVersions reads is kept (who, and when),
 * page by page exactly as Confluence handed them out, so an answer from it
 * is the answer a fresh read gives. The oldest lists go once there are more
 * than MAX_CACHED_HISTORIES.
 */
export const newVersionCache = () => new Map();
const MAX_CACHED_HISTORIES = 300;

function cachedHistory(versions, key) {
  if (!versions) return { pages: [] };
  let entry = versions.get(key);
  if (!entry) {
    entry = { pages: [] };
    versions.set(key, entry);
    if (versions.size > MAX_CACHED_HISTORIES) versions.delete(versions.keys().next().value);
  }
  return entry;
}

/** Did this user save a version of the item inside the window? true | false | 'unknown' */
async function userEditedSince(item, accountId, since, { run = null, versions = null } = {}) {
  const collection = VERSIONED[item?.type];
  if (historyUnreadable(item)) return 'unknown';
  if (!collection || !item?.id) return false;
  const history = cachedHistory(versions, `${collection}/${item.id}`);
  for (let page = 0; page < MAX_VERSION_PAGES; page++) {
    // The page was gone when this list was read before.
    if (history.goneAt !== undefined && history.goneAt <= page) return 'unknown';
    let read = history.pages[page];
    if (!read) {
      const cursor = page ? history.pages[page - 1].cursor : null;
      const params = searchParams({ limit: VERSION_PAGE, sort: '-modified-date', ...(cursor ? { cursor } : {}) });
      let body;
      try {
        body = await getJson(route`/wiki/api/v2/${collection}/${item.id}/versions?${params}`, { run, most: mostFor(VERSION_PAGE) });
      } catch (err) {
        // The page was deleted or moved between the search and this read. That
        // is about one page, not the scan: the app cannot tell whether this
        // person edited it, and says so.
        if (err?.status === 404) {
          history.goneAt = page;
          return 'unknown';
        }
        throw err;
      }
      read = {
        results: (body?.results ?? []).map((v) => ({ authorId: v?.authorId, createdAt: v?.createdAt })),
        cursor: nextCursor(body?._links?.next)?.cursor ?? null,
      };
      history.pages[page] = read;
    }
    const r = scanVersions(read.results, accountId, since);
    if (r !== 'more') return r;
    if (!read.cursor) return false;
  }
  return 'unknown';
}

/**
 * true | false | 'unknown'. 'unknown' means the user touches more content than
 * the check can examine within budget, or a whiteboard or database someone
 * else changed last, or a page that was gone when its history was read; the
 * caller treats it as active, so a wrong name never reaches the list.
 * `run`: the meter of the work this check is part of. `versions`: version
 * lists already read (newVersionCache).
 */
export async function wasActiveWithin(accountId, days, { run = null, versions = null } = {}) {
  const since = windowStart(days);

  const created = await searchContent(searchParams({ cql: buildCreatedCql(accountId, days), limit: 1 }), run);
  if ((created?.results ?? []).length) return true;

  const contributed = await searchContent(
    searchParams({ cql: buildContributedCql(accountId, days), limit: CONTRIB_PAGE, expand: 'version' }),
    run
  );
  const items = contributed?.results ?? [];
  if (!items.length) return false;
  if (items.some((it) => byUser(it?.version, accountId, since))) return true;

  // Someone else made the latest edit on every item; walk the histories.
  let unknown = false;
  for (const it of items.slice(0, MAX_VERSION_ITEMS)) {
    const r = await userEditedSince(it, accountId, since, { run, versions });
    if (r === true) return true;
    if (r === 'unknown') unknown = true;
  }
  if (unknown || items.length > MAX_VERSION_ITEMS || contributed?._links?.next) return 'unknown';
  return false;
}

/**
 * Pure. Given the audit window and the wider probes that came back inactive
 * or active, name the dormancy band. Severity sorts the report: the longer
 * dormant, the higher up.
 */
export const PROBES = [180, 365];

export function classifyDormancy(days, probeResults) {
  const wider = PROBES.filter((p) => p > days);
  // The band's lower bound is the last probe that found nothing: inactive in
  // 90 and in 180 but active in 365 means 180–365 days, not 90–365.
  let floor = days;
  for (let i = 0; i < wider.length; i++) {
    const p = wider[i];
    if (probeResults[p] === true) {
      return { bucket: `${floor}-${p}`, label: `${floor}–${p} days`, severity: i + 1 };
    }
    floor = p;
  }
  return {
    bucket: `over-${floor}`,
    label: floor >= 365 ? 'Over a year, or never' : `Over ${floor} days`,
    severity: wider.length + 1,
  };
}

/**
 * Runs the probes for a candidate the sweep could not vouch for. `known`
 * holds the answer of each window already checked ({ days: true | false |
 * 'unknown' }) and gets each new one as it comes, so work that stopped part
 * way through a person (Confluence's hourly limit) carries on from the
 * windows already answered instead of from the start.
 */
export async function verifyCandidate(accountId, days, { run = null, versions = null, known = {} } = {}) {
  const within = async (window) => {
    if (known[window] === undefined) known[window] = await wasActiveWithin(accountId, window, { run, versions });
    return known[window];
  };
  const first = await within(days);
  if (first === true) return { active: true };
  if (first === 'unknown') return { active: true, unverified: true };

  const probeResults = {};
  for (const p of PROBES) {
    if (p <= days) continue;
    const r = await within(p);
    probeResults[p] = r !== false; // 'unknown' closes the band conservatively
    if (probeResults[p]) break; // found the band; no need to look wider
  }
  return { active: false, ...classifyDormancy(days, probeResults) };
}

// ---------------------------------------------------------------------------
// Self-test: which of the calls the scan needs does this site allow?
// ---------------------------------------------------------------------------

/**
 * One cheap call per endpoint the scan depends on, each reported by outcome.
 * Shown to the admin when a scan fails on a permission error, so the message
 * names the exact missing grant instead of "something was refused". A scope
 * added in an update is only granted when the admin accepts the upgrade, and
 * this is how they find that out.
 */
export async function diagnose(run = null) {
  const results = [];
  const attempt = async (name, scope, fn) => {
    try {
      const value = await fn();
      results.push({ name, scope, ok: true });
      return value;
    } catch (err) {
      // Confluence's hourly limit says nothing about a permission: the check cannot run just now.
      if (mustWait(err)) throw err;
      results.push({ name, scope, ok: false, status: err?.status ?? null, error: String(err?.message ?? err) });
      return null;
    }
  };

  const users = await attempt('List the site\'s licensed users', 'read:content-details:confluence', () =>
    getJson(route`/wiki/rest/api/search/user?${searchParams({ cql: 'type = user', limit: 5 })}`, { asUser: true, run })
  );
  if (users) {
    const n = users?.totalSize ?? users?.size ?? (users?.results ?? []).length;
    results[results.length - 1].name += ` (${n} found)`;
  }
  const firstUser = users?.results?.[0]?.user?.accountId ?? users?.results?.[0]?.accountId ?? null;
  if (firstUser) {
    await attempt('Read user profiles', 'read:confluence-user', () =>
      getJson(route`/wiki/rest/api/user/bulk?${searchParams({ accountId: firstUser, limit: 1 })}`, { asUser: true, run })
    );
  } else {
    results.push({ name: 'Read user profiles', scope: 'read:confluence-user', ok: null, note: 'skipped: no user to look up' });
  }

  await attempt('List the groups that grant Confluence', 'read:confluence-groups', () =>
    getJson(route`/wiki/rest/api/group?${searchParams({ accessType: 'user', limit: 5 })}`, { asUser: true, run })
  );
  if (firstUser) {
    await attempt("Read a user's groups", 'read:confluence-user', () =>
      getJson(route`/wiki/rest/api/user/memberof?${searchParams({ accountId: firstUser, limit: 5 })}`, { asUser: true, run })
    );
  }

  const content = await attempt('Search recently modified content', 'search:confluence', () =>
    searchContent(searchParams({ cql: 'type = page order by lastmodified desc', limit: 1 }), run)
  );
  const firstPage = content?.results?.[0]?.id ?? null;
  if (firstPage) {
    await attempt('Read a page\'s version history', 'read:page:confluence', () =>
      getJson(route`/wiki/api/v2/pages/${firstPage}/versions?${searchParams({ limit: 1 })}`, { run })
    );
  } else {
    results.push({ name: 'Read a page\'s version history', scope: 'read:page:confluence', ok: null, note: 'skipped: the site has no pages yet' });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Groups: which ones grant Confluence, and which ones a user is in
// ---------------------------------------------------------------------------

export const PRODUCT = 'Confluence';

/**
 * Confluence has no application-role endpoint, but its group list can be
 * filtered by the global permission a group holds: `user` (Can use — the
 * seat), `admin` (Confluence admin) and `site-admin`. Members of any of these
 * hold a seat; the admin ones are never removed (see reclaim.js).
 */
export const ACCESS_TYPES = ['user', 'admin', 'site-admin'];
const GROUP_PAGE = 200;
const MAX_GROUPS = 5000;

/** Pure: a v1 group object -> { id, name }, or null when it carries no id. */
export const normaliseGroup = (g) => (g?.id ? { id: String(g.id), name: g.name ?? String(g.id) } : null);

/**
 * Pure: group lists per access type -> { groupId -> { name, products, admin } }.
 * A group that appears under more than one type keeps the stricter flag.
 */
export function buildGroupsMeta(byType) {
  const meta = {};
  for (const type of ACCESS_TYPES) {
    for (const raw of byType?.[type] ?? []) {
      const g = normaliseGroup(raw);
      if (!g) continue;
      const entry = meta[g.id] ?? { name: g.name, products: [PRODUCT], admin: false };
      if (type !== 'user') entry.admin = true;
      meta[g.id] = entry;
    }
  }
  return meta;
}

/**
 * Pure fallback for sites whose group list cannot be filtered by permission:
 * the groups Atlassian itself creates for product access and administration,
 * recognised by name. Custom access groups are missed, which the UI says.
 */
export function guessAccessGroups(groups) {
  const meta = {};
  for (const raw of groups ?? []) {
    const g = normaliseGroup(raw);
    if (!g) continue;
    const n = g.name.toLowerCase();
    if (/^confluence-users(-|$)/.test(n)) meta[g.id] = { name: g.name, products: [PRODUCT], admin: false };
    else if (/^(confluence-admins?|confluence-administrators|site-admins|org-admins|administrators)(-|$)/.test(n)) {
      meta[g.id] = { name: g.name, products: [PRODUCT], admin: true };
    }
  }
  return meta;
}

async function fetchGroupPages(params, asUser, run) {
  const out = [];
  let start = 0;
  while (out.length < MAX_GROUPS) {
    const body = await getJson(route`/wiki/rest/api/group?${searchParams({ ...params, start, limit: GROUP_PAGE })}`, {
      asUser,
      run,
      most: mostFor(GROUP_PAGE, true),
    });
    const results = body?.results ?? [];
    out.push(...results);
    // The next page starts where this one ended, however short it was.
    if (isLastPage(body, results.length, GROUP_PAGE)) break;
    start += results.length;
  }
  return out;
}

/**
 * { groupId -> { name, products, admin } } for every group that grants
 * Confluence, plus `source`: 'permissions' when Confluence answered the
 * permission filter, 'names' when the app had to fall back to group names.
 * Read as the admin by default: the identity the site answers reliably.
 */
export async function fetchAccessGroups({ asUser = true, run = null } = {}) {
  const byType = {};
  try {
    for (const type of ACCESS_TYPES) byType[type] = await fetchGroupPages({ accessType: type }, asUser, run);
  } catch (err) {
    if (err.status !== 400) throw err;
    // The permission filter is not understood here: recognise the standard groups by name.
    return { groupsMeta: guessAccessGroups(await fetchGroupPages({}, asUser, run)), source: 'names' };
  }
  return { groupsMeta: buildGroupsMeta(byType), source: 'permissions' };
}

/** The most one page of a person's groups can cost. */
export const USER_GROUPS_POINTS = mostFor(GROUP_PAGE, true);

/** The groups a user is in right now: [{ id, name }]. */
export async function fetchUserGroups(accountId, { asUser = false, run = null } = {}) {
  const out = [];
  let start = 0;
  while (out.length < MAX_GROUPS) {
    const params = searchParams({ accountId, start, limit: GROUP_PAGE });
    const body = await getJson(route`/wiki/rest/api/user/memberof?${params}`, { asUser, run, most: USER_GROUPS_POINTS });
    const results = body?.results ?? [];
    out.push(...results.map(normaliseGroup).filter(Boolean));
    if (isLastPage(body, results.length, GROUP_PAGE)) break;
    start += results.length;
  }
  return out;
}

/**
 * Pure: from a page of the site's user search (expand=operations), does this
 * account still hold a Confluence seat? true | false | null (null: the search
 * returned the account without its operations, so nothing can be concluded).
 * An account the search no longer returns holds no seat.
 */
export function seatHeldInSearch(results, accountId) {
  if (!Array.isArray(results)) return null;
  const me = results.map((r) => r?.user ?? r).find((u) => u?.accountId === accountId);
  if (!me) return false;
  if (!Array.isArray(me.operations)) return null;
  return me.operations.some((o) => o?.operation === 'use' && o?.targetType === 'application');
}

/**
 * Does Confluence still let this account use the site? true | false | null.
 * Asked after a reclaim, so the app reports what Confluence says rather than
 * what it hoped. It asks the site's user directory, the same search the seat
 * count uses, because `/wiki/rest/api/user?expand=operations` keeps reporting
 * "use" for an account that has just lost product access while the directory
 * (and Atlassian's count) already drop it.
 */
export async function canUseConfluence(accountId, { asUser = true, run = null } = {}) {
  const body = await getJson(route`/wiki/rest/api/search/user?${oneUserParams(accountId)}`, { asUser, run, most: ONE_USER_POINTS });
  return seatHeldInSearch(body?.results, accountId);
}

const ONE_USER_LIMIT = 5;
/** The most one look-up of a person in the site's user directory can cost. */
export const ONE_USER_POINTS = mostFor(ONE_USER_LIMIT, true);

const oneUserParams = (accountId) =>
  searchParams({
    cql: `type = user and user.accountid = ${quote(accountId)}`,
    limit: ONE_USER_LIMIT,
    expand: 'operations',
  });

/**
 * Pure: from the same search, may this account administer Confluence?
 * true | false | null (null: the account came back without its operations).
 * The operations are those of the account looked up, not of the admin asking:
 * checked on a live site on 14 Nov 2026, where a site admin looking up an
 * ordinary account got "use" without "administer". An account the search no
 * longer returns holds no seat here, so it is not an admin of this site.
 */
export function administersInSearch(results, accountId) {
  if (!Array.isArray(results)) return null;
  const u = results.map((r) => r?.user ?? r).find((x) => x?.accountId === accountId);
  if (!u) return false;
  if (!Array.isArray(u.operations)) return null;
  return u.operations.some((o) => o?.operation === 'administer' && o?.targetType === 'application');
}

/**
 * May this account administer Confluence right now? true | false | null.
 * Asked just before a reclaim: an admin role can be given to a person
 * directly, or come through a group that grants no Confluence seat, and the
 * groups alone would miss both.
 */
export async function administersConfluence(accountId, { asUser = true, run = null } = {}) {
  const body = await getJson(route`/wiki/rest/api/search/user?${oneUserParams(accountId)}`, { asUser, run, most: ONE_USER_POINTS });
  return administersInSearch(body?.results, accountId);
}

const COUNT_PAGES = 15; // 3,000 accounts; beyond that the count is reported as partial

/**
 * How many accounts can use Confluence right now, as the admin, from the same
 * list the scan uses. Shown with a reclaim run's result, so the admin sees the
 * site's own number. Bounded, so a very large site gets a partial count
 * flagged as such rather than a slow page.
 *
 * The search's `totalSize` counts every account it lists, apps and bots
 * included, which the count leaves out (filterLicensedUsers), so it is not
 * the count. But one small request for it says how many pages the count
 * needs: a list longer than COUNT_PAGES pages can only end as a partial
 * count, which the page does not show, so it is not read at all; and a
 * count that does not fit in what the run may still spend is left out
 * (`skipped`) rather than eat the room the reclaim needs.
 */
export async function countLicensedUsers(run = null) {
  const probe = await getJson(route`/wiki/rest/api/search/user?${searchParams({ cql: 'type = user', limit: 1 })}`, {
    asUser: true,
    run,
    most: mostFor(1, true),
  });
  const total = Number.isFinite(probe?.totalSize) ? probe.totalSize : null;
  if (total !== null && total > COUNT_PAGES * USER_PAGE) return { count: null, exact: false };
  const pages = total === null ? COUNT_PAGES : Math.max(1, Math.ceil(total / USER_PAGE));
  if (run && run.kind !== 'screen' && !run.fits(pages * mostFor(USER_PAGE, true))) return { count: null, exact: false, skipped: true };
  let start = 0;
  let count = 0;
  for (let i = 0; i < COUNT_PAGES; i++) {
    const page = await fetchUserPage(start, run);
    count += page.users.length;
    if (page.isLast) return { count, exact: true };
    start = page.nextStart;
  }
  return { count, exact: false };
}
