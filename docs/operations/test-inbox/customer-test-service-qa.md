# Customer-Test service-authenticated caregiver smoke

This route is disabled by default. Use it only after the exact source, the synthetic D1 binding, the dedicated Customer-Test Access application and the short-lived service credential have passed Security review. The deployment must use the existing Customer-Test alias and its isolated fictional fixture database. The release guard rejects these settings in production.

On the named Customer-Test Preview, set:

- `PORTAL_CUSTOMER_TEST_QA_ENABLED=1` for the test window.
- `PORTAL_CUSTOMER_TEST_QA_CAREGIVER_ID` to the exact approved fictional caregiver ID, also pinned for owner Respite. The row must be active, marked as a caregiver, sourced from the Customer-Test synthetic fixture, tagged both `qa_test` and `exclude_reporting`, and have a reserved `.test` email.
- `PORTAL_CUSTOMER_TEST_QA_SERVICE_TOKEN_COMMON_NAME` to the one approved dedicated Access service identity. Set `PORTAL_CUSTOMER_TEST_QA_SERVICE_TOKEN_SUB` if the assertion has a nonempty subject. Do not use the publisher identity.
- Keep the existing Customer-Test team domain, dedicated Access audience, portal secret and preview opt-in. The QA flow does not use the mail key or send email.

Use a fresh browser context with the approved Access service credential from private custody. Attach it only to requests for the exact Customer-Test origin and keep credentials, cookies and response headers out of evidence. From that origin, use a same-origin POST to `/api/portal/customer-test-qa/session`. No caregiver identity is supplied by the browser. The application verifies the signed Access assertion, writes a synthetic `portal.qa_login` audit event, and uses its portal cookie issuer to open the caregiver portal. The session lasts at most 15 minutes and never outlasts the Access assertion. Each protected QA session request requires the same pinned service identity and a still-eligible fixture. Rotating the service pin invalidates cookies issued for the old pin.

The session can exercise caregiver Profile, caregiver Respite and Journey feedback. Existing app session proofs, write validation and auditing still apply. The service identity has no Staff or Admin role. A Staff browser acceptance check needs its own authorized Staff identity.

At teardown, sign out and discard browser state. Remove the temporary Access policy and credential, disable the QA flag, remove the temporary pins, and recheck refusal and anonymous challenges at every protected host. Reconcile temporary fixture changes against the before-image and record the aggregate counts. Keep the append-only audit evidence. This route produces no magic-link or `portal_token` rows.
