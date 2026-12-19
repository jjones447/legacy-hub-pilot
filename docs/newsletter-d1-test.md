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
