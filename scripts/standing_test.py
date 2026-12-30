"""In-place Customer-Test mode for governed_deploy.py (Legacy #174, Pilot #395).

Only the protected launcher may invoke main(custodian=...). Its authorize()
checks original approval and review. inspect() reports fresh redacted evidence,
including all retained deployments, aliases and observed fixture access.
See docs/operations/governed-deploy.md for the protected adapter contract.
This command never writes D1. Baseline verifies the existing Wall-off copy.
Offline --plan reads a snapshot and cannot produce a verified receipt.
"""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import tempfile

upload_with_restore = runpy.run_path(str(Path(__file__).with_name("standing_preview.py")))["upload_with_restore"]
VERSION = 5
BRANCH = "customer-test"
# The incumbent is the recovery point. Restore its sealed bytes on the same
# branch and preview D1, never the old deployment's environment or database.
ROLLBACK_ID = "5488f8fd-8f09-4d1a-abfd-0e9d484e5514"
ROLLBACK_SHA = "ffe8c0327462ccaccb5d2bd4fc0fba9e2d78b223"
WALL_SHA = "25e7d1c2ec9c02841ca38c2f81015ad34444230a"
PREVIEW_DB = "89aeb50d-e8c4-4d16-93fa-941bbc66eb79"
SHARED_DB = "42be536c-e354-44c7-b246-2dcac18d8ac6"
PRODUCTION_DB = "3c06c3cb-e1a6-426c-ad85-0b8c94616ed2"
SCHEMA = Path(__file__).resolve().parents[1] / "schema/candidates/community_wall.sql"
TARGET = "standing-test-only"
WALL = "PORTAL_COMMUNITY_WALL_ENABLED"
PRACTICE = "PORTAL_WALL_REHEARSAL_ENABLED"
FEATURES = {
    "ENVIRONMENT": "preview", "CAREGIVER_JOURNEY": "1", "PORTAL_PROFILE_ENABLED": "1",
    "PORTAL_RESPITE_TEST_ENABLED": "1", "PORTAL_SAVED_RESOURCES_ENABLED": "1",
    "PORTAL_SUPPORT_REQUEST_ENABLED": "0", "PORTAL_TEST_INBOX_ENABLED": "1",
    "PORTAL_PREVIEW_MAIL_ENABLED": "true", "NEWSLETTER_PREVIEW_ALLOWLIST": "delivered@resend.dev",
}
TRIAL_TABLES = ("respite_request", "respite_participant", "caregiver_need", "caregiver_need_event",
                "support_recommendation", "support_delivery", "support_feedback", "portal_support_request",
                "caregiver_profile", "wellness_checkin")


def validate_scope(g, s, op):
    g.require(op in ("baseline", "wall", "restore", "rollback") and s["operation"] == op
              and s["preview_strategy"] == "locked-restore"
              and s["target"] == TARGET and s["project"] == g.STANDING_TEST_PROJECT
              and s["branch"] == BRANCH and s["environment"] == "preview",
              "Expected approved standing TEST scope")
    g.matched(re.compile(r"[a-f0-9]{32}"), s["account"], "account")
    g.matched(g.UUID, s["project_id"], "project")
    g.require(s["database"] == PREVIEW_DB and s["origin"] == g.STANDING_TEST_ORIGIN,
              "Wrong Customer-Test origin or D1")
    g.matched(g.DIGEST, s["backup_digest"], "approved export proof")
    g.matched(g.DIGEST, s["production_digest"], "unchanged production fingerprint")
    g.matched(g.UUID, s["previous"], "prior deployment")
    g.require(s["sha"] == (WALL_SHA if op in ("wall", "restore") else ROLLBACK_SHA), "Unapproved release SHA")
    g.require(s["restore_mail"] is True, "Expected a mail-enabled incumbent and recovery plan")
    g.matched(g.DIGEST, s["preview_digest"], "unchanged shared preview defaults")
    if op != "baseline":
        g.matched(g.DIGEST, s["upload_digest"], "scoped upload configuration")
    else:
        g.require(s["upload_digest"] is None, "Baseline cannot upload")
    if op == "restore":
        g.require(s["previous"] != ROLLBACK_ID,
                  "Expected approved restoration after rehearsal")
        g.matched(g.DIGEST, s["rehearsal_digest"], "approved Wall receipt")
    else:
        g.require(s.get("rehearsal_digest") is None, "Unexpected rehearsal proof")
    if op in ("baseline", "wall"):
        g.require(s["previous"] == ROLLBACK_ID, "Expected pinned Wall-off deployment")
    g.matched(g.DIGEST, s["artifact"], "reviewed bundle")
    g.require(g.utc(s["valid_from"]) <= datetime.now(timezone.utc) < g.utc(s["valid_until"]),
              "Outside approved TEST window")
    if op == "baseline":
        g.require(s["baseline_digest"] is None, "Unexpected baseline proof")
    else:
        g.matched(g.DIGEST, s["baseline_digest"], "approved rollback receipt")


def identity(s):
    keys = ("account", "project_id", "project", "database", "origin", "branch",
            "environment", "backup_digest", "production_digest", "preview_digest", "preview_strategy", "restore_mail")
    return {k: s[k] for k in keys}


def check_flags(g, config, s):
    """Check a deployment or its proposed configuration, never project defaults."""
    env = config["env_vars"]
    g.require(config["d1_databases"] == {"LEGACY_DB": {"id": s["database"]}}
              and config["compatibility_date"] == "2026-07-01",
              "Wrong serving database or compatibility date")
    g.require(all(env[k]["value"] == v for k, v in FEATURES.items())
              and env["PORTAL_RESPITE_TEST_ORIGIN"]["value"] == s["origin"]
              and env.get("ALLOW_DEV_CONSOLE", {}).get("value") != "1",
              "Customer-Test feature settings changed")
    mail = "EMAIL_API_KEY" in env
    if mail:
        # Pages redacts secret_text. Presence and authorized custody are separate evidence.
        g.require(env["EMAIL_API_KEY"] == {"type": "secret_text"}, "Expected redacted mail binding")
    flags = tuple(env.get(k, {"value": "0"})["value"] for k in (WALL, PRACTICE))
    mode = {("0", "0", True): "baseline", ("1", "1", False): "wall",
            ("1", "0", True): "restore"}.get((*flags, mail))
    g.require(mode is not None, "Inconsistent Wall, rehearsal or mail settings")
    g.require(config["protected_bindings_verified"] is True and config["respite_matches_inbox"] is True
              and config["respite_role"] == config["inbox_role"] == (
                  "original" if mode == "baseline" else "wall-primary"),
              "Protected settings or approved Staff and Respite owner pairing not verified")
    return mode


def check_rehearsal(g, args, s):
    if args.operation != "restore":
        g.require(args.rehearsal is None, "Unexpected rehearsal receipt")
        return
    g.require(args.rehearsal is not None, "Verified Wall receipt required")
    raw = args.rehearsal.read_bytes()
    r = json.loads(raw)
    g.require(g.object_hash(raw) == s["rehearsal_digest"] and r["standing_test_version"] == VERSION
              and identity(r) == identity(s) and r["target"] == TARGET and "run_id" not in r
              and r["operation"] == "wall" and r["status"] == "verified" and r["wall"] is True
              and r["previous"] == r["rollback"] == ROLLBACK_ID and r["deployment"] == s["previous"]
              and r["sha"] == WALL_SHA and r["artifact"] == s["artifact"]
              and r["baseline_digest"] == s["baseline_digest"]
              and g.utc(r["verified_at"]) <= datetime.now(timezone.utc),
              "Expected the verified rehearsal installation of this bundle")


def check_database(g, db, s, baseline):
    """Compare only aggregate evidence. Never export data or print a row fingerprint."""
    proof = db["backup"]
    g.require(db["uuid"] == PREVIEW_DB and db["name"] == "legacy-schedule-411-qualification-db"
              and proof["database"] == PREVIEW_DB and proof["verified"] is True
              and g.object_hash(g.stable_json(proof)) == s["backup_digest"],
              "Missing or unrelated verified preview export")
    g.matched(g.DIGEST, proof["export_sha256"], "backup digest")
    g.matched(g.DIGEST, proof["rows_digest"], "original row fingerprint")
    n = proof["original_count"]
    exported = g.utc(proof["verified_at"])
    now = datetime.now(timezone.utc)
    g.require(exported <= now and type(n) is int and n == 1
              and type(db["preserved_count"]) is int and type(db["total"]) is int
              and db["preserved_count"] == n and db["preserved_digest"] == proof["rows_digest"]
              and db["original_wall_eligible"] == 0 and db["other_fixture_access"] is False,
              "Prior rows changed or unexpected Wall access")
    counts = db["table_counts"]
    g.require(all(type(counts[k]) is int and counts[k] >= 0 for k in TRIAL_TABLES),
              "Missing trial table or count")
    if baseline is None:
        g.require(db["migration"] is None and db["total"] == n and db["eligible_fixtures"] == 0,
                  "Expected the pre-migration state")
    else:
        migration = db["migration"]
        g.require(migration["database"] == PREVIEW_DB and migration["additive_only"] is True
                  and migration["backup_digest"] == s["backup_digest"]
                  and migration["schema_sha256"] == g.object_hash(SCHEMA.read_bytes())
                  and exported <= g.utc(baseline["verified_at"]) < g.utc(migration["applied_at"]) <= now
                  and db["total"] == n + 2 and db["eligible_fixtures"] == 2
                  and db["distinct_approved_pair"] is True,
                  "Expected backup, verified baseline, additive Wall schema and two fictional members")


def inspect_state(g, state, s, expected, baseline, count_floor, *, after=False, temporary=False):
    """Check the exact serving alias, production boundary and retained previews."""
    p = state["project"]
    g.require(state["complete"] is True and state["access_enforced"] is True
              and state["account"] == s["account"] and p["id"] == s["project_id"]
              and p["name"] == s["project"] and p["source"] is None
              and p["production_branch"] == "main"
              and s["origin"] == f"https://{BRANCH}.{p['subdomain']}",
              "Wrong project, incomplete inventory or unprotected preview")
    configs = p["deployment_configs"]
    defaults = configs["preview"]
    g.require(configs["production"]["d1_databases"]["LEGACY_DB"]["id"] == PRODUCTION_DB
              and state["production_digest"] == s["production_digest"], "Production configuration changed")
    if temporary:
        g.require(g.object_hash(g.stable_json(defaults)) == s["upload_digest"],
                  "Temporary preview differs from approved upload")
    else:
        g.require(defaults["d1_databases"] == {"LEGACY_DB": {"id": SHARED_DB}}
                  and defaults["env_vars"]["EMAIL_API_KEY"] == {"type": "secret_text"}
                  and g.object_hash(g.stable_json(defaults)) == s["preview_digest"],
                  "Shared preview configuration changed")
    op = s["operation"]
    target_mode = "baseline" if op == "rollback" else op
    g.require(state["locked_preview_ready"] is True, "Locked preview recovery unavailable")
    if op in ("wall", "restore"):
        g.require(state["database"]["wall_primary_staff_respite_enabled"] is True,
                  "Staff Respite eligibility missing for primary Wall member")
    g.require(state["mail_restore_ready"] is True and state["vaultwarden_item_authorized"] is True,
              "Approved Vaultwarden recovery source not retrievable")
    if op == "restore":
        g.require(state["rehearsal_passed_for"] == s["previous"], "Two-member rehearsal not verified")
    if op != "baseline":
        target = state["upload_config"]
        g.require(check_flags(g, target, s) == target_mode
                  and g.object_hash(g.stable_json(target)) == s["upload_digest"],
                  "Wrong scoped upload configuration")
    check_database(g, state["database"], s, baseline)
    # Snapshot scalars separately. The launcher may reuse its inventory object.
    counts = {k: state["database"]["table_counts"][k] for k in TRIAL_TABLES}
    g.require(all(counts[k] >= prior for k, prior in count_floor.items()),
              "Trial table count decreased during release; reconcile before retrying")
    count_floor.update(counts)
    if op == "baseline" or (op == "wall" and not after):
        g.require(all(n == 0 for n in counts.values()),
                  "Reconcile new trial entries before switching")
    # The pinned pre-Wall build cannot revoke Wall sessions. The custodian
    # clears them separately before activation and confirms cleanup on restore.
    if (op in ("wall", "restore") and not after) or (op == "rollback" and after):
        g.require(state["database"]["wall_sessions_clear"] is True,
                  "Outstanding Wall sessions must be invalidated")
    history = state["deployments"]
    g.require(isinstance(history, list), "Deployment inventory required")
    records, aliases = {}, []
    for row in history:
        uid = g.matched(g.UUID, row["id"], "preview deployment")
        g.require(row["project_id"] == p["id"] and row["environment"] == "preview"
                  and uid not in records and isinstance(row["aliases"], list), "Invalid preview history")
        if s["origin"] in row["aliases"]:
            aliases.append(uid)
        if uid != expected:
            g.require(row["fixture_access"] is False, "Inactive preview fixture access not ruled out")
        # Unrelated historical builds can have different configurations. Verify
        # the active installation and the retained rollback copy in full.
        meta = row["deployment_trigger"]["metadata"]
        g.require(isinstance(meta["branch"], str) and isinstance(meta["commit_hash"], str)
                  and isinstance(row["d1_databases"], dict) and isinstance(row["env_vars"], dict)
                  and len(set(row["aliases"])) == len(row["aliases"]), "Incomplete preview pin")
        # Compare all stable sibling settings and aliases, even at the same SHA.
        # Only the former target may relinquish the alias and fixture access.
        pin = dict(row, aliases=sorted(row["aliases"]))
        if uid == s["previous"] and not after:
            g.require(s["origin"] in pin["aliases"], "Customer-Test alias changed")
            pin["aliases"].remove(s["origin"])
            pin["fixture_access"] = False
        records[uid] = g.object_hash(g.stable_json(pin))
        if uid == expected or (baseline and uid == baseline["deployment"]):
            sha = g.matched(g.SHA, meta["commit_hash"], "installed SHA")
            g.confirmed_deployment(row, sha, BRANCH, "preview", PREVIEW_DB)
            mode = check_flags(g, row, s)
            wall = mode != "baseline"
            if uid == expected:
                if after:
                    installed = {k: row[k] for k in target}
                    g.require(g.stable_json(installed) == g.stable_json(target),
                              "Installed Customer-Test settings differ from the approved upload")
                active = (sha, mode)
                # A failed Wall availability check must not block recovery.
                # Missing/ambiguous evidence and other reachable hosts still stop it.
                access = row["fixture_access"]
                unavailable = not after and s["operation"] == "rollback" and wall and access is False
                g.require(row["other_hosts_denied"] is True and (access is wall or unavailable),
                          "Unverified Wall access on active host or alternate URLs")
            if baseline and uid == baseline["deployment"]:
                g.require(sha == baseline["sha"] and not wall, "Rollback copy changed")
    g.require(aliases == [expected], "TEST alias moved or ambiguous")
    if baseline:
        g.require(baseline["deployment"] in records, "Rollback copy missing")
    if s["operation"] == "baseline":
        g.require(active == (ROLLBACK_SHA, "baseline"), "Wrong Wall-off source")
    elif after:
        g.require(active == (s["sha"], target_mode), "Wrong installed revision or Wall mode")
    elif op == "rollback":
        g.require(active in ((WALL_SHA, "wall"), (WALL_SHA, "restore")), "Wrong recovery source")
    else:
        prior = (WALL_SHA, "wall") if op == "restore" else (ROLLBACK_SHA, "baseline")
        g.require(active == prior, "Wrong prior Wall revision or mode")
    return records


def baseline_copy(g, args, s):
    check_rehearsal(g, args, s)
    if args.operation == "baseline":
        g.require(args.baseline is None, "No prior receipt for a first install")
        return None
    g.require(args.baseline is not None, "Verified rollback receipt required")
    raw = args.baseline.read_bytes()
    b = json.loads(raw)
    g.require(g.object_hash(raw) == s["baseline_digest"] and b["standing_test_version"] == VERSION
              and b["target"] == TARGET and b["operation"] == "baseline" and b["status"] == "verified"
              and b["wall"] is False and b["previous"] == b["deployment"] == ROLLBACK_ID
              and b["sha"] == ROLLBACK_SHA and b["rollback"] == ROLLBACK_ID and "run_id" not in b
              and identity(b) == identity(s) and g.utc(b["verified_at"]) <= datetime.now(timezone.utc),
              "Unverified or unrelated baseline receipt")
    g.matched(g.UUID, b["previous"], "pre-baseline deployment")
    g.matched(g.UUID, b["deployment"], "rollback deployment")
    g.matched(g.DIGEST, b["artifact"], "rollback artifact")
    g.matched(g.SHA, b["sha"], "rollback SHA")
    if args.operation == "wall":
        g.require(s["previous"] == b["deployment"], "Expected the verified first baseline")
    if args.operation == "rollback":
        g.require((s["artifact"], s["sha"]) == (b["artifact"], b["sha"]),
                  "Rollback requires the original sealed Wall-off bundle")
    return b


def bundle(g, root, s):
    g.require(not root.is_symlink() and not (root / "release.json").is_symlink()
              and (root / "assets/profile.html").is_file()
              and g.verified_artifact(root, s["sha"]) == s["artifact"], "Wrong TEST bundle")


def launcher_scope(g, s):
    g.require(g.setting("LEGACY_CF_PAGES_PROJECT") == s["project"]
              and g.setting("LEGACY_DEPLOY_ORIGIN") == s["origin"]
              and g.setting("LEGACY_D1_ID") == s["database"]
              and g.setting("CLOUDFLARE_ACCOUNT_ID") == s["account"]
              and "EMAIL_API_KEY" not in os.environ, "Launcher scope mismatch")


def run(g, args, custodian):
    planning = args.plan is not None
    if planning:
        snapshot = json.loads(args.plan.read_bytes())
        s, state = snapshot["scope"], snapshot["state"]
    else:
        g.require(custodian is not None, "Use --plan offline or the authorized TEST launcher")
        s = dict(custodian.authorize())
    validate_scope(g, s, args.operation)
    baseline = baseline_copy(g, args, s)
    bundle(g, args.artifact, s)
    g.require(not args.receipt.resolve().is_relative_to(args.artifact.resolve()),
              "Keep receipts outside the bundle")
    if not planning:
        launcher_scope(g, s)
        state = custodian.inspect()
    count_floor = {}
    prior = inspect_state(g, state, s, s["previous"], baseline, count_floor)
    receipt = dict(identity(s), standing_test_version=VERSION, target=TARGET, operation=args.operation,
                   artifact=s["artifact"], sha=s["sha"], previous=s["previous"],
                   rollback=ROLLBACK_ID, upload_digest=s["upload_digest"],
                   baseline_digest=s["baseline_digest"], rehearsal_digest=s.get("rehearsal_digest"),
                   wall=args.operation in ("wall", "restore"), status="plan" if planning else "pending")

    with args.receipt.open("xb") as out:
        def record():
            out.seek(0)
            out.write(g.stable_json(receipt))
            out.truncate()
            out.flush()
            os.fsync(out.fileno())

        record()
        if planning:
            return
        access = g.test_access()
        if args.operation == "baseline":
            # Record the live incumbent only after a fresh post-smoke read.
            g.smoke(s["origin"], access=access)
            current = inspect_state(g, custodian.inspect(), s, ROLLBACK_ID, None, count_floor)
            g.require(current == prior and custodian.authorize() == s, "Preflight or approval changed")
            launcher_scope(g, s)
            validate_scope(g, s, args.operation)
            bundle(g, args.artifact, s)
            receipt.update(deployment=ROLLBACK_ID, status="verified",
                           verified_at=datetime.now(timezone.utc).isoformat())
            record()
            return
        if args.operation in ("wall", "restore"):
            g.smoke(s["origin"], access=access)
        with tempfile.TemporaryDirectory() as tmp:
            staged = Path(tmp)
            shutil.copytree(args.artifact / "assets", staged / "assets", symlinks=True)
            shutil.copyfile(args.artifact / "release.json", staged / "release.json")

            def preflight(*, temporary):
                if not temporary:
                    bundle(g, staged, s)
                latest = inspect_state(g, custodian.inspect(), s, s["previous"], baseline, count_floor,
                                       temporary=temporary)
                g.require(latest == prior and custodian.authorize() == s, "Preflight or approval changed")
                validate_scope(g, s, args.operation)
                launcher_scope(g, s)
                baseline_copy(g, args, s)

            def verify(uid, restored):
                g.matched(g.UUID, uid, "new TEST deployment")
                g.require(uid not in prior, "Reconcile existing deployment before retry")
                if receipt["status"] == "pending":
                    receipt.update(deployment=uid, status="uploaded")
                    record()
                rows = inspect_state(g, restored, s, uid, baseline, count_floor, after=True)
                launcher_scope(g, s)
                g.require(custodian.authorize() == s, "Approval changed during verification")
                g.require({k: v for k, v in rows.items() if k != uid} == prior, "Deployment history changed")
                validate_scope(g, s, args.operation)
                baseline_copy(g, args, s)

            uid = upload_with_restore(g, custodian, s, tmp, preflight, verify)
        g.smoke(s["origin"], access=access)
        verify(uid, custodian.inspect())
        receipt.update(status="verified", verified_at=datetime.now(timezone.utc).isoformat())
        record()
