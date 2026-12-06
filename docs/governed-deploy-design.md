# Governed Legacy releases

| Environment | Pages branch | Source of deployment | Data boundary |
| --- | --- | --- | --- |
| Staging | `staging` | Automatically from the latest reviewed, green merge on `main` | Existing named preview `LEGACY_DB` |
| Customer TEST | `customer-test` | An operator promotes a verified staging artifact | Existing named preview `LEGACY_DB` |
| Production | `main` | An approved manual promotion of the artifact verified in TEST | Separate production `LEGACY_DB` |

Cloudflare Pages remains a Direct Upload project. Each release checks that the exact SHA resulted from a pull request merged to `main` and that all four required checks passed on that SHA. It also verifies an effective pre-merge approval on the merged PR's exact head by an independent reviewer. A human needs repository write access. An operator-approved GitHub App needs an exact account ID and login in the repository allowlist. Dismissed approvals and outstanding requests for changes affect this decision. A superseded staging run refuses to upload. The build runs without provider credentials and seals the generated assets, compiled Worker and routes. Subsequent environments download the same artifact from that successful staging run and verify every asset hash. GitHub's repository context supplies the repository identity.

The TEST alias moves only on an explicit promotion. Staging can advance while a customer evaluates a previously staged release. Production requires the successful TEST run and the corresponding currently installed TEST deployment, a human customer approval comment tied to the SHA, deployment and artifact, and approval from a separate GitHub production environment reviewer. Repository switches default to disabled. All three deployment jobs share a concurrency group. Jobs refuse to run from other branches or release source outside `main`.

Each job checks its configured Cloudflare account, Pages project, branch and expected binding. Production requires the exact `https://caregiversanctuary.org` origin before any provider mutation. Staging and customer TEST share the existing preview binding. The provider check requires that binding to differ from production. The isolated Support QA project and database sit outside these workflows. Production receives separate Pages, D1 and read-only R2 credentials from its protected GitHub environment. Neither the automatic stage nor the TEST promotion receives the D1 or R2 credential.

Production verifies the most recent scheduled backup's manifest and each table object's digest and row count. It then captures a Time Travel bookmark for the identified production database. An approval binds the ordered migration filenames and hashes. The runner reads those files from the exact release commit and permits only additive table and index creation or added columns. It rechecks the Pages project, origin, database binding and rollback deployment immediately before applying the plan with Wrangler's D1 migration ledger, then again before uploading Pages. Migrations must retain compatibility with the previous app release. An empty plan is supported and approved explicitly.

After each upload, the job reads back the provider deployment ID, source SHA and D1 binding, then checks `/`, `/portal`, `/profile` and `/api/events` on the expected origin. Staging verifies the active custom domain and exact proxied CNAME to the provider's staging branch alias. It checks that normal HTML requests redirect from that alias to the pinned canonical origin. It rechecks the branch deployment and DNS binding after the smoke tests before issuing a verified receipt. Receipts include the prior Pages deployment ID for rollback. Production also records the backup manifest hash, migration plan hash and pre-apply D1 bookmark. A Pages rollback and a D1 restore have separate effects and approvals. [Cloudflare Pages custom branch aliases](https://developers.cloudflare.com/pages/how-to/custom-branch-aliases/)

## Lattice views

| Level | Release capability | Evidence |
| --- | --- | --- |
| 50k | Automatic internal staging, stable customer TEST and intentional production promotion | Three fixed environments and customer release approval |
| 1k | One artifact promotion, protected production credentials, checked data bindings and recoverable additive changes | Exact GitHub checks, customer approval, verified R2 backup and D1 bookmark |
| Ground | Workflow steps, input fields, provider verification and rollback procedures | [Staging workflow](../.github/workflows/legacy-staging.yml), [promotion workflow](../.github/workflows/legacy-promote.yml), [operator runbook](operations/governed-deploy.md) |

[Cloudflare Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/), [GitHub deployment environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
