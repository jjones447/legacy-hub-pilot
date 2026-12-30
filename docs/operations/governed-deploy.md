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
Use the fictional scope and inventory shapes in
`tests/standing-test-contract.py`. Plans never contact the host or count as
verification. The protected operator launcher calls `main(custodian=...)`.
Its `authorize()` checks the original approval and sealed release, `inspect()`
returns current redacted evidence, and `upload(argv, cwd)` runs the scoped
Pages operation. Keep Access inputs in the operator pipe. Require complete
inventory, including inactive URLs. Stop on missing evidence or a mismatch.

For an existing mail-enabled preview, require a separate approval for each
operation with `restore_mail: true` throughout. The launcher must first verify
that the original preview binding can be restored from authorized custody.
Report only `mail_restore_ready: true` on each inspection. For each mail-enabled
configuration, including the retained recovery deployment, supply only
`EMAIL_API_KEY: {"type":"secret_text"}` in its redacted inventory and
`mail_matches_vault: true` on that configuration after independent verification.
Never provide a secret value to the release command. Stop on unknown evidence.
A mail-free baseline remains mail-free and cannot authorize restoration.

1. **Baseline** — Before changing preview settings, verify the D1 export, sealed
   recovery copy and original row fingerprints. Confirm the actual serving
   deployment and preview defaults independently. Run `baseline` with the approved
   Wall-off bundle while sign-in still works. It verifies the existing deployment
   `5488f8fd` at `ffe8c032` and four routes without uploading. Use only the new
   version 4 receipts for the entire sequence.
2. **Wall rehearsal** — After the baseline receipt, the custodian separately
   applies the additive schema and creates exactly two approved fictional members.
   Keep previous records unchanged and ineligible. Resolve access to earlier
   entries before changing the account behind **Open Test Caregiver Portal**.
   Confirm the moderator and clear prior Wall sessions. Limit the preview mail
   interruption to the approved rehearsal window. Both Wall and rehearsal must
   be on and the preview mail binding absent for this installation. Run `wall`
   with the sealed `25e7d1c2` bundle and `--baseline VERIFIED_RECEIPT`. Perform the
   [two-member checks](../community-wall-slice1.md#two-member-rehearsal-on-customer-test).
3. **Restore sign-in** — After the checks pass, clear rehearsal sessions, disable
   rehearsal, leave Wall on and restore the original preview mail binding.
   Run `restore` with the identical Wall bundle, `--baseline VERIFIED_RECEIPT`
   and `--rehearsal WALL_RECEIPT`. The approval pins the Wall receipt hash as
   `rehearsal_digest` and the installed deployment as `previous`. Each inspection
   must independently attest the passed two-member check for that deployment
   in `rehearsal_passed_for`. After upload, verify the Staff button, Wall and
   personal sign-in with the authorized tester. A release receipt alone does
   not prove mail delivery or authorize an invitation.
4. **Rollback from either Wall phase** — Disable both switches, return preview
   mail to the baseline configuration and invalidate Wall sessions. Run
   `rollback` with the original sealed baseline bundle and its verified baseline
   receipt. A failed rehearsal does not require a passing rehearsal receipt for
   rollback. Keep the additive tables, moderation history and all earlier
   deployments. Verify inactive deployments cannot use the fixtures. Recheck
   sign-in, Profile, Respite, Journey and Staff on the familiar link.

Use a new receipt path per operation. Reconcile any pending or uploaded
result with the provider before retrying. Keep backups and binding values
private. The source PR grants no deployment or customer communication authority.
