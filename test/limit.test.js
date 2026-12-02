import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeSite, item } from './fakes/confluence-site.js';
import { loadServer, reset, drain, call, stored, ADMIN } from './helpers.js';
import { waitMessage, busyMessage, waitStep, nextHour, hourOf, SHARES } from '../src/lib/hourly-limit.js';
import { isStale, sweepPaysOff, SWEEP_LOOKBACK_PAGES, SWEEP_NEW_PER_PAGE } from '../src/lib/scan.js';

/**
 * Confluence's hourly limit on a fake site: a quota 429 and the site's share
 * running out in the middle of a scan, the user listing and a reclaim; the
 * administrator check answered 429; the words on the page; and the cheaper
 * reads (version lists once, the sweep that stops when it no longer pays,
 * the seat count, the group map kept for a reclaim run).
 */

let server;
let site;

const HOUR = 3_600_000;
const QUOTA = (retryAfter = 1800) => ({ status: 429, headers: { 'RateLimit-Reason': 'confluence-quota-global-based', 'Retry-After': String(retryAfter) }, body: {} });
const SHORT = (retryAfter = 7) => ({ status: 429, headers: { 'Retry-After': String(retryAfter) }, body: {} });

// The clock the app sees: ten minutes past a full hour, moved on by `later`.
const realNow = Date.now;
let offset = 0;
const later = (ms) => {
  offset += ms;
};

before(async () => {
  server = await loadServer();
});

beforeEach(() => {
  const base = (Math.floor(realNow() / HOUR) + 1) * HOUR + 10 * 60_000;
  offset = base - realNow();
  Date.now = () => realNow() + offset;
  site = makeSite();
  site.addUser(ADMIN, ['g-users', 'g-site']);
  site.lastCreated[ADMIN] = 1;
  site.addUser('u-busy', ['g-users']);
  site.lastCreated['u-busy'] = 3;
  for (const id of ['u-a', 'u-b', 'u-c']) site.addUser(id, ['g-users']); // never contributed
  reset(site);
});

afterEach(() => {
  Date.now = realNow;
});

const state = () => stored('scan:state');
const status = () => call(server, 'getStatus');
const listed = async () => (await call(server, 'getAllRows')).rows.map((r) => r.accountId).sort();
const callKey = (c) => `${c.method} ${c.path}`;
const cqlOf = (p) => new URL(p, 'https://acme.atlassian.net').searchParams.get('cql') ?? '';
const pathOf = (p) => new URL(p, 'https://acme.atlassian.net').pathname;
const productCalls = () => globalThis.__calls.length;
const spent = () => stored('hourly-limit:spent');

/** Start a scan and list the users, as the page does, up to the first queue event. */
async function startAndList() {
  const started = await call(server, 'startScan', { days: 90 });
  assert.equal(started.ok, true, started.error);
  for (let i = 0; i < 20; i++) {
    const res = await call(server, 'listUsers', { run: started.state.run });
    assert.equal(res.ok, true, res.error);
    if (res.done) break;
  }
  return started.state.run;
}

/** Run the next queued event, as Forge would deliver it (delays are the test's to keep). */
const runNext = async () => server.worker.handler(globalThis.__queue.shift());

/** Run queued events until the scan is done; fails on a wait. */
async function finish() {
  for (let i = 0; i < 200 && globalThis.__queue.length; i++) {
    assert.ok(!state().wait || state().wait.until <= Date.now(), 'not waiting');
    await runNext();
  }
  assert.equal(state().status, 'complete', state().error);
}

// --- a quota 429 in the middle of a scan --------------------------------------------

test('a quota 429 in the middle of the per-user check: the scan waits, reads nothing before the time, then carries on and reads nothing twice', async () => {
  await startAndList();
  await runNext(); // the sweep
  assert.equal(state().phase, 'verify');

  // The first 180-day check of anyone is refused: Confluence's hourly pool is used up.
  const real = site.handle;
  let refused = null;
  site.handle = (method, p, body, as) => {
    if (!refused && pathOf(p) === '/wiki/rest/api/content/search' && /^creator = .*now\("-180d"\)/.test(cqlOf(p))) {
      refused = `${method} ${p}`;
      return QUOTA(1800);
    }
    return real(method, p, body, as);
  };
  const t0 = Date.now();
  const res = await runNext();
  assert.equal(res, undefined, 'not a retry request: Forge must not ask again in a few seconds');
  assert.ok(refused);
  const s = state();
  assert.equal(s.status, 'running');
  assert.equal(s.phase, 'verify');
  assert.equal(s.wait.why, 'quota');
  assert.ok(Math.abs(s.wait.until - (t0 + 1800_000)) < 2000, 'waits as long as Confluence asked');
  assert.ok(s.verifyPartial?.who && !JSON.stringify(s.verifyPartial).includes('u-'), 'the person it was on is kept by a hash, not by account ID');
  assert.deepEqual(Object.keys(s.verifyPartial.known), ['90'], 'the 90-day answer is kept');
  assert.equal(globalThis.__queue.length, 1);
  assert.equal(globalThis.__queue[0].delayInSeconds, 900, 'Forge lets an event wait 15 minutes at most');
  assert.deepEqual(globalThis.__queue[0].body, { run: s.run, seq: s.seq });

  // The page: not stuck, the wait in words, Cancel still there.
  const polled = await status();
  assert.equal(polled.stale, false);
  assert.equal(polled.waitText, waitMessage('Confluence', s.wait, Date.now(), 'The scan'));
  // Long after the last write, but still waiting: not stuck.
  assert.equal(isStale({ ...s, updatedAt: new Date(Date.now() - HOUR).toISOString() }, Date.now()), false);

  // A wake-up before the time reads nothing, and queues the next look.
  later(15 * 60_000);
  const before = globalThis.__calls.map(callKey);
  await runNext();
  assert.equal(productCalls(), before.length, 'no Confluence call before the time');
  assert.equal(globalThis.__queue.length, 1);
  assert.equal(globalThis.__queue[0].delayInSeconds, waitStep(s.wait.until, Date.now()));
  assert.equal(state().seq, s.seq + 1);

  // After the time it carries on from where it stopped.
  later(16 * 60_000);
  await finish();
  const after = globalThis.__calls.slice(before.length).map(callKey);
  assert.ok(after.length > 5, 'the check went on');
  assert.deepEqual(after.filter((k) => before.includes(k)), [refused], 'only the refused request is asked again');
  assert.deepEqual(await listed(), ['u-a', 'u-b', 'u-c']);
  assert.equal(state().wait, null);
  assert.equal(state().verifyPartial, null);
});

test('the site\'s share running out in the middle of the sweep: it waits for the next hour, then reads on from the page it stopped at', async () => {
  // 150 people, each seen editing in the sweep, which comes in three pages.
  const editors = Array.from({ length: 150 }, (_, n) => `u-e${String(n).padStart(3, '0')}`);
  for (const id of editors) site.addUser(id, ['g-users']);
  site.sweep = editors.map((id, n) => item('page', `p${n}`, id, 1));
  site.sweepPageSize = 50;
  await startAndList();

  // This hour the site has 60 points of its scan share left: one sweep page.
  globalThis.__kvs.set('hourly-limit:spent', { hour: hourOf(Date.now()), scan: SHARES.scan - 60, background: 0, screen: 0 });
  const before = globalThis.__calls.map(callKey);
  await runNext();
  const s = state();
  assert.equal(s.phase, 'content');
  assert.equal(s.contentPages, 1, 'one page read, its cursor saved');
  assert.deepEqual(s.wait, { until: nextHour(Date.now()), why: 'share' });
  const sweepCalls = globalThis.__calls.slice(before.length).filter((c) => pathOf(c.path) === '/wiki/rest/api/content/search');
  assert.equal(sweepCalls.length, 1, 'the request that did not fit was not made');
  assert.equal((await status()).waitText, waitMessage('Confluence', s.wait, Date.now(), 'The scan'));
  assert.match((await status()).waitText, /^The scan has read as much from Confluence as this app may in one hour on one site\. It carries on by itself in about 51 minutes; nothing is lost and you can leave this page\.$/);

  // Before the hour turns: nothing is read.
  const n = productCalls();
  await runNext();
  assert.equal(productCalls(), n);

  // The next hour: a new share, and the sweep goes on at page two.
  later(nextHour(Date.now()) - Date.now() + 1000);
  const mid = globalThis.__calls.map(callKey);
  await finish();
  const rest = globalThis.__calls.slice(mid.length);
  assert.ok(!rest.some((c) => callKey(c) === callKey(sweepCalls[0])), 'the first page is not read again');
  assert.equal(rest.filter((c) => pathOf(c.path) === '/wiki/rest/api/content/search' && /^type in/.test(cqlOf(c.path))).length, 2);
  assert.deepEqual(await listed(), ['u-a', 'u-b', 'u-c']);
  assert.ok(spent().scan > 0 && spent().scan < SHARES.scan, 'the new hour is counted from nothing');
});

// --- the user listing ------------------------------------------------------------------

test('listing: on the hourly limit the pages read are saved and the cursor moves; a call before the time reads nothing; after it, nothing is read twice', async () => {
  for (let n = 0; n < 250; n++) site.addUser(`u-l${String(n).padStart(3, '0')}`, ['g-users']);
  const started = await call(server, 'startScan', { days: 90 });
  const run = started.state.run;
  const real = site.handle;
  let refused = null;
  site.handle = (method, p, body, as) => {
    if (pathOf(p) === '/wiki/rest/api/search/user' && new URL(p, 'https://x').searchParams.get('start') === '200' && !cqlOf(p).includes('accountid')) {
      refused = `${method} ${p}`;
      return QUOTA(600);
    }
    return real(method, p, body, as);
  };
  const first = await call(server, 'listUsers', { run, tab: 'tab-1' });
  assert.equal(first.ok, true);
  assert.equal(first.done, false);
  assert.equal(first.wait.why, 'quota');
  assert.match(first.waitText, /Listing the users carries on in about 10 minutes while this page is open/);
  assert.equal(state().directoryCursor, 200, 'the cursor moved past the page read in full');
  assert.equal(state().usersFound, 200, 'its users are saved');
  const saved = [...Array(16).keys()].reduce((sum, s) => sum + Object.keys(stored(`scan:${run}:users:${s}`) ?? {}).length, 0);
  assert.equal(saved, 200);
  assert.ok(spent().scan > 0, 'the listing is counted as a scan');
  assert.equal((await status()).stale, false);

  // Before the time: nothing but the administrator check.
  const n = globalThis.__calls.length;
  const again = await call(server, 'listUsers', { run, tab: 'tab-1' });
  assert.equal(again.wait.why, 'quota');
  assert.deepEqual(globalThis.__calls.slice(n).map((c) => pathOf(c.path)), ['/wiki/rest/api/user/current']);

  site.handle = real;
  later(11 * 60_000);
  const before = globalThis.__calls.map(callKey);
  const done = await call(server, 'listUsers', { run, tab: 'tab-1' });
  assert.equal(done.done, true);
  assert.equal(state().usersFound, 255);
  const after = globalThis.__calls.slice(before.length).map(callKey);
  assert.deepEqual(after.filter((k) => before.includes(k) && !k.includes('/user/current')), [refused], 'only the refused page is asked again');
  assert.equal(state().wait, null);
});

test('listing: a short 429 also keeps the pages read and moves the cursor, then asks the page to wait a moment', async () => {
  for (let n = 0; n < 250; n++) site.addUser(`u-l${String(n).padStart(3, '0')}`, ['g-users']);
  const started = await call(server, 'startScan', { days: 90 });
  let bulk = 0;
  const real = site.handle;
  site.handle = (method, p, body, as) => (pathOf(p) === '/wiki/rest/api/user/bulk' && ++bulk === 5 ? SHORT(9) : real(method, p, body, as));
  const res = await call(server, 'listUsers', { run: started.state.run });
  assert.equal(res.retryAfter, 9);
  assert.equal(state().directoryCursor, 200);
  assert.equal(state().usersFound, 200);
  assert.equal(state().wait, null, 'a short pause is not a wait for the hour');
});

test('listing: a second tab does not list pages the first tab is listing', async () => {
  const started = await call(server, 'startScan', { days: 90 });
  const run = started.state.run;
  let release;
  site.holdAt = { path: '/wiki/rest/api/search/user', until: new Promise((resolve) => (release = resolve)) };
  const held = call(server, 'listUsers', { run, tab: 'tab-1' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const n = globalThis.__calls.length;
  const other = await call(server, 'listUsers', { run, tab: 'tab-2' });
  assert.equal(other.ok, true);
  assert.equal(other.elsewhere, true);
  assert.deepEqual(globalThis.__calls.slice(n).map((c) => pathOf(c.path)), ['/wiki/rest/api/user/current'], 'nothing listed');
  release();
  assert.equal((await held).done, true);
  assert.equal(state().usersFound, 5);
  assert.equal(globalThis.__queue.length, 1);
  // The page knows the other tab is at work, so it only watches.
  const page = readFileSync(new URL('../src/frontend/index.jsx', import.meta.url), 'utf8');
  assert.match(page, /invoke\('listUsers', \{ run, tab: TAB \}\)/);
  assert.match(page, /if \(res\.done \|\| res\.elsewhere\) return;/);
});

// --- starting a scan ----------------------------------------------------------------------

test('a scan does not start when the groups that grant Confluence cannot be read because of a 429', async () => {
  await startAndList();
  await finish();
  const report = stored('report:meta');
  const last = state();

  site.once['GET /wiki/rest/api/group'] = [SHORT(4)];
  const short = await call(server, 'startScan', { days: 90 });
  assert.equal(short.busy, true);
  assert.equal(short.error, 'Confluence asked the app to slow down. Try again in a minute.');
  assert.deepEqual(state(), last);

  site.once['GET /wiki/rest/api/group'] = [QUOTA(1500)];
  const refused = await call(server, 'startScan', { days: 90 });
  assert.equal(refused.ok, false);
  assert.equal(refused.busy, true);
  assert.equal(refused.error, busyMessage('Confluence', 1500_000));
  assert.ok(!/update Seat Reclaim|Manage apps/.test(refused.error), 'nothing about permissions or updates');
  assert.deepEqual(state(), last, 'no scan started, the last one left as it was');
  assert.deepEqual(stored('report:meta'), report);
  // Until then a scan is refused without asking Confluence for the groups again.
  const n = globalThis.__calls.length;
  assert.equal((await call(server, 'startScan', { days: 90 })).busy, true);
  assert.deepEqual(globalThis.__calls.slice(n).map((c) => pathOf(c.path)), ['/wiki/rest/api/user/current']);

  // A permission refusal still starts the scan, with the warning written for it.
  later(1501_000);
  site.once['GET /wiki/rest/api/group'] = [{ status: 403, body: { message: 'Forbidden' } }];
  const started = await call(server, 'startScan', { days: 90 });
  assert.equal(started.ok, true);
  assert.ok(started.state.warnings.some((w) => /could not read which groups grant Confluence/.test(w)));
});

// --- the administrator check ---------------------------------------------------------------

test('the administrator check answered 429 means "busy", never "not an administrator"; a passed check is remembered for reads only', async () => {
  site.once['GET /wiki/rest/api/user/current'] = [QUOTA(1200), SHORT(5)];
  const quota = await status();
  assert.equal(quota.ok, false);
  assert.equal(quota.busy, true);
  assert.equal(quota.forbidden, undefined, 'not "Access denied"');
  assert.equal(quota.error, busyMessage('Confluence', 1200_000));
  const short = await status();
  assert.equal(short.busy, true);
  assert.equal(short.error, 'Confluence asked the app to slow down. Try again in a minute.');

  // A check that passes is remembered for two minutes, under a hash.
  assert.equal((await status()).ok, true);
  const remembered = [...globalThis.__kvs.keys()].filter((k) => k.startsWith('hourly-limit:admin:'));
  assert.equal(remembered.length, 1);
  assert.ok(!remembered[0].includes(ADMIN), 'the account ID is not in the key');
  assert.ok(!JSON.stringify(stored(remembered[0])).includes(ADMIN), 'nor in the value');

  // From now on Confluence refuses every call.
  const real = site.handle;
  site.handle = () => QUOTA(1200);
  const n = globalThis.__calls.length;
  for (const key of ['getStatus', 'getSettings']) assert.equal((await call(server, key)).ok, true, `${key} reads with the remembered check`);
  assert.equal(globalThis.__calls.length, n, 'the status poll asks Confluence nothing');
  // Anything that changes something asks Confluence again, and is told to wait.
  for (const [key, payload] of [
    ['saveSettings', { seatCosts: { Confluence: 70 } }],
    ['setProtected', { accountId: 'u-a', protected: true }],
    ['startScan', { days: 90 }],
    ['cancelScan', {}],
    ['reclaim', { accountIds: ['u-a'] }],
    ['undo', { entryId: 'x' }],
    ['getSeatCount', {}],
  ]) {
    const res = await call(server, key, payload);
    assert.equal(res.busy, true, key);
    assert.equal(res.forbidden, undefined, key);
  }
  assert.equal(site.removed.length, 0);
  assert.equal(stored('protected'), undefined);
  // Two minutes on, a read asks again.
  later(121_000);
  assert.equal((await status()).busy, true);
  site.handle = real;
  assert.equal((await status()).ok, true);
});

test('the Rovo agent reads with the remembered check and says when to try again', async () => {
  await startAndList();
  await finish();
  later(121_000); // the check the scan passed is no longer remembered
  const me = { principal: { accountId: ADMIN } };
  site.once['GET /wiki/rest/api/user/current'] = [QUOTA(900)];
  assert.equal(await server.agent.getReclaimSummary({}, me), busyMessage('Confluence', 900_000));
  assert.equal((await server.agent.getReclaimSummary({}, me)).licensedUsers, 5);
  // Remembered now; the names it reads are refused.
  const real = site.handle;
  site.handle = (method, p, body, as) => (pathOf(p) === '/wiki/rest/api/user/bulk' ? QUOTA(900) : real(method, p, body, as));
  assert.match(await server.agent.listReclaimCandidates({}, me), /^Confluence's hourly limit for this app is used up\. Try again in about 15 minutes\.$/);
});

test('a screen read refused by the hourly limit is a busy answer with the words, not an error', async () => {
  await startAndList();
  await finish();
  site.once['GET /wiki/rest/api/user/bulk'] = [QUOTA(300 + 1)];
  const rows = await call(server, 'getAllRows');
  assert.equal(rows.ok, false);
  assert.equal(rows.busy, true);
  assert.match(rows.error, /^Confluence's hourly limit for this app is used up\. Try again in about 6 minutes\.$/);
  assert.ok(spent().screen > 0, 'the page\'s reads are counted as screen');
});

// --- reclaim runs ----------------------------------------------------------------------------

async function scanned() {
  await startAndList();
  await finish();
}

const LINE = (minutes) => `Confluence's hourly limit for this app is used up, so nothing was changed for this person. Try again in about ${minutes} minutes.`;

test('reclaim: the hourly limit on a person\'s activity check stops the batch; they and everyone after them are "Not processed", nothing changed', async () => {
  await scanned();
  const real = site.handle;
  let creatorSearches = 0;
  site.handle = (method, p, body, as) =>
    pathOf(p) === '/wiki/rest/api/content/search' && /^creator/.test(cqlOf(p)) && ++creatorSearches === 2 ? QUOTA(1800) : real(method, p, body, as);
  const res = await call(server, 'reclaim', { accountIds: ['u-a', 'u-b', 'u-c'] });
  assert.equal(res.ok, true);
  assert.deepEqual(res.results.map((r) => [r.accountId, Boolean(r.ok), Boolean(r.notProcessed)]), [['u-a', true, false], ['u-b', false, true], ['u-c', false, true]]);
  for (const r of res.results.slice(1)) {
    assert.equal(r.error, LINE(30));
    assert.equal(r.retry, undefined, 'not sent again in a minute');
  }
  assert.equal(res.stopped.why, 'quota');
  assert.equal(res.stopped.text, LINE(30));
  assert.equal(res.retryAfter, null);
  assert.deepEqual(site.removed.map((r) => r.accountId), ['u-a']);
  assert.equal((await call(server, 'getHistory', { page: 0 })).total, 1);
});

test('reclaim: a 429 on the groups that grant Confluence stops the batch before anyone is changed; the scan\'s group map is not used', async () => {
  await scanned();
  site.once['GET /wiki/rest/api/group'] = [SHORT(7)];
  const short = await call(server, 'reclaim', { accountIds: ['u-a', 'u-b'] });
  assert.equal(short.retryAfter, 7);
  assert.deepEqual(short.results.map((r) => r.retry), [true, true]);
  assert.equal(site.removed.length, 0);

  site.once['GET /wiki/rest/api/group'] = [QUOTA(1800)];
  const res = await call(server, 'reclaim', { accountIds: ['u-a', 'u-b'] });
  assert.ok(res.results.every((r) => r.notProcessed && r.error === LINE(30)));
  assert.equal(res.stopped.why, 'quota');
  assert.equal(site.removed.length, 0);
  assert.ok(!globalThis.__calls.some((c) => pathOf(c.path) === '/wiki/rest/api/user/memberof' && c.as === 'user'), 'nobody\'s groups were read');
});

test('reclaim: when the site\'s share is used up the batch reads nothing and nobody is processed', async () => {
  await scanned();
  globalThis.__kvs.set('hourly-limit:spent', { hour: hourOf(Date.now()), scan: SHARES.scan, background: 0, screen: 0 });
  const n = globalThis.__calls.length;
  const res = await call(server, 'reclaim', { accountIds: ['u-a', 'u-b'] });
  assert.deepEqual(globalThis.__calls.slice(n).map((c) => pathOf(c.path)), ['/wiki/rest/api/user/current']);
  assert.equal(res.stopped.why, 'share');
  for (const r of res.results) {
    assert.equal(r.notProcessed, true);
    assert.equal(r.error, 'Seat Reclaim has read as much from Confluence as it may in one hour on this site, so nothing was changed for this person. Try again in about 51 minutes.');
  }
  assert.equal(site.removed.length, 0);
});

test('reclaim: a person needs room for all their reads and leaves before anything is read for them', async () => {
  await scanned();
  // Room for one person (478 points before anything is read for them), not two.
  const left = 500;
  globalThis.__kvs.set('hourly-limit:spent', { hour: hourOf(Date.now()), scan: SHARES.scan - left, background: 0, screen: 0 });
  const n = globalThis.__calls.length;
  const res = await call(server, 'reclaim', { accountIds: ['u-a', 'u-b'] });
  assert.equal(res.results[0].ok, true);
  assert.equal(res.results[1].notProcessed, true);
  assert.equal(res.stopped.why, 'share');
  assert.deepEqual(site.removed.map((r) => r.accountId), ['u-a']);
  assert.ok(!globalThis.__calls.slice(n).some((c) => c.path.includes('u-b')), 'nothing read for the second person');
});

test('reclaim: the hourly limit between two leaves of one person is recorded as partly reclaimed, and nobody after them is processed', async () => {
  site.groups['g-extra'] = { name: 'marketing-readers', members: ['u-a'], access: 'user' };
  await scanned();
  const real = site.handle;
  let deletes = 0;
  site.handle = (method, p, body, as) => (method === 'DELETE' && ++deletes === 2 ? QUOTA(1800) : real(method, p, body, as));
  const res = await call(server, 'reclaim', { accountIds: ['u-a', 'u-b'] });
  const [a, b] = res.results;
  assert.equal(a.partial, true);
  assert.equal(a.groupsLeft.length, 1);
  assert.deepEqual(a.freedProducts, [], 'the seat is still held through the group that was not left');
  assert.match(a.error, /^Confluence's hourly limit for this app is used up\. Nothing was changed for this group; try again in about 30 minutes\.$/);
  assert.equal(b.notProcessed, true);
  assert.equal(res.stopped.why, 'quota');
  const [entry] = (await call(server, 'getHistory', { page: 0 })).entries;
  assert.equal(entry.status, 'partial');
  assert.deepEqual(entry.groups.map((g) => [g.ok, Boolean(g.quota)]), [[true, false], [false, true]]);
  // Undo puts back the group that was left.
  site.handle = real;
  assert.equal((await call(server, 'undo', { entryId: entry.id })).ok, true);
  assert.equal(site.added.length, 1);
});

test('reclaim: the hourly limit on the first leave changes nothing; the person is "Not processed", with no History entry, and can be tried again', async () => {
  await scanned();
  site.once['DELETE /wiki/rest/api/group/userByGroupId'] = [QUOTA(1800)];
  const res = await call(server, 'reclaim', { accountIds: ['u-a', 'u-b'] });
  assert.equal(res.results[0].notProcessed, true);
  assert.equal(res.results[0].retry, false);
  assert.equal(res.results[0].error, LINE(30));
  assert.equal(res.results[0].entryId, null);
  assert.equal(res.results[1].notProcessed, true);
  assert.equal((await call(server, 'getHistory', { page: 0 })).total, 0);
  const row = (await call(server, 'getAllRows')).rows.find((r) => r.accountId === 'u-a');
  assert.equal(row.lastAction.status, 'failed', 'still offered');
  later(31 * 60_000);
  assert.equal((await call(server, 'reclaim', { accountIds: ['u-a'] })).results[0].ok, true);
});

test('reclaim: once Confluence says its pool is nearly used up, a person with two groups to leave is not started; one with a single group is', async () => {
  site.groups['g-extra'] = { name: 'marketing-readers', members: ['u-b'], access: 'user' };
  await scanned();
  const real = site.handle;
  site.handle = async (method, p, body, as) => {
    const res = await real(method, p, body, as);
    return pathOf(p) === '/wiki/rest/api/user/memberof' && as === 'user' ? { ...res, headers: { 'X-RateLimit-NearLimit': 'true' } } : res;
  };
  const res = await call(server, 'reclaim', { accountIds: ['u-a', 'u-b'] });
  assert.equal(res.results[0].ok, true);
  assert.equal(res.results[1].notProcessed, true);
  assert.deepEqual(site.removed.map((r) => r.accountId), ['u-a']);
  // The next batch does not start: Confluence said the pool is nearly used up for this hour.
  site.handle = real;
  const next = await call(server, 'reclaim', { accountIds: ['u-c'] });
  assert.equal(next.results[0].notProcessed, true);
  assert.equal(next.stopped.why, 'quota');
});

test('reclaim: a seat the hourly limit kept the app from confirming is asked again when History next opens, however much later', async () => {
  await scanned();
  const real = site.handle;
  let left = false;
  site.handle = (method, p, body, as) => {
    if (method === 'DELETE') left = true;
    if (left && pathOf(p) === '/wiki/rest/api/search/user' && /accountid/.test(cqlOf(p))) return QUOTA(1800);
    return real(method, p, body, as);
  };
  const res = await call(server, 'reclaim', { accountIds: ['u-a'] });
  assert.equal(res.results[0].ok, true);
  assert.equal(res.results[0].seatFreed, null);
  const id = res.results[0].entryId;
  assert.equal(stored(`log:entry:${id}`).seatRecheck, true);
  site.handle = real;
  later(3 * HOUR);
  const [entry] = (await call(server, 'getHistory', { page: 0 })).entries;
  assert.equal(entry.seatFreed, true);
  assert.equal(stored(`log:entry:${id}`).seatFreed, true);
  assert.equal(stored(`log:entry:${id}`).seatRecheck, undefined);
});

test('reclaim: the groups that grant Confluence are read once for batches within five minutes', async () => {
  await scanned();
  const groupReads = () => globalThis.__calls.filter((c) => pathOf(c.path) === '/wiki/rest/api/group').length;
  const n = groupReads();
  await call(server, 'reclaim', { accountIds: ['u-a'] });
  assert.equal(groupReads() - n, 3, 'user, admin and site-admin');
  await call(server, 'reclaim', { accountIds: ['u-b'] });
  assert.equal(groupReads() - n, 3, 'the next batch reuses them');
  later(6 * 60_000);
  await call(server, 'reclaim', { accountIds: ['u-c'] });
  assert.equal(groupReads() - n, 6);
  assert.deepEqual(site.removed.map((r) => r.accountId), ['u-a', 'u-b', 'u-c']);
  // A group added since is still seen once the map is read again.
  assert.ok(stored('reclaim:groups').groupsMeta['g-users']);
});

test('the seat count is read once: a site too big for an exact count reads one small request, and a count that does not fit is left out', async () => {
  await scanned();
  let n = globalThis.__calls.length;
  const count = await call(server, 'getSeatCount');
  assert.deepEqual([count.count, count.exact], [5, true]);
  const searches = (from) => globalThis.__calls.slice(from).filter((c) => pathOf(c.path) === '/wiki/rest/api/search/user');
  assert.equal(searches(n).length, 2, 'the total, then the one page');

  const real = site.handle;
  site.handle = async (method, p, body, as) => {
    const res = await real(method, p, body, as);
    return pathOf(p) === '/wiki/rest/api/search/user' ? { ...res, body: { ...res.body, totalSize: 4200 } } : res;
  };
  n = globalThis.__calls.length;
  const big = await call(server, 'getSeatCount');
  assert.deepEqual([big.count, big.exact], [null, false]);
  assert.equal(searches(n).length, 1, 'only the total');
  site.handle = real;

  globalThis.__kvs.set('hourly-limit:spent', { hour: hourOf(Date.now()), scan: SHARES.scan - 50, background: 0, screen: 0 });
  const tight = await call(server, 'getSeatCount');
  assert.equal(tight.skipped, true);
  globalThis.__kvs.set('hourly-limit:spent', { hour: hourOf(Date.now()), scan: SHARES.scan, background: 0, screen: 0 });
  const none = await call(server, 'getSeatCount');
  assert.equal(none.busy, true, 'no room at all: the run does not start');

  // The page reads it once and works out the count after the run from the seats Confluence confirmed free.
  const page = readFileSync(new URL('../src/frontend/index.jsx', import.meta.url), 'utf8');
  assert.equal(page.match(/invoke\('getSeatCount'\)/g).length, 1);
  assert.match(page, /so it should now count \$\{before\.count - confirmed\.length\}/);
});

test('the page ends a reclaim run on the hourly limit with a line for everyone not done, and polls every 15 seconds', () => {
  const page = readFileSync(new URL('../src/frontend/index.jsx', import.meta.url), 'utf8');
  assert.match(page, /if \(res\.stopped\) \{\s+stopAll\(res\.stopped\.text\);\s+break;/);
  assert.match(page, /Not processed for \{r\.displayName \?\? r\.accountId\}: \{r\.error\}/);
  assert.match(page, /const POLL_MS = 15_000;/);
  assert.match(page, /setInterval\(refresh, POLL_MS\)/);
  assert.ok(!/setInterval\(refresh, \d/.test(page));
});

// --- cheaper reads, same answers -----------------------------------------------------------------

test('a version list is read once for every window and every person who worked on the page', async () => {
  // Both edited p1 long ago; someone else edited it last.
  site.contributed['u-a'] = [item('page', 'p1', 'u-busy')];
  site.contributed['u-b'] = [item('page', 'p1', 'u-busy')];
  await startAndList();
  await finish();
  const reads = globalThis.__calls.filter((c) => pathOf(c.path) === '/wiki/api/v2/pages/p1/versions');
  assert.equal(reads.length, 1, 'was six: two people, three windows');
  assert.deepEqual(await listed(), ['u-a', 'u-b', 'u-c']);
  assert.ok((await call(server, 'getAllRows')).rows.every((r) => r.bucket === 'over-365'));
});

test('the sweep stops once its pages prove too few new people, and the list is the same as with the whole sweep', async () => {
  const people = Array.from({ length: 30 }, (_, n) => `u-s${String(n).padStart(2, '0')}`);
  const lateOnes = ['u-late1', 'u-late2', 'u-late3'];
  const build = (paged) => {
    site = makeSite();
    site.addUser(ADMIN, ['g-users', 'g-site']);
    site.lastCreated[ADMIN] = 1;
    for (const id of ['u-a', 'u-b', 'u-c']) site.addUser(id, ['g-users']);
    for (const id of [...people, ...lateOnes]) {
      site.addUser(id, ['g-users']);
      site.lastCreated[id] = 5; // the per-user check finds them too
    }
    // Page 1: the thirty; pages 2 to 9: the same two people; page 10: three more.
    site.sweep = [
      ...people.map((id, n) => item('page', `a${n}`, id, 1)),
      ...Array.from({ length: 20 }, (_, n) => item('page', `b${n}`, people[n % 2], 1)),
      ...Array.from({ length: 400 }, (_, n) => item('comment', `c${n}`, people[n % 2], 2)),
      ...Array.from({ length: 50 }, (_, n) => item('page', `d${n}`, lateOnes[n % 3], 3)),
    ];
    site.sweepPageSize = paged ? 50 : null;
    reset(site);
  };
  const report = async () => {
    await startAndList();
    await finish();
    const meta = stored('report:meta');
    return { rows: (await call(server, 'getAllRows')).rows.map((r) => [r.accountId, r.bucket]).sort(), totals: [meta.totalUsers, meta.activeUsers, meta.dormantCount, meta.unverified] };
  };
  build(false);
  const whole = await report();
  build(true);
  const stopped = await report();
  assert.equal(state().sweepEndedEarly, true);
  assert.equal(state().contentPages, 4, 'page one proves thirty people, then three pages prove nobody new');
  assert.deepEqual(stopped, whole);
  assert.deepEqual(stopped.rows.map((r) => r[0]), ['u-a', 'u-b', 'u-c']);
  // The rule itself.
  assert.equal(sweepPaysOff([]), true);
  assert.equal(sweepPaysOff([0, 0]), true, 'fewer pages than it looks back over');
  assert.equal(sweepPaysOff(Array(SWEEP_LOOKBACK_PAGES).fill(SWEEP_NEW_PER_PAGE)), true);
  assert.equal(sweepPaysOff([...Array(SWEEP_LOOKBACK_PAGES - 1).fill(SWEEP_NEW_PER_PAGE), SWEEP_NEW_PER_PAGE - 1]), false);
});

test('the sweep stops at once when everyone listed has been seen contributing', async () => {
  site = makeSite();
  site.addUser(ADMIN, ['g-users', 'g-site']);
  site.lastCreated[ADMIN] = 1;
  site.sweep = Array.from({ length: 200 }, (_, n) => item('page', `p${n}`, ADMIN, 1));
  site.sweepPageSize = 50;
  reset(site);
  await startAndList();
  await finish();
  assert.equal(state().contentPages, 1);
  assert.equal(stored('report:meta').dormantCount, 0);
});

// --- storage --------------------------------------------------------------------------------------

test('the hourly-limit records hold no account ID and the personal data report walks past them', async () => {
  await scanned();
  await call(server, 'reclaim', { accountIds: ['u-a'] });
  const keys = [...globalThis.__kvs.keys()].filter((k) => k.startsWith('hourly-limit:') || k === 'reclaim:groups');
  assert.ok(keys.includes('hourly-limit:spent') && keys.includes('reclaim:groups') && keys.some((k) => k.startsWith('hourly-limit:admin:')));
  for (const k of keys) {
    assert.equal(server.personal.kindOf(k), null, k);
    assert.ok(!JSON.stringify(stored(k)).match(/u-a|admin-1/), k);
  }
  const s = spent();
  assert.equal(s.hour, hourOf(Date.now()));
  assert.ok(s.scan > 0 && s.screen > 0);
});

test('drain still finishes an ordinary scan that never meets the limit', async () => {
  await startAndList();
  await drain(server);
  assert.equal(state().status, 'complete');
  assert.equal(state().wait, null);
});
