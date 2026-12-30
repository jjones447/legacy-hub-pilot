# Private Journal offline portal candidate

The portal now connects the [private-only journal](journal-community-wall-design.md)
to confirmed caregiver sign-in, session replacement and sign-out. In the offline
fixture, open Private Journal, choose New entry, and save, reopen, edit or
delete an entry. A failed or interrupted write requires checking the entries
before trying again. The editor uses no browser storage and hides on blur. Navigating away clears
the draft. When the browser restores a cached page, the editor waits for
pending saves, checks the current owner again and loads only the entry list.

The dispatcher requires the exact Customer-Test preview origin, preview mail
opt-in, PORTAL_PRIVATE_JOURNAL_ENABLED=1, an active synthetic fixture and an
adapter explicitly installed on the same database object by trusted test code.
No production adapter, real keys, migrations, staff access, sharing or AI are
enabled. A flag alone cannot enable the feature. Use fictional inputs only.

## Integration contract

1. Keep the existing portal environment, QA and authentication guards in
   the shared dispatcher. Pass the configured HTTPS origin, the request's
   verified owner-session callback, the same D1 binding and an approved
   local sealing adapter to `privateJournal(request, options)`. No principal
   comes from a request parameter. Staff authentication cannot substitute
   for caregiver login.
2. Call `journalSessionTransition(db, decodedCookie, verifiedSession, action)`
   with `issue` only at a fresh trusted portal sign-in. Call `revoke` at
   logout or rotation before acknowledging completion. Never enroll from
   journal requests. Failure to revoke must block rollout and be reconciled.
   Use the decoded value returned by `portalSessionValue`. Do not log it.
3. After verification, issue the page a separate
   `supportSessionProof(request, 'owner', caregiverId, journalScope)`.
   Require `X-Journal-Session` on every request and same-origin writes.
   Neither the witness nor the proof alone authenticates a request.
4. Use GET /api/portal/journal for up to 20 metadata items with an optional
   `before` cursor from the preceding page. If that entry is deleted, the
   same owner can still page from its retained position. Only live entries
   appear in results. Unknown and foreign cursors return an empty page.
   POST a JSON string for free
   writing or a response to a prompt. Limit decoded UTF-8 to 8 KiB and the
   JSON wire representation to 16 KiB. GET /api/portal/journal/{id} returns
   the owner's text. Render as plain text only. PUT replaces that text.
   PUT and DELETE require the quoted current revision in If-Match. Refresh
   on a missing or stale entry. Never retry an uncertain create blindly.
5. Bind seal and open to the identical owner, entry ID and revision tuple.
   The proposed interface handles plaintext inside the Worker and therefore
   cannot promise operator-blind storage. If caregiver-held keys are required,
   change the interface before deployment. Only tests supply an ephemeral key.
   Deletion clears active payload bytes and keeps a revision tombstone.
   This does not erase or reconcile historical backups.

## Before a test site

Run `node --test --test-concurrency=1 tests/private-journal*.test.mjs tests/wall-rehearsal.test.mjs` on
Node 24 with node:sqlite and the pinned jsdom. It uses an in-memory database and synthetic owners.
Review the candidate SQL separately against the actual staging schema, portal
session issuance and revocation, installed access controls, and D1 behavior.
Require a privacy decision, key recovery and rotation tests, deletion and
restore reconciliation, log and export exclusions, rollback plan, independent
Security review, authorized staging window and signed-in mobile and desktop
checks before any real use. Keep the Journal disabled until this is resolved.

## Recovery decision before hosted use

The privacy owner must decide whether operators may recover entries. If yes, use separately held service
keys with restricted, audited recovery and rotation. This Worker sees
plaintext. If operators must never decrypt stored text, move sealing to
the device and use caregiver-held keys with a caregiver-controlled recovery
code. Loss of both means losing access, and operator escrow changes that
promise. If neither is approved, keep storage disabled and offer a
session-only demonstration only with explicit acceptance. The revised shared exporter excludes journal tables. Older dumps may
still contain ciphertext, owner and session metadata. Require approved exclusions or isolated encrypted
backups, key-loss and rotation drills, and a quarantined restore that
reapplies deletions and revocations before any durable pilot.
