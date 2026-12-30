# Operate governed Legacy releases

## Enable after approval

Keep `LEGACY_DEPLOY_ENABLED` and `LEGACY_PRODUCTION_PROMOTION` unset during source review and launch preparation. The workflows create no Cloudflare resources. Confirm the initial rollback deployment in each environment and enable staging only after the `/profile` route is on main. This workflow expects the existing Pages Direct Upload project and the named staging and customer TEST aliases. Verify the four signed-out smoke routes from a GitHub runner before authorizing the first automated upload.

Protect `main` with required review, all four existing checks, and no bypass. Require the PR merge to produce a merge or squash commit. Before merging, record a GitHub approval on the exact PR head from someone other than the author. The workflow accepts a human with repository write access or a GitHub App account on the operator-maintained allowlist. To authorize the current independent cross-vendor reviewer, set repository variable `LEGACY_SOURCE_REVIEW_BOTS` to `[[360093038,"pc2-gemini-gui-5[bot]"]]` after verifying the review account in GitHub. Leave the variable unset for human-only source review. This setting does not confer merge or customer approval authority. Protect all three GitHub environments so that only `main` can deploy. Set required reviewers for the `production` environment and enable prevention of self-review. Keep these protections in place before adding credentials. [GitHub deployment protection rules](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)

| Location | Variables | Secrets |
| --- | --- | --- |
| Repository | `LEGACY_DEPLOY_ENABLED`, `LEGACY_PRODUCTION_PROMOTION`, optional `LEGACY_SOURCE_REVIEW_BOTS` | None |
| All three GitHub environments | `LEGACY_CF_ACCOUNT_ID`, `LEGACY_CF_PAGES_PROJECT`, `LEGACY_DEPLOY_ORIGIN`, `LEGACY_D1_ID` | `LEGACY_CF_PAGES_TOKEN` |
| Staging environment only | `LEGACY_CF_DNS_ZONE_ID`, `LEGACY_CF_DNS_RECORD_ID` | `LEGACY_CF_DNS_READ_TOKEN` |
| Production environment only | `LEGACY_D1_NAME`, `LEGACY_BACKUP_BUCKET`, `LEGACY_PROD_APPROVER` | `LEGACY_CF_D1_TOKEN`, `LEGACY_CF_R2_READ_TOKEN` |

Use environment-scoped variables and credentials. Pin each HTTPS origin without a trailing slash. Use `https://staging.caregiversanctuary.org` for staging, the named provider alias for customer TEST, and `https://caregiversanctuary.org` for production. Pin the staging DNS zone and record IDs and grant the staging DNS credential read access only to that zone. The record must be a proxied CNAME to `staging.legacy-hub-5qo.pages.dev`. A Pages project domain listing alone cannot prove that a custom host serves the preview branch. Match the existing preview and production D1 UUIDs. Leave existing Pages project settings, database bindings and qualification projects under their current custody. [Cloudflare Pages custom branch aliases](https://developers.cloudflare.com/pages/how-to/custom-branch-aliases/)

Scope Pages authorization to the Legacy Cloudflare account. Cloudflare documents account-level Pages Write. Treat a staging or TEST Pages credential with that grant as capable of writing the shared project's production branch unless narrower provider enforcement is verified. The workflow branch checks and separate GitHub environments do not constrain the provider token itself. Record the observed token grants and Security's disposition before enabling any lane. Give the two production data tokens only their required D1 migration and R2 read permissions, and verify that the runner is authorized to read backup rows. Run staging and TEST end to end first. Enable production separately after Security reviews the GitHub protections, token scopes and release receipts. [Cloudflare API token permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)

## Stage and promote

1. On a reviewed green merge, confirm the **Legacy staging** run used the full merged SHA. Download `legacy-staging-receipt` and check its immutable deployment UUID, artifact manifest hash and `verified_at`. A skipped, failed or superseded run is ineligible. GitHub retains artifacts for 30 days.
2. Dispatch **Legacy promote** from `main` with `target=test`, the same full `release_sha` and the successful `staging_run` ID. Verify `legacy-test-receipt` and the named customer TEST alias. Keep that alias on the verified release through customer review and the production decision.
3. The authorized customer records approval in a same-repository issue or PR comment after testing the deployment. Copy `sha`, `deployment` and `artifact` from the TEST receipt. The migration digest is SHA-256 of the plan encoded as UTF-8 JSON with sorted keys, compact separators and one final newline. Use `[]` for a release without migrations. Files must be in ascending filename order under `schema/` and each entry has `name` and `sha256`. Review production compatibility of new columns, tables and indexes before requesting approval.

   ```text
   Legacy production approval
   release=<full SHA>
   test=<verified TEST deployment UUID>
   artifact=<manifest SHA-256>
   migrations=<canonical plan SHA-256>
   ```

4. Dispatch **Legacy promote** with `target=production`, the same release and staging run, the successful TEST run ID, the approval comment's numeric ID and the exact migration plan. Have the independent environment reviewer confirm the SHA, TEST receipt, customer comment and migration ordering. Run only one promotion at a time and avoid manual uploads while a governed deployment runs.
5. Verify `legacy-production-receipt` includes the exact SHA, installed deployment UUID, prior deployment UUID, verified backup manifest digest, D1 bookmark and `verified_at`. The timestamp means all four origin checks succeeded. A receipt without `verified_at` requires reconciliation. The nightly backup cutoff is 03:00 UTC. After that time, wait for that day's complete v3 manifest. The verifier reads the table objects in runner temporary storage and publishes only the manifest digest.

## Diagnose and roll back

Examine the failed step and the available receipt before retrying. Inspect the Pages target and D1 migration ledger when the result of a write is uncertain. A run can apply a migration or publish Pages before its receipt finishes, especially if the runner is interrupted. If necessary, recover the last good deployment ID from the previous successful receipt and the provider history. Retain relevant evidence without copying backup table data to GitHub.

For an approved production application rollback, select the prior deployment UUID from `rollback` in the production receipt, verify its SHA and binding in the provider, and roll back to it in Pages. Confirm all four routes on the production origin after the change. For preview aliases, use the known-good sealed artifact through the approved branch-specific recovery path. [Cloudflare Pages rollbacks](https://developers.cloudflare.com/pages/configuration/rollbacks/)

The prior Pages version must be compatible with the added schema. If database recovery is required, stop and obtain the separate incident approval, evaluate writes since the pre-apply bookmark and use the D1 recovery runbook. Keep Pages and D1 receipts together. [Cloudflare D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

## In-place Customer-Test

The `standing-test` command targets only the existing Customer-Test link on
the preview branch. This path has no GitHub Actions setup. It cannot promote a
release to production. Keep the production environment, mail and data unchanged.

For offline planning run
`python3 scripts/governed_deploy.py standing-test baseline BUNDLE NEW_RECEIPT --plan SNAPSHOT`.
Use the synthetic examples in `tests/standing-test-contract.py` and
`tests/standing_serving.py`. The locked launcher example lives in
`tests/standing_window.py`. Plans never contact the host or count as verification.
Only the protected launcher calls `main(custodian=...)`. Keep Access inputs in
the operator pipe. Check the original authorization for each operation.

### Deployment and evidence

The Customer-Test alias must point to a deployment with its own sole
`LEGACY_DB`, the qualification database pinned in `scripts/standing_test.py`.
Shared preview defaults point to a different staging database. Never migrate
that database, use its export or inherit its settings for Customer-Test.
Keep sibling previews and production unchanged.

- `authorize()` pins the sealed bundle, export and production evidence. Pin
  `preview_digest` to the hash of the redacted shared preview configuration.
  For each upload, pin `upload_digest` to the hash of the redacted
  `upload_config` specific to that operation. Use the command's stable JSON
  and SHA-256 for both. Baseline has no upload and a null upload digest.
- `inspect()` supplies the complete preview inventory, including inactive
  deployments, current shared defaults and the independent proposed
  `upload_config`. Read the installed configuration from each deployment itself.
  Include only checked nonsecret variables and redacted presence metadata.
  The installed projection must match the proposed fields after upload.
- Authorize either `locked-solo` or `locked-restore` as described below. Supply
  `locked_preview_ready: true` only when the protected launcher can enforce
  the window below for both release and rollback. The command coordinates
  the steps in `scripts/standing_preview.py`. The operator supplies the lock
  and provider adapter. A local mutex alone cannot exclude other uploaders.
- Include stable redacted settings and aliases for every preview in
  `deployments`. Include `d1_databases` and `env_vars` maps even when
  confirmed empty. Exclude volatile timestamps. Check actual `fixture_access`
  separately from alias ownership. Only the former active deployment may
  relinquish the Customer-Test alias and its fixture access. Include
  `other_hosts_denied` for the active installation and retain that evidence
  on the previous one. Sibling pin comparisons include configuration and
  aliases even if the commit is unchanged.
- Verify protected bindings privately, including Staff, Access and the two
  inbox settings. Report only `protected_bindings_verified` and
  `respite_matches_inbox` as booleans. Compare `PORTAL_RESPITE_TEST_CAREGIVER_ID`
  and `PORTAL_TEST_INBOX_CAREGIVER_ID` directly under custody. Resolve each
  independently to `respite_role` and `inbox_role` (`original` or `wall-primary`).
  Reject unknown or unequal owners. Preserve the Respite Staff assignment.
- For the two-phase path require `restore_mail: true` in scope. The launcher checks that the designated
  Vaultwarden recovery item is authorized for this preview and retrievable on
  each inspection. Return only `vaultwarden_item_authorized: true` and
  `mail_restore_ready: true`. Read mail presence independently on Pages.
  A present binding is represented only as `EMAIL_API_KEY: {"type":"secret_text"}`.
  Omit the key only for confirmed absence during rehearsal. Stop on unknown
  status. These observations cannot prove secret byte equality or delivery.

### Single installation for the solo visit

Use [Option 2](https://github.com/jjones447/legacy-caregiver-hub/issues/174#issuecomment-8234869938)
only for the approved fictional Customer-Test visit. The operator must confirm
the original approval, exact review and Area 7 go-ahead. Limit the release
scope to the Dec 31 15:00–17:00 UTC freeze or a newly authorized window.
Before migration or grants, verify that the existing protected launcher can
pass all four smoke routes. Human Access admission alone is insufficient.
A sign-in page, redirect to Access or unavailable service identity stops the run.

A homepage 503 after Access admits the request is a failed check. Verify the
serving database has a published `ps_home.journey` with a nonempty paragraph
and the page renders both approved paragraphs. Never run the bulk page seed
to repair one section. If a separate authorized repair changes the database,
verify the four routes again and start with a fresh export and baseline.
The homepage content and the Staff caregiver record are separate checks.

1. Use `preview_strategy: "locked-solo"` and `restore_mail: false` for
   **baseline**, **solo** and any **rollback**. Mail stays present throughout.
   Never retrieve, remove or replace it. Verify the export and Wall-off
   baseline as in step 1 of the two-phase sequence below. Use a fresh
   version 5 baseline for this strategy. Confirm `walkthrough.approved` and
   `walkthrough.retention_approved` from the authorized test-site grant
   [decision](https://github.com/jjones447/legacy-caregiver-hub/issues/174#issuecomment-8234985283).
2. Under separate authority apply the additive schema and prepare the same
   two approved synthetic members and paired primary Respite eligibility as
   in step 2 below. Verify the original record and all ten trial counts.
   Require independent `walkthrough` flags `access_admitted`, `active_admin`,
   `wall_moderator` and `customer_moderator_preserved` for the operator and
   the separate customer grant. Supply the [sample counts](../community-wall-slice1.md#disposable-walkthrough-posts)
   from `disposable-check` as `practice`. Budget at least an hour between
   batches **before** the upload. Clear Wall sessions. Keep rehearsal off and
   omit all second-login settings. No grant or D1 write runs through this CLI.
3. Invoke the protected launcher with
   `standing-test solo WALL_BUNDLE NEW_RECEIPT --baseline VERIFIED_BASELINE --offline docs/operations/wall-offline-receipt.json`.
   Pin `offline_digest` to the exact SHA-256 of the reviewed LF receipt.
   This binds the 59 offline checks at `2fad8637` to Wall source `25e7d1c2`
   and the operator's sealed manifest `85fc2626…`. Verify that bundle's
   assets separately at each preflight. Never relabel this evidence as a
   hosted rehearsal. The old `restore` still requires a verified hosted
   installation and the corresponding two-person acceptance.
4. Use the same exclusive freeze, readbacks, one upload, mandatory
   `finally` recovery and smoke checks as below. The window adapter instead
   implements `snapshot_preserving_mail(preview_digest=...)`,
   `patch_preserving_mail(deployment_digest=...)` and
   `restore_preserving_mail(preview_digest=...)`. Each returns `True` only
   upon confirmation. Omit the mail key from **both** patches. Never pass
   `mail_source=None` to the old adapter. Verify `mail_untouched` on every
   inspection from binding presence and operator evidence of omission.
5. Compare full `CF_ACCESS_AUD` privately with the authoritative Access
   application for each side. Return `access_aud_verified: true` and
   `access_aud_prefix` as a label on each configuration. Use `4f4e1952`
   on the incumbent, target, temporary settings and installed deployment.
   Restore shared `09f479f2` and the exact saved preview projection in
   `finally`. Represent both the audience and `PORTAL_RESPITE_TEST_STAFF_EMAIL`
   only as redacted presence (`{"type":"secret_text"}`) in `env_vars`.
   The Staff binding belongs only on Customer-Test. Verify the customer
   business admin assignment under custody and return `respite_staff_verified`
   for the proposal, temporary readback and installed deployment. Preserve
   the team domain and all unrelated protected settings.
6. A verified solo receipt still requires the desktop and phone walkthrough.
   Hosted two-member interaction and independent logout remain untested.
   Mail-provider acceptance is unknown and customer Staff Respite is untested.
   Keep handoff stopped on any failure. For approved recovery use
   `standing-test rollback ORIGINAL_BUNDLE NEW_RECEIPT --baseline VERIFIED_BASELINE`
   with the same solo strategy, original pairing, both switches off, mail
   untouched and Wall sessions cleared. Retain all prior data and previews.

### Locked Preview window for the two-phase path

Follow [the in-place decision](https://github.com/jjones447/legacy-caregiver-hub/issues/174#issuecomment-8232695253)
and [mail timing clarification](https://github.com/jjones447/legacy-caregiver-hub/issues/174#issuecomment-8232827648)
for each upload, including recovery. Baseline and offline planning never patch.
Keep snapshots under operator custody. Only redacted projections reach this tool.
All acknowledgements and lock checks below must return the boolean `True`.

1. `custodian.exclusive_preview(account=..., project_id=...)` must exclude
   **every** other preview upload and settings writer for this project. Drain
   in-flight work first. Hold through restoration and verification. The yielded
   window's `held()` checks current ownership. Keep the freeze in effect on
   uncertainty, including process loss, until operator reconciliation.
2. `window.snapshot_preview(preview_digest=..., mail_source=...)` saves
   `deployment_configs.preview` before any patch. Confirm the shared D1
   `42be536c`, all touched settings, and recovery of protected values. The
   mail source denotes the approved Vaultwarden item referenced by `301c500b`.
   Resolve the exact authorized item privately. Never write a masked value
   back. Stop if recovery is uncertain.
3. `window.patch_preview(deployment_digest=..., mail_source=...)` changes
   only the reviewed Preview settings. Use sole D1 `89aeb50d`. For Phase 1,
   `mail_source=None` means explicitly remove the binding. Simply omitting
   it from a patch can leave mail enabled. For Phase 2 and rollback, apply
   the approved mail source. Read back the temporary project preview using
   the same complete redacted projection as `upload_config`. Never echo
   the proposal as observed state. On a match, the launcher runs exactly
   one `custodian.upload(argv, cwd, deployment_digest=...)` under this lock
   and returns its deployment UUID.
4. Immediately after **every attempt**, including partial patch or failed
   upload, `window.restore_preview(preview_digest=..., mail_source=...)`
   restores the saved shared D1 and all touched settings, including mail
   from the approved item. This runs in `finally` before smoke tests or
   rehearsal. Read back the identical shared digest even on response loss.
   Only the installed rehearsal copy stays mail-free. The command checks
   its own deployment, previous deployments, alias and production evidence
   under the lock and again after smoke. Never replay an uncertain upload.
   If execution is killed, use the private snapshot to reconcile and restore
   shared settings before lifting the freeze. A failed readback is an incident,
   never evidence of successful recovery.

### Two-phase sequence

1. **Baseline** — Before changes, export and verify the serving database and
   seal the recovery bundle. Record the one original caregiver's fingerprint.
   Supply aggregate `table_counts` for all ten tables listed in `TRIAL_TABLES`.
   Missing tables or saved answers stop the account switch. Run `baseline`
   against `5488f8fd` at `ffe8c032` with mail present, Wall off and the original
   pairing. It checks four routes without uploading. Start fresh version 5
   receipts on the serving database. Discard any staging evidence for this run.
2. **Wall rehearsal** — Apply the reviewed additive schema separately. Preserve
   the original caregiver unchanged and ineligible. Add exactly two approved
   active fictional Wall members with both test tags. Pair **Open Test Caregiver
   Portal** and Respite to the first new member. Staff enables Respite for
   that member via the existing Staff grant. On each Wall and mail restore
   inspection set `database.wall_primary_staff_respite_enabled` only from
   the enabled Staff eligibility row for the paired primary account.
   No grant is required to roll back to the original account. Confirm the moderator and
   clear prior Wall sessions. Set both Wall switches on and omit the mail
   binding only on this installation. Run `wall` with the sealed `25e7d1c2`
   bundle and `--baseline VERIFIED_RECEIPT`. Perform the
   [two-member checks](../community-wall-slice1.md#two-member-rehearsal-on-customer-test).
3. **Restore mail** — Clear rehearsal sessions, disable rehearsal, leave Wall
   on and restore the approved preview mail binding. Run `restore` with the
   same Wall bundle, `--baseline VERIFIED_RECEIPT` and `--rehearsal WALL_RECEIPT`.
   Pin the verified Wall receipt hash as `rehearsal_digest` and its deployment
   as `previous`. Each inspection must independently attest the two-member
   check for that deployment in `rehearsal_passed_for`. From the Staff button
   verify Profile save and reload, Respite eligibility and dates, Saved
   Resources and Wall on the installed revision. In Staff, open the new test
   caregiver's record and verify **Support needs and next steps** loads without
   errors, including **Next steps** and **Support timeline**.
   Account pairing alone does not grant Respite eligibility.
4. **Rollback from either phase** — Disable both switches, restore the original
   pairing and mail binding, and invalidate Wall sessions. Run `rollback` with
   the original sealed bundle and baseline receipt. Preserve all existing
   records and additive tables. Verify inactive deployments cannot access
   the fixtures. Recheck the earlier features on the same link.

Each inspection compares each trial table with the preceding inspection in
the same operation. Growth sets a new minimum. A decrease stops the operation
and leaves an existing receipt pending or uploaded for reconciliation. Counts
cannot detect edits or replacements that preserve a total. The separate
fingerprint check still applies to the original caregiver.

Use a new receipt path per operation. Reconcile any pending or uploaded
result with the provider before retrying. Keep backups and binding values
private. The source PR grants no deployment or customer communication authority.
