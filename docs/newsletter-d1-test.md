# Newsletter double opt-in and staff test send

Cloudflare D1 holds pending sign-ups, confirmed subscriptions, consent, and unsubscribes. The existing verification links and local unsubscribe flow are reused. Setting `NEWSLETTER_D1_ONLY=1` disables Resend contact and segment synchronization and the contact webhook. Mail uses the existing sending-only `EMAIL_API_KEY` and the Resend [Send Email endpoint](https://resend.com/docs/api-reference/emails/send-email). No new key, segment, or webhook is required.

This change provides a plain-text composer that generates escaped HTML and a plain-text alternative. It sends one preview message to a configured, confirmed test inbox. The existing Subscribers list and CSV remain available. Live campaigns, bulk sending, imports, and a rich editor require separate review.

## Preview setup

Use a dedicated, Access-protected preview origin and D1 binding. Verify the existing subscriber schema `0020` and pending sign-up schema `0023`, staff records, audit log, and the scheduled pending-row purge already documented for preview. The code adds no database migration.

| Setting | Value |
| --- | --- |
| `ENVIRONMENT` | `preview` |
| `NEWSLETTER_DOUBLE_OPTIN`, `NEWSLETTER_D1_ONLY` | `1` |
| `NEWSLETTER_TEST_ORIGIN` | Exact HTTPS Pages origin of the dedicated preview |
| `NEWSLETTER_PREVIEW_ALLOWLIST` | Explicit approved inbox addresses |
| `NEWSLETTER_TEST_RECIPIENT` | One exact address from that allowlist |
| `NEWSLETTER_TEST_SEND_ENABLED` | `1` for an approved test window |
| Preview email opt-in and `EMAIL_API_KEY` | Existing mail guard and privately installed sending-only key |

Keep the secret value out of source, receipts, and logs. Check the exact recipient custody, host, and D1 binding before enabling preview mail. Run this only in the approved test window.

## Verify and disable

1. Submit the allowlisted inbox through the site form and confirm from its email. The initial browser GET is read-only. Verify the D1 status changes to subscribed after pressing **Confirm**. An existing single-opt-in row does not count as proof of double opt-in.
2. Sign in as an active Staff admin. In **Subscribers**, open **Send a newsletter test**. Send one test to the configured inbox. Check the provider acceptance status, the subject and message, and the working unsubscribe link. A Staff sign-in without admin status, the wrong preview host, or production cannot send a test.
3. Check the unsubscribe link and verify a later test to that inbox is refused. Verify receipts using counts and status only. A minute-wide D1 rate limit and an at-most-once attempt record prevent retries from generating duplicates. If delivery is uncertain, check the designated inbox before starting a new submission.
4. Unset `NEWSLETTER_TEST_SEND_ENABLED` to hide and refuse the test send. Double opt-in can remain enabled independently. Changing that flag separately affects public intake and requires its own release decision.

## Synthetic Customer-Test verification

When the dedicated QA inbox is unavailable, this path exercises the D1 flow with in-memory mail capture. It verifies the confirmation link and consent transition, the rendered test message and unsubscribe link, and refusal after unsubscribe. It leaves the run's audit records and removes its exact pending/subscriber fixture. It does not establish live inbox delivery.

- Use the exact Customer-Test alias and verify the sole isolated `89aeb50d` D1 binding before activation. Keep the ordinary double opt-in and test-send flags off.
- Use a dedicated, short-lived Access service identity on this app. Configure its verified `common_name` and optional `sub` as `NEWSLETTER_CUSTOMER_TEST_QA_SERVICE_TOKEN_COMMON_NAME` and `NEWSLETTER_CUSTOMER_TEST_QA_SERVICE_TOKEN_SUB`. Use a pre-approved active `@customer-test.test` Admin fixture pinned as `NEWSLETTER_CUSTOMER_TEST_QA_STAFF_EMAIL`. The synthetic service identity has no general Staff access.
- Set `NEWSLETTER_CUSTOMER_TEST_QA_RUN_ID` to a fresh UUIDv4, `NEWSLETTER_CUSTOMER_TEST_QA_EXPIRES_AT` to the approved UTC expiry at most two hours away, and `NEWSLETTER_CUSTOMER_TEST_QA_ENABLED=1` in the approved snapshot. Governed production deploys refuse these settings even if the flag is off.
- In an isolated browser context using the approved exact-origin credential route, make one same-origin POST with no body to `/api/newsletter/customer-test-qa`. Record only the returned statuses. Another attempt with the same run ID is refused. The route uses an inert mail transport and never reads the deployed sending key.
- Disable QA, detach and revoke the temporary service identity and restore Admin fixture custody. If the response is interrupted, check both newsletter tables for the exact run's source, UUID and derived synthetic address before closing. Preserve audit rows and obtain the independent Access readback.
