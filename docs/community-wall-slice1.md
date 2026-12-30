# Community wall · offline API candidate

Legacy Lead owns integration for [#174](https://github.com/jjones447/legacy-caregiver-hub/issues/174).
This implements the member and moderator operations in [the agreed design](journal-community-wall-design.md).
It reuses the signed portal session, Staff middleware identity, support session proof,
bounded JSON reader and existing D1 binding. The local portal and Staff pages include the Wall module. No alert sender or live database change.

## Isolation and access

Only the Customer-Test preview origin is eligible. The wall flag
`PORTAL_COMMUNITY_WALL_ENABLED` defaults off. Existing preview portal opt-in is
required. Development console and respite qualification modes are excluded.
No mail is generated. Only the approved fictional members may use the Wall.
For the [in-place Customer-Test rehearsal](operations/governed-deploy.md#in-place-customer-test),
preserve existing trial records and verify they cannot participate in the Wall.
Keep standalone database qualification on isolated synthetic copies.

The candidate DDL in `schema/candidates/community_wall.sql` depends on the
caregiver and Staff tables. It contains no grants or seed identities.
A member needs an ordinary verified portal login and a current active,
Sanctuary-member record from `customer_test_synthetic_fixture`. The restricted
QA service identity cannot use the wall. Staff must have a verified human
Access session, a current active Staff or admin record and explicit enabled
moderator permission. Staff deactivation disables that grant.

## Browser contract

Use same-origin fetch with cookies. GET returns a session-bound `proof`.
POST requires matching Origin, JSON and `X-Wall-Session` with that proof.
Discard data and proof on logout or account changes. Never log the proof.
On an ambiguous write, refresh the list and use the original operation ID
for reconciliation. Always render text with `textContent`, without link previews.

| Path | GET | POST operations |
| --- | --- | --- |
| `/api/portal/community-wall` | `posts` and optional next `before` cursor. Pass only `?before=<uuid>` for the next page. | `post` with `body`, `guidelines_accepted: true` and a fresh `request_id`. Use `hide`, `report` or own `delete` with the post `id`. |
| `/api/staff/community-wall` | Separate views for open reports, hidden posts and wall posts. No reporter identity. | `dismiss` with the report ID as `id`, `hide` or `remove` with the post ID, a bounded reason and displayed revision, or `restore` with the post ID and revision. |

Use `action` for the operation name. Report reasons are `spam`, `harassment`,
`privacy`, `crisis` or `other`. Removal reasons are `spam`, `safety` or `guidelines`.
Reporting hides the post for that reporter. Keep hide and report receipts generic.
Staff removal checks the displayed visibility revision in the same statement
that removes the post. Missing or invalid revisions receive 400. Stale,
missing and already removed targets all receive 409 (review_required) for
an authorized moderator. Reload the list and require a new review, reason
and confirmation. Never replay a removal automatically after a lost receipt. Removal clears body and display name, retaining a tombstone for
deduplication and the removal decision. A crisis report is a queue item only.

Provisional limits are 20 posts per page, 5 posts per rolling hour per member,
2,000 code points, 8,192 bytes per request and one report per member per post.
The display uses the first given-name token and last initial. Require a review
of guidelines, visible identity and the audience before submission.

## Verification and remaining work

Run `node --test --test-concurrency=1 tests/community-wall.test.mjs` with Node 22.
Tests use SQLite in memory and synthetic middleware identities. Verify the
actual D1 bindings, native batch results, concurrent writes, access configuration
and serving revision independently. The signed-in portal registers the digest of the signed session at successful
login only. The wall checks its owner, expiry and revocation in the data
transaction. Logout invalidates the presented login even when the wall flag
is off. Suspension, membership loss and leaving the synthetic cohort revoke
every active wall login for that owner. Reactivation requires a new sign-in.
A client proof cannot enroll an existing cookie. Verify these behaviors on
the exact staged revision, including failed writes and session transitions.
Keep all wall authorization rows out of shared exports and invalidate active
sessions before a restore can serve traffic.

For the [isolated rehearsal](https://github.com/jjones447/legacy-caregiver-hub/issues/174#issuecomment-8182234247),
use only admitted test accounts and fictional records. Route alerts to a test sink.
Rehearse the migration, sign-out, revoked access, malformed replies, reset and
recovery. Keep the feature off if isolation or the checks fail. Check accessibility
and both screen sizes before inviting a user. Before real use, settle moderator
coverage, escalation, recipients, retention, deletion and backup recovery.

## Offline member and moderator views

`community-wall-ui.mjs` provides `mountCommunityWall(root, {staff})`.
The session owner must call `start()` only after account verification, `reset()`
before logout or account changes and `dispose()` on teardown. A page hide
clears all data. A changed proof invalidates the display. The caller must
verify the account and select the role before mounting, then require a fresh
sign-in check before restarting. On Customer-Test the portal supplies a
session proof from the signed-in dashboard. The first Wall response must
match that proof. Staff eligibility is checked on the moderator route.
On return from browser history, the portal checks the signed-in owner again
without requesting a login link. On focus, the Wall stays hidden until the
same session and permissions are verified. Requests
use the same origin and send the session proof only on writes. A login
redirect clears the display without forwarding the post or retrying it.

The optional test replacement for the request function receives an empty object for the first page,
optional `before` and `afterReport` cursors for another page, or just
`{reviewHidden}` to inspect a single hidden post. Send Staff-only parameters
only to the Staff route. Writes use `{command, proof}`. Return the parsed JSON
and HTTP status. Never reuse a Staff response in a member view.
Tests use the actual backend handlers with simulated browser credentials and
in-memory synthetic fixtures. Run `node --test --test-concurrency=1 tests/community-wall-ui.test.mjs`
with the existing project dependencies. Check device layout, keyboard use,
session switching and deployed routing independently before inviting a user.

## Shared backup boundary

Before any migration involving real records, qualify the scheduled worker, the on-demand exporter
and any replacement reader against the same catalog policy. All omit the
private journal namespace (entries, session records and future tables) and
wall session records before any data read. A shared manifest covers only
eligible tables. It cannot recover private journals or active wall logins.
Review existing artifacts and partial backup destinations separately with
the authorized custodian. This source change cannot recall earlier exports.

Keep durable journal use disabled until privacy and Security owners approve
the recovery model. Restore into quarantine, apply the reviewed schema
separately, verify deletion and revocation history, require fresh login and
verify synthetic access before release. Never treat an old backup as current
authorization. The filtered bounded-reader revision and its scope dependency
need fresh review. Previous approval applied to the prior pinned source only.

## Shared restore preflight

Use an isolated, exclusively held test target. The shared restore refuses
a dump declaring or containing private journal or Wall session files. It
also refuses a nonempty application catalog, temporary objects on a direct
connection or an unreadable catalog.
Stop on refusal and keep the original artifacts and target intact for the
authorized recovery owner. Do not remove files or tables to pass the check.

This check covers the catalog at inspection time. It does not make a restore
atomic, authenticate the source, or handle writes racing the inspection.
Keep old exports quarantined pending separate review. Recover private data
only under an approved recovery plan and recheck deletions and sign-ins.

## Offline Staff visibility review

The candidate adds reversible moderation for the [Wave 13 review](https://github.com/jjones447/legacy-caregiver-hub/issues/174#issuecomment-8173151268).
Run `node --test --test-concurrency=1 tests/community-wall-moderation.test.mjs`.
The tests use fictional members and Staff with a fresh in-memory SQLite schema.

On the Staff route, a moderator may submit `hide` with the post ID, current
revision and a removal reason, or `restore` with the ID and current revision.
An unmoderated post starts at revision zero. The Staff response includes
a revision on each report and up to 20 hidden post IDs with revisions.
Read the queue again after a generic receipt. The receipt does not prove
a state change. A stale revision cannot undo another moderator's decision.

Hiding retains the original text for review and suppresses it in member
feeds. Restoring does not undo a personal hide, dismiss a report, reinstate a
deleted post or bypass membership checks. The visibility history records
Staff decisions without copying the message or naming a reporter.
Tests cover handler responses and simulated Staff controls. Retention policy,
existing installations, backup reconciliation and hosted checks remain open.

## Request validation

Use JSON strings for UUIDs and post request IDs, and the boolean `true` for
guideline acceptance. Send an unencoded JSON body of at most 8,192 UTF-8
bytes. A message consisting entirely of Unicode whitespace and default
ignorable characters is rejected. Joiners within visible text are preserved.

Staff hide, restore and permanent removal require a JSON number written as unsigned decimal
digits, without a fraction or exponent. The handler checks the raw token
via the JSON reviver's `context.source` because JavaScript may round a decimal
to an integer. Verify this support in the target Worker before enabling
moderation. Without it, revisioned commands return 400.

Run the synthetic boundary checks with Node 22 using
`node --test --test-concurrency=1 tests/community-wall-validation.test.mjs tests/community-wall-moderation.test.mjs`.

## Staff queue and history candidate

For the [independent moderation review](https://github.com/jjones447/legacy-caregiver-hub/issues/174#issuecomment-8173576148),
the Staff GET returns at most 20 rows per list. Each has an independent
continuation. Use `before` (post ID) for older hidden posts and `afterReport`
(report ID) for more open reports, oldest first. For both, send
`?before=<uuid>&afterReport=<uuid>` in that order. Send only the cursor you
have when the other list is on its first page. The screen retains the other
list's current position. Refresh and moderation actions return to the start.
Report order uses the timestamp and report ID. Dismissing a report or
removing its post leaves the boundary usable while that record is retained.

**Review wall posts** requests `?reviewPosts=1` for a separate list of posts
that Staff have neither hidden nor removed. The view includes unreported
posts and posts with dismissed reports. A personal hide affects only that
member. The response contains post ID, creation time, text and current
revision. **Older wall posts** adds `&before=<uuid>` to the query.
**Back to reports** returns to the queue. To permanently remove a post,
choose **Remove post**, select a reason and choose **Confirm remove post**.
The same option appears after reviewing an individual hidden post.

Hidden lists contain IDs and revisions only. **Review hidden post** makes a
separate Staff GET with `?reviewHidden=<uuid>`. Only an active moderator can
read the text of a still-hidden post. No author, reporter or profile fields
are projected. A changed revision requires a fresh review. **Restore post**
does not undo a member's personal hide. Verify this new review path and the
retention decision independently before any hosted preview.

A fresh candidate schema requires sequential hide and restore decisions per
post, starting with hide. Ordinary SQL cannot rewrite, replace or delete an
existing decision. This protects against accidental history changes. It does
not stop a database administrator changing the schema or fabricating a new
decision. Keep access controls and separate authorization checks.

Before any migration, settle retention and erasure with Security, verify each
existing history for gaps and valid transitions, and rehearse ordered recovery
on an isolated copy. A restore that clears tables must not clear or bypass
this history. No migration or retention period is approved by this candidate.

## Customer-Test practice posts

Only the authorized operator should use this during the agreed installation window.
Verify the Customer-Test Pages revision, preview D1 binding and rollback
plan first. Stop on any mismatch, production binding or non-fictional practice
account. Leave prior trial data outside the rehearsal. Reconcile
the active `staff_member` roster and enabled `community_wall_moderator` rows
separately. These commands cannot grant access or create accounts.

For the [single-install path](operations/governed-deploy.md#single-installation-for-the-solo-visit),
first verify both accounts against the approved proposed pairing under custody.
The incumbent still points to the original account. Perform the browser check
below immediately **after** the installation, before any customer handoff.

For an already installed Wall, before seeding, sign in as an active test admin. Choose **Open Test Caregiver Portal**
and follow the one-use link to the intended fictional reader's **Community wall**.
Stop if any step fails or the identity differs. Use the same configured inbox values
for both statements. Practice addresses must be printable ASCII without spaces,
at most 254 characters. Reader IDs must use 1–128 letters (A–Z, a–z), digits,
underscores or hyphens. The 1/3/3 counts verify data only, not portal access.

From the reviewed Pilot root, generate the two parameterized statements with Node 24.

```sh
node scripts/wall-practice.mjs check
node scripts/wall-practice.mjs seed
```

The commands print SQL only. In the existing approved Customer-Test D1 query
client, execute each statement with the same three privately bound parameters.
Keep all values out of command lines, logs and tickets.

1. `?1` is the caregiver ID configured for **Open Test Caregiver Portal**.
2. `?2` is the corresponding configured test inbox email.
3. `?3` is a separate, preapproved fictional practice member's ID. Use a simple
   alphabetic first name and surname for the fictional author.

Both members must be active Sanctuary members from
`customer_test_synthetic_fixture`, tagged `qa_test` and `exclude_reporting`.
The configured mailbox must match exactly one non-archived record after
normalization. Report only aggregate counts.

1. **Check first.** Expect one eligible pair, zero reserved posts and zero visible
   practice posts. If already at 1/3/3, stop successfully without writing.
   Stop for any other result and reconcile with the Lead.
2. **Seed once.** The statement inserts three fixed fictional posts atomically
   only if the pair still qualifies, no reserved IDs or request keys exist and
   the author has room under the hourly limit. Never retry to bypass a limit.
3. **Check again.** Require 1/3/3. A later hide, report or deletion may reduce
   visibility. Replaying the seed cannot overwrite those decisions. Do not
   delete or replace records to force a pass.
4. Verify the actual button path on desktop and phone. Confirm the posts
   display **Hide for me** and **Report and hide** rather than owner controls.
   Reserve these three for the solo visit. Use separate fixtures for destructive
   rehearsal and follow the existing approved reset and retention procedure.

Post, report and review timestamps use Central Time (America/Chicago), including
daylight saving. No email, Worker or browser session is started by this helper.

## Disposable walkthrough posts

Use the same approved reader, inbox and distinct fictional author as above.
Never use the three reserved posts for moderation. These additional commands
also print only parameterized SQL.

```sh
node scripts/wall-practice.mjs disposable-check
node scripts/wall-practice.mjs disposable-seed
```

1. After the verified baseline and approved migration, prepare the reserved
   three early in the window. Check for 1/3/3, zero disposable posts and
   zero open sample reports. Wait for `wait_seconds` to reach zero, then check
   again. A batch at 15:05 UTC normally allows the next after 16:05 UTC.
   Count every post by that author in the last hour, including removals.
   Stop if the freeze cannot accommodate both batches and verification.
2. Run `disposable-seed` once with the same private bindings. It inserts all
   three only if the author has at least three of five slots left and the
   reserved three are visible. Recheck 1/3/3 plus three disposable posts,
   three visible and zero open sample reports. A partial set or conflicting
   key needs reconciliation. Never backdate, replace or reset posts.
3. After installation use **Open Test Caregiver Portal** and **Continue**.
   Check desktop and phone, Profile save and reload, future Respite date,
   Saved Resources, owner controls, Central Time, logout and absence of a
   second sign-in. Clear the optional Profile answer and save again. Do not
   submit a Respite request. In **Staff**, open the new test caregiver's record.
   Verify **Support needs and next steps** loads without an error and shows
   **Next steps** and **Support timeline**. The heading alone can appear on
   an error. A new caregiver without a recorded service has no **How did it go?**
   card to check. Use the labeled samples once across the two layouts.
   **Hide for me** creates no report. Use **Report and hide** on separate
   samples for **Other** and **Crisis concern**. Confirm two distinct items
   with correct reasons and no reporter details in **Community wall reports**.
   Use **Hide post**, **Review hidden post** and **Restore post** on the
   Other sample. Choose **Dismiss report** and confirm. Verify Crisis concern
   remains. Crisis proves queueing only.
4. **Dismiss the Crisis concern report before removing its post.** Confirm
   zero open sample reports. Removing first hides the report from Staff but
   leaves it undismissed in the count. Under **Review wall posts**, find
   each of the three **Walkthrough only** samples, including the unreported
   **Hide for me** sample. Select **Remove post**, choose a reason, then
   **Confirm remove post**. Reopen **Review wall posts** as needed.
   Never remove a **Practice post**. Require 1/3/3 again, both non-owner
   controls on each reserved post, three removed disposable posts, zero visible disposable posts and
   zero open sample reports. Verify prior records and approved access remain.
   Report only counts. Repeating a destructive action needs fresh approved
   samples. Re-running the seed cannot undo a hide, report or removal.

## Two-member rehearsal on Customer-Test

Use this only in an approved synthetic rehearsal. The operator must first verify
the serving revision, preview binding, rollback point and authorized
test roster. Stop if another deployment can access the fixtures, if that
check is inconclusive, or if an existing record becomes Wall-eligible. Keep outbound mail unavailable. The existing
preview portal opt-in is required, but the second sign-in refuses a configured
mail provider key.

The second entry is off by default. Enable it only for a designated human
test admin who also has an active Wall moderator grant. Configure one fixed
second fictional member through the approved private configuration process.
Both configured members must be distinct active synthetic Sanctuary members,
have both test tags and have separate, unique email addresses. The second
member may be the approved practice author. Seeding posts does not grant a
login. Never place binding values, sign-in links or browser sessions in a
ticket, screenshot or chat.

1. In browser profile A, sign in to **Staff** and choose **Open Test Caregiver
   Portal**. Choose **Continue** and check the first fictional member.
2. In a separate browser profile B with no caregiver signed in, the designated
   human signs in to **Staff** and chooses **Open second test caregiver**, then
   **Continue**. Confirm a different fictional member. Two tabs in one profile
   share cookies. Stop if the button is missing or either identity differs.
   Do not request an emailed link. Each button uses the controlled inbox.
3. In **Community wall**, create a separate fictional rehearsal post. Confirm
   only its author has owner controls. Use the other account to report it,
   verify the Staff queue, and verify that signing out of one member leaves
   the other signed in. Leave the three practice posts for the visit alone.
   Repeat on phone and desktop, recording only aggregate results.
4. Sign out of both caregiver sessions and the Staff sessions. Disable the
   second entry and remove the temporary configuration through the approved
   rollback procedure. Confirm the second entry is unavailable and the original
   test entry still works. Disabling entry prevents new second logins. Existing
   sessions still require sign-out. Reconcile any outstanding links before
   re-enabling entry.
