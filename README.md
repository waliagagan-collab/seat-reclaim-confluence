# Seat Reclaim for Confluence

Finds licensed Confluence Cloud users who have contributed nothing in a chosen period, then
frees their seats safely: the admin reviews the list, confirms, and the app takes each
person out of the groups that grant Confluence. Every change is logged and can be undone.

It reuses the activity engine from License Audit for Confluence (same rules for what counts
as a contribution, same exhaustive per-user check) and the reclaim layer from Seat Reclaim
for Jira. See `src/lib/confluence.js` and `src/lib/reclaim.js`.

## How a seat is reclaimed

Confluence has no application-role API, but its group list can be filtered by the global
permission a group holds: `GET /wiki/rest/api/group?accessType=user|admin|site-admin`.
Members of any of those groups hold a seat. The app reads that list as the admin at scan
time and again at reclaim time (once every five minutes while a reclaim run goes on),
removes the user from the non-admin groups, and then asks Confluence whether the account can
still use the site, so it reports what Confluence says rather than what it hoped.

After each reclaim the app asks the site's user directory
(`GET /wiki/rest/api/search/user?cql=type=user and user.accountid=...&expand=operations`,
retried for a few seconds) whether the account still holds a seat, because
`/wiki/rest/api/user?expand=operations` keeps reporting access after it is gone.

| Rule | Where |
| --- | --- |
| Never reclaim a Confluence administrator: anyone in a group that Confluence gives admin or site-admin permission, or in a group that grants Confluence and has "admin" in its name (`/admin/i`), is left alone | `planReclaim` |
| Just before each reclaim, ask Confluence whether the person can administer it (the user search with `expand=operations` lists the operations of the person looked up, checked live on 14 Nov 2026). Anyone who can is left alone and their row is marked Can't reclaim; no answer means no change | `administersConfluence`, `reclaim` resolver |
| Never act on the person running the app, or on the protected list | `protectedReasonFor` |
| Act only on accounts on the current list | `getReportedIds`, `reclaim` resolver |
| Re-check activity and re-read the user's groups live before acting; the scan is a snapshot | `reclaim` resolver |
| Only leave groups that grant Confluence | `planReclaim` |
| Confirm with Confluence that the account can no longer use the site | `canUseConfluence` |
| Write the History entry before the first group is left; keep every entry, with no limit (the weekly personal data report removes only entries about closed accounts) | `saveEntry`, `addToIndex` |
| Log exactly which groups were left; undo rejoins exactly those | `saveEntry`, `undo` |
| Group changes run as the signed-in admin (`asUser`), never as the app | `src/lib/reclaim.js` |

The name rule is wide on purpose. It also matches `badminton-club` if that group grants
Confluence. For an app that removes access, a wrong "can't reclaim" is the safe mistake.

Leaving a group also removes anything else that group grants (another product, space
permissions). The confirm dialog says so.

A reclaim that changes nothing (every group refused) leaves no History entry. The reason is
kept on the person's row instead. A group managed by an identity provider refuses every
time, so that row is marked "Can't reclaim".

Someone who contributed to a whiteboard or database that another person changed last is
counted as active: apps cannot read who edited those, so the app does not guess. The same
goes for a page that is gone (404) when its version history is read: the scan carries on and
that person is counted as active. Any other refusal on a history read still fails the scan
with Confluence's message.

A reclaim that got no answer shows as "Interrupted". The row, the export and the Rovo agent
all treat that person as not ready until History has been checked (Undo there puts back every
group that was planned).

The check sees only content the app can see. If a site blocks apps from a space, work done
only in that space is not seen, and the "How it works" panel says so.

Confluence requires a **site admin** for group membership changes. A Confluence admin who is
not a site admin can scan and review, and gets a clear message if they try to reclaim.

If a site's group list cannot be filtered by permission, the standard groups
(`confluence-users-*`, `confluence-admins-*`, `site-admins`, `org-admins`, `administrators`)
are recognised by name and the page says so.

## Permissions

Read scopes as License Audit for Confluence, plus `read:confluence-groups` (the group list)
and one write scope, `write:confluence-groups`, used only for `DELETE` and
`POST /wiki/rest/api/group/userByGroupId`. A test enforces that this is the only write scope
and that no other module makes write calls. The one other scope, `report:personal-data`
(added 14 November 2026), only sends Atlassian the account IDs the app keeps (see "Personal
data reporting" below). Runs on Atlassian: no egress.

## Storage

Account IDs, group IDs and group names, and inactivity bands. People's names and emails are
never stored; they are looked up at read time. A report row holds the IDs of the person's
groups that grant Confluence, not their other groups. A History entry holds the account
IDs of the person, the approving admin and the admin who undid it, the groups left (ID and
name) and, when Confluence refused a group change, Confluence's error text. The protected
list holds the account IDs of each protected person and of the admin who protected them.
The latest action on each person (or why the last try changed nothing, which can be
Confluence's error text) is kept by account ID, to mark their row. The scan state and the
list's warnings can hold Confluence's error text from a scan. The account IDs are reported
to Atlassian once a week, and those of closed accounts are erased (see "Personal data
reporting" below).

History keeps every entry, except an entry about a person whose Atlassian account was
closed. The newest 500 IDs are in `log:index`; older ones move, 250 at a time, to
`log:index:<n>` pages. `log:index:meta` counts the pages, and keeps each page's size once one
holds fewer than 250. Entries and report rows written by earlier versions are read as they
are.

Three more records hold no account ID:

| Key | What it holds |
| --- | --- |
| `hourly-limit:spent` | Points this site spent on Confluence in the current clock hour, by kind of work, and until when Confluence said its pool is used up. No personal data. Kept two hours. |
| `hourly-limit:admin:<hash>` | A passed administrator check, for two minutes. The key is a hash; the account ID is not stored. |
| `reclaim:groups` | The groups that grant Confluence (IDs, names, admin or not), as a reclaim read them, for five minutes. |

## Personal data reporting

Atlassian asks every app that keeps account IDs to report them, so it can say which
accounts were closed. This app does it with Forge's `privacy.reportPersonalData`, which
needs the scope `report:personal-data` (added 14 November 2026; it makes the next
production deploy a major version).

**When.** An hourly scheduled trigger (`personal-data-report`) runs one slice of the
report, at most 40 seconds, or nothing when this week's report is done. A new report
starts 7 days after the last report call of the one before, so no account is reported
more often than once in 7 days. It runs whatever the licence says. On most sites a
report is done in one run.

**What is reported.** Every account ID the app keeps, 90 per call:

| Stored value | Account IDs in it |
| --- | --- |
| `report:ids:{s}` and `report:dormant:{i}`, the last list | each inactive user |
| `report:meta`, the list's totals | any account ID quoted in a Confluence error text kept in a warning |
| `scan:state`, the scan in progress or the last one | any account ID quoted in a Confluence error text it kept (the error, the pause reason, the warnings); it names nobody itself |
| `scan:{run}:users:{s}`, `:active:{s}`, `:dormant:{s}`, working data of a scan | every licensed user, those seen contributing, the inactive rows so far |
| `protected`, the protected list | each protected person, and the admin who protected them |
| `log:entry:{id}`, a History entry | the person reclaimed, the admin who approved it and the admin who undid it; any account ID in Confluence's error texts |
| `log:latest:{s}`, the latest action on each person | each person reclaimed or tried; any account ID in Confluence's error text |

History's index (`log:index`, `log:index:{n}`, `log:index:meta`: entry IDs and counts only),
`action:started` (when a reclaim, an undo, History's re-check or a protect last started, a
time only), `settings` (the seat price, the day the review request was closed), the queue
events (a run ID and a number), `hourly-limit:spent`, `hourly-limit:admin:<hash>` and
`reclaim:groups` hold no account ID, and the report does not walk them. A scan that stops
part way through a person keeps that person's place under a hash of the account ID
(`verifyPartial` in `scan:state`), not the ID. `test/personal-data.test.js` checks this list
against every key `src/lib/store.js` defines.

**What is erased for a closed account.**

- Its row on the list and its place in `report:ids` are taken out, so it can no longer be
  reclaimed. Nothing is put in its place: the list is not signed evidence, and every scan
  builds it again.
- Every History entry about the person is deleted, after its ID is taken out of History's
  index and archive pages. Undo could only give a closed account its groups back. History
  still pages through every other entry, 25 at a time.
- Their protected-list entry and the latest-action note on their row are taken out.
- Where the closed account is the admin who approved or undid a reclaim, `by` or
  `restoredBy` in the entry becomes empty (null), and History and the Rovo agent show
  "Closed account". Where it protected someone, that protected entry's `by` becomes empty.
- In a Confluence error text (in History, on a row, in the scan state or in a warning of the
  list) the account ID becomes "(closed account)".
- It is taken out of the working data of a scan.
- The totals already shown (licensed, active and inactive users, the yearly cost) stay as
  the scan counted them. **The next scan counts again.** Until then the page, the download
  and the Rovo agent say how many users on the list are no longer listed because their
  accounts were closed.

The per-person admin check before a reclaim (`administersConfluence`) is not affected: it
asks Confluence live each time, and a row it marked "Can't reclaim" keeps its note unless
that person's own account was closed.

**While the app is writing.** A scan writes the list and its working data; a reclaim, an
undo, History's re-check of recent entries and a change to the protected list each write
from what they read a moment before. So erasing waits while a scan is running and has
moved in the last 20 minutes, and for a minute after a reclaim, an undo, a re-check or a
protect starts (each is one resolver call, which Forge stops after 25 seconds; each notes
when it started in `action:started`). The report asks before each value it changes (`busy`
in `src/lib/personal-data.js`), and the value is read again just before it is written. A
scan that has not moved for 20 minutes (stopped, or paused with nobody on the page) does not
hold erasing back; if it goes on later it finds fewer users to count.

The report's own working values (`pdr:state`, `pdr:lock`, and the gathered, closed and
changed IDs under `pdr:ids:`, `pdr:closed:` and `pdr:updated:`) are deleted when a report
ends, except the state with the totals of the last report. The log line of each run names
the step and, at the end, the totals; never an account ID.

`test/privacy.test.js` is the shared report engine's own test, copied with it.
`test/personal-data.test.js` lists every key the app writes and fails if one holds an
account ID no source reads; it runs scans, reclaims, undos, refusals, the admin check and
weekly reports on the fake site: every account ID written is found, closed accounts are
erased and nobody else is touched, History still pages after an entry in the middle goes,
erasing waits for a scan, a reclaim, an undo, a protect or a re-check, and the page, the
download, History and the agent still work afterwards.

## Large sites

Listing the users runs from the page, as the admin. After that the scan runs in slices on
the Forge queue. Each slice works for up to 220 seconds (the function is allowed 300) and
then queues the next. Forge stops a chain after 1,000 queued events. If a push is refused,
for that or any other reason, the scan is marked paused with its cursor saved, and the
page's status poll queues the next slice. A paused scan continues while the page is open.

A large site also needs more than one hour of Confluence's allowance; see below. The user
listing then waits with the page open, and the rest of the scan waits on its own.

## Confluence's hourly limit

Atlassian gives the app 65,000 points an hour for all customer sites together. A request
costs 1 point, plus 1 for each page or other item it returns, plus 2 for each user or group;
a group change costs 1. When the pool is used up, Confluence refuses every request (429) until
the next full hour (UTC). The app tells that refusal apart from a short "slow down" 429
(`src/lib/hourly-limit.js`, copied from the shared kit, and `src/lib/limit.js`).

**This site's share.** Per clock hour, at most 20,000 points for scans and reclaim runs and
24,000 for everything together, so three sites can scan in the same hour. The page's own reads
(names, History, the permission check) are counted but never refused for the share. Undo is
never held back by the share.

**What a scan reads** (sums from the code, not measurements; 90-day period, 30% of users
inactive, each user in 3 groups):

| | 100 users, 1,000 pages | 1,000 users, 20,000 pages | 10,000 users, 200,000 pages |
| --- | --- | --- | --- |
| Listing the users (4 points a person: the search, then the profiles) | 400 | 4,000 | 40,300 |
| Activity sweep (51 points a page of 50 items) | about 200 | about 1,500 | up to 20,400 |
| Per-user check and groups of the people left | about 450 | about 3,300 | about 13,000 |
| One scan | about 1,100 | about 9,000 | about 74,000 |

The sweep stops once its last 3 pages proved fewer than 10 new licensed people a page, or
once everyone listed has been seen: past that, checking the rest one by one costs less. The
list is the same either way, because everyone the sweep did not prove active is checked one by
one. A site where new people keep turning up reads the sweep up to its 400-page ceiling, as
before. A page or blog post's version list is read once per slice, for every window and every
person who worked on it.

**What a reclaim run reads** (10% of users): about 16 points a person (the activity check,
their groups, the admin look-up, the leave, the check that the seat is free), 15 for the
administrator check of each batch of three, the groups that grant Confluence once every five
minutes, and Confluence's user count once, before the run: about 430 points for 10 people on a
100-user site, 4,100 for 100 people on a 1,000-user site, and 21,000 for 1,000 people on a
10,000-user site. On a site with more than 3,000 accounts the count is not read (it would only
be partial). The count after the run is the count before less the seats Confluence confirmed
free.

**How long a large site takes.** A 10,000-user scan needs about four clock hours of this
site's share; listing its users alone needs about two, with the page open. A reclaim run does
about 900 people an hour.

**What the admin sees while it waits.** The scan's status says "Confluence's hourly limit for
this app is used up. The scan carries on by itself in about N minutes; nothing is lost and you
can leave this page." (or that the site has read as much as it may in one hour). The listing
says the same but carries on only while the page is open. A waiting scan is never shown as
stuck, Restart is not offered for it, and it never starts again from zero: it saves its
place, and a queue event every 15 minutes at most looks again, without reading anything, until
the time has passed. A screen that cannot read just now says "Confluence's hourly limit for
this app is used up. Try again in about N minutes." A 429 on the administrator check is never
"Access denied". The status poll runs every 15 seconds and reads storage only; a passed
administrator check is remembered for two minutes for reads, and asked again for anything
that changes something.

**A reclaim run at the limit.** Before each person the run needs room in the share for the
whole person, and before their first leave room for every leave and the checks after it. When
the limit or the share is reached, the run stops: everyone not done gets "Not processed for
<name>: Confluence's hourly limit for this app is used up, so nothing was changed for this
person. Try again in about N minutes." A 429 on the groups that grant Confluence stops the
batch with nobody changed. When Confluence has said its pool is nearly used up, a person with
two or more groups to leave is not started. Only a refusal between two leaves of one person can
leave them half done, and History records that as partly reclaimed, with Undo. A seat the limit
kept the app from confirming is asked again the next time History opens, however much later.
A failed read never causes a removal.

## Commands

```bash
npm test                 # unit tests
npm run deploy           # build the CSV frame and deploy to development
forge install --site one-atlas-afgn.atlassian.net --product confluence --environment development
```

App id `58d99f0c-7d3d-4b5e-be99-4c3cd5e15e0e` (Developer Space TELCOMA Global). Development
page on the demo site:
`/wiki/admin/forge/apps/58d99f0c-7d3d-4b5e-be99-4c3cd5e15e0e/8cf918d8-a5fa-43d6-961a-f9d0458a2798/seat-reclaim-confluence-page`.
