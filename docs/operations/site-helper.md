# Site Helper operations

| Field | Value |
| --- | --- |
| Profile / tier | Legacy site and Staff Console / application |
| Domains / audience | Knowledge grounding / Legacy maintainers and operators |
| Applies to | Staff Legacy Assistant and optional public Helpful Guide |
| Status | Built for source review. Public guide defaults off. |
| Owner role | Legacy technical lead |
| Last verified run | Local synthetic source and build checks recorded in the feature PR |

## Refresh sources

Render committed public pages with `python3 build.py`. Review the allowlisted page sections in `scripts/build-site-helper.py` and the public-safe Staff task excerpts in `docs/staff-guides/site-helper.md`. Run `python3 scripts/build-site-helper.py` and inspect the two generated modules. CI checks both packs with `python3 scripts/build-site-helper.py --check`. The public pack contains static authored copy. Live overlay edits require a reviewed source refresh to appear in the pack. Upcoming events use only current published event titles and dates.

Staff chat uses the existing verified active Access actor. It returns up to four matched excerpts with server-selected links and makes zero provider calls. Staff guide links must challenge anonymous visitors. Keep caregiver data, internal policies, credentials and unsanitized private manuals outside this public Git source. Test an unsupported policy question and confirm the assistant directs the user to verify it. Check Guided modification separately. Select an item, submit an exact structured change and confirm only its matching preview. Verify unstructured drafts, ASR and new external jobs refuse. See the [free-only boundary](../free-only-ai.md).

## Qualify and disable the public guide

Public Helpful Guide is off unless `PUBLIC_ASSISTANT_ENABLED=1`. Its read-only answer path uses deterministic excerpts and the public event projection, with zero Workers AI calls. Valid requests reserve one slot in an atomic D1 statement. The limits are 10 requests per edge IP per UTC day and 300 requests per UTC day across the bound environment. Counters hold the UTC day, hit count, and a keyed daily IP digest. They contain no question, answer, raw address or caregiver identity.

For an approved isolated TEST environment, apply `schema/candidates/public_guide_usage.sql` to its designated binding. Provision `PUBLIC_ASSISTANT_RATE_KEY` as an environment-specific secret of at least 32 characters. Set the flag in that environment after review. Verify the widget, direct link destinations, anonymous Staff citation refusal, request limits, missing-table failure, no provider calls, and separate Staff conversation behavior. Count budget consumption from aggregate `bucket='global'` rows. Review old counter retention in the usual application maintenance window.

Disable with `PUBLIC_ASSISTANT_ENABLED=0` or remove the flag. Verify the status endpoint reports disabled, its POST returns 404, and a fresh public page no longer mounts the widget. Keep the previous exact release artifact available. The candidate schema and public activation each require their own operator disposition.
