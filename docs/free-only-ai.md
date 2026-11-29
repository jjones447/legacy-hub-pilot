# Legacy free-only inference — default-denied source boundary

[pc2-codex-42] November 3, 2026. Designated home: the existing Legacy Pages
agent routes and `functions/_lib` helpers. Root41 owns joined release acceptance;
the existing CT5 custodian owns provider plan/binding/billing metadata and changes.
This reuses current authenticated routes, pure mappers, proposal validators and
confirmation pipeline. It adds no gateway, billing oracle, subscription, service,
model dependency, counter, scheduler or runtime custodian.

The requirement and source assessment are indexed in the existing private
[Legacy54 entry](https://github.com/jjones447/legacy-caregiver-hub/issues/54#issuecomment-6612542611).
Current production baseline: `d810ef9c45b429214fe874ef09a23cb04d7dfbd1`.

## Behavior in this revision

There is no admitted provider-backed inference route. Staff chat returns local,
source-linked excerpts and optionally reads public event titles and dates.
Guided modification accepts an exact JSON change for a selected target and
runs the existing local schema, domain, preview and confirmation checks.
Unstructured draft requests, direct/router ASR and new external website-job
dispatch return 503 `free_ai_unavailable` with `Cache-Control: no-store`.
Plan flags, model overrides, gateway credentials and billing receipts provide
no path to a provider request through these routes.

No verified provider-side free-only invariant maintained throughout a call is
available to this source. A fifteen-minute Free-plan receipt was considered and
rejected as sufficient admission: the account or binding could become billable
while it remained fresh. This revision deliberately has no receipt parser or
operator enable flag. There is no allowed-route evidence/expiry to publish.

Manual controls and already-produced draft workflows remain available. A
trusted internal function mapper materializes previously produced website
proposals into owned drafts under the existing snapshot and confirmation
checks. The local draft path requires a verified Staff actor, a selected target
and a bounded, structured change. It leaves existing dispatch recovery,
idempotency and confirmation controls in place. Neither path dispatches new
work to the external runner.

The HTTP dispatcher passes only the local proposal or a trusted in-process
function to the mapping helpers. It supplies no provider binding, gateway or
model override. ASR refuses before reading the uploaded audio. The mapper
protocol helpers remain available to inert provider-envelope tests.

## What would justify a later admission

CT5 must provide an exact environment/account/binding/route/model/cost basis,
authoritative provider proof of a free-only hard stop maintained **throughout the
call**, an explicit validity interval and a change interlock. Root41 must review
that basis and the narrow source admission independently. A sampled dashboard,
account-plan attestation, model name or local counter does not maintain the
invariant. If it cannot be established, the route stays unavailable.

CT5 is responsible for invalidating any future eligibility **before** an account
plan, binding, route, provider billing mode or model changes. The safe sequence is
deploy denial/revoke admission, account for in-flight calls under the old proven
boundary, record the disposition, and only then change the provider. Root41 owns
release readback and joined acceptance. If that ordering or in-flight protection
cannot be enforced, no future receipt can authorize a call. This source neither
polls billing nor detects a concurrent provider plan change. It makes no claim of
automatically maintaining a plan invariant or of safe inference on a Paid account.

Cloudflare [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)
describes a daily Free allowance with failures at Free limits, Paid overage
billing and prepaid AI Gateway credits. An AI binding alone does not prove the
effective plan/billing mode. [AI Gateway spend limits](https://developers.cloudflare.com/ai-gateway/features/spend-limits/)
are eventually consistent and can overshoot under concurrency. Alerts, frequency
limits, token caps and counters are not an exact zero-paid guarantee. This PR
does not alter a shared plan or claim to cap non-inference platform costs.

## Acceptance and recovery

The HTTP matrix checks zero provider, gateway and new runner calls across
missing, unverified, fresh, stale, wrong-account, paid, shared and prepaid
metadata, explicit or implicit gateways and model overrides. It covers chat,
both guided route families, ASR and new external jobs. Unsupported free text
causes no database read. Focused fixtures verify local citation retrieval,
protection of Staff citations, owned preview and confirmation for content and
workflow changes, and materialization of previously produced proposals.

Recovery must preserve denial: roll forward this small boundary onto the
qualified installed source when other release changes are needed. Reverting to
the previous inference-capable source without separate Legacy-only provider
containment would reopen the cost gap. Never change subscriptions, retry a held
job, consume prepaid credits or raise a budget to restore AI availability.

Capability stage: source assessment + runbook -> small deterministic HTTP cost
boundary with inert acceptance tests. Source/CI, installation, provider plan
verification and client acceptance remain separate. All publication and recipient
access receipts belong in Legacy54; Projects updates use root41/sole18.
