# Operations Manual — Legacy Hub Pilot

| Field | Value |
| --- | --- |
| Edition date | 2026-12-07 |
| Owner | Legacy Lead AI (`legacy-lead-ai`) |
| Lattice altitude | 1k |
| Status | Built documentation baseline. |
| Source revision | `f41898694933b05dbcd7d33454c03c45d8d82817` |
| Last review | 2026-12-07, task routing and receipt scope. |

For maintainers operating the public Legacy site and Staff Console. Check the
selected environment, operator authorization, and exact source or deployment pin
in the linked runbook before execution.

## Task index: how do I...

| Operation | Runbook | Tool | Tier | Owner role | Last verified run |
| --- | --- | --- | --- | --- | --- |
| Verify generated pages and Site Helper packs | [Site Helper source refresh](site-helper.md#refresh-sources) | [Template and pack checks](../../.github/workflows/verify-templates.yml) | routine | — | [2026-12-06](https://github.com/jjones447/legacy-hub-pilot/issues/394#issuecomment-7467142269) |
| Stage a reviewed release | [Stage and promote](governed-deploy.md#stage-and-promote) | [Staging workflow](../../.github/workflows/legacy-staging.yml) | risky | — | — |
| Promote a qualified staging artifact to customer TEST | [Stage and promote](governed-deploy.md#stage-and-promote) | [Promotion workflow](../../.github/workflows/legacy-promote.yml) | risky | — | — |
| Promote an approved release to production | [Stage and promote](governed-deploy.md#stage-and-promote) | [Promotion workflow](../../.github/workflows/legacy-promote.yml) | risky | — | — |
| Qualify and disable the optional public guide in isolated TEST | [Qualify and disable the public guide](site-helper.md#qualify-and-disable-the-public-guide) | — | risky | — | — |

A dash means that the index has no verified value for that field. The local
Site Helper build receipt covers source and generated output. Hosted qualification
and each promotion need their own evidence.

[Repository entry point](../../README.md) · [Historical staging notes](../runbook-staging.md)
