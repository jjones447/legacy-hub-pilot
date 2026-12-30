"""Isolated Customer-Test mode for governed_deploy.py (Legacy #174, Pilot #395).

Only the trusted Deploy Hands launcher invokes main(custodian=...). Its authorize()
validates the original operator decision and independent review of the sealed
release, returning non-secret scope. inspect() reads fresh, complete, redacted
provider state including old deployments and consumers across projects/workers.
upload(argv, cwd) runs the pinned Pages CLI under that same scoped account and
returns the resulting deployment UUID. The custodian serializes the operation.
No arbitrary runner import, credential, account or branch comes from CLI input.

For offline review use standing-test OP BUNDLE NEW_RECEIPT --plan SNAPSHOT
[--baseline VERIFIED_RECEIPT]. SNAPSHOT contains scope and state as exercised by
the contract fixtures. This path has no launcher, Access input or network calls.
A plan or an interrupted operation can never serve as the rollback receipt.
"""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import tempfile

BRANCH = "customer-test"
TARGET = "standing-test-only"
WALL = "PORTAL_COMMUNITY_WALL_ENABLED"
PRACTICE = "PORTAL_WALL_REHEARSAL_ENABLED"


def validate_scope(g, s, op):
    g.require(op in ("baseline", "wall", "rollback") and s["operation"] == op
              and s["target"] == TARGET and s["project"] == g.STANDING_TEST_PROJECT
              and s["branch"] == BRANCH and s["environment"] == "preview",
              "Expected approved standing TEST scope")
    g.matched(re.compile(r"[a-f0-9]{32}"), s["account"], "account")
    g.matched(g.UUID, s["project_id"], "project")
    g.matched(g.UUID, s["database"], "isolated D1")
    g.matched(g.SHA, s["sha"], "reviewed release SHA")
    g.matched(g.DIGEST, s["artifact"], "reviewed bundle")
    g.matched(re.compile(r"https://customer-test\.[a-z0-9-]+\.pages\.dev"), s["origin"], "preview origin")
    g.require(s["origin"] != "https://customer-test.legacy-hub-5qo.pages.dev",
              "Shared preview is ineligible")
    g.require(g.utc(s["valid_from"]) <= datetime.now(timezone.utc) < g.utc(s["valid_until"]),
              "Outside approved TEST window")
    if op == "baseline":
        g.require(s["previous"] is None and s["baseline_digest"] is None, "First install only")
    else:
        g.matched(g.UUID, s["previous"], "prior deployment")
        g.matched(g.DIGEST, s["baseline_digest"], "approved rollback receipt")


def identity(s):
    return {k: s[k] for k in ("account", "project_id", "project", "database", "origin", "branch", "environment")}


def check_flags(g, config, s):
    env = config["env_vars"]
    g.require(isinstance(env, dict) and "EMAIL_API_KEY" not in env
              and env["ENVIRONMENT"]["value"] == "preview"
              and config["d1_databases"] == {"LEGACY_DB": {"id": s["database"]}},
              "TEST requires only the isolated binding and no mail key")
    flags = tuple(env.get(k, {"value": "0"})["value"] for k in (WALL, PRACTICE))
    g.require(flags in (("0", "0"), ("1", "1")), "Inconsistent rehearsal flags")
    return flags == ("1", "1")


def inspect_state(g, state, s, expected, baseline, *, after=False):
    """Verify both defaults and immutable deployments. Never infer emptiness from a failed list."""
    p = state["project"]
    g.require(state["complete"] is True and state["access_enforced"] is True
              and state["account"] == s["account"] and p["id"] == s["project_id"]
              and p["name"] == s["project"] and p["source"] is None
              and p["production_branch"] == "main" and p["domains"] == []
              and s["origin"] == f"https://{BRANCH}.{p['subdomain']}",
              "Wrong project, incomplete inventory or unprotected preview")
    db = state["database"]
    g.require(db["uuid"] == s["database"] and db["name"] == "legacy-hub-customer-test-db"
              and db["synthetic_only"] is True
              and db["consumers"] == [{"project_id": p["id"], "environment": "preview", "branch": BRANCH}],
              "Exclusive synthetic D1 required")
    configs = p["deployment_configs"]
    prod = configs["production"]
    g.require(prod["d1_databases"] == {} and isinstance(prod["env_vars"], dict)
              and "EMAIL_API_KEY" not in prod["env_vars"]
              and configs["preview"]["compatibility_date"] == "2026-07-01",
              "Standing project must be preview-only")
    g.require(check_flags(g, configs["preview"], s) == (s["operation"] == "wall"),
              "Wrong Wall mode in preview defaults")
    history = state["deployments"]
    g.require(isinstance(history, list), "Deployment inventory required")
    records, aliases = {}, []
    for row in history:
        meta = row["deployment_trigger"]["metadata"]
        sha = g.matched(g.SHA, meta["commit_hash"], "installed SHA")
        uid = g.confirmed_deployment(row, sha, BRANCH, "preview", s["database"])
        g.require(row["project_id"] == p["id"] and uid not in records and isinstance(row["aliases"], list)
                  and all(a == s["origin"] for a in row["aliases"]), "Unexpected TEST alias or history")
        records[uid] = (sha, check_flags(g, row, s))
        if s["origin"] in row["aliases"]:
            aliases.append(uid)
    if baseline:
        g.require(records.get(baseline["deployment"]) == (baseline["sha"], False),
                  "Rollback copy missing or no longer Wall-off")
    if expected is None:
        g.require(not records, "First baseline needs a verified empty project")
    else:
        g.require(aliases == [expected], "TEST alias moved or ambiguous")
        if after:
            g.require(records[expected] == (s["sha"], s["operation"] == "wall"),
                      "Wrong installed revision or Wall mode")
        elif s["operation"] == "wall":
            g.require(not records[expected][1] and records[expected][0] == baseline["sha"],
                      "Verify the Wall-off baseline before the Wall install")
        else:
            g.require(records[expected][1], "Expected the Wall revision before rollback")
    return records


def baseline_copy(g, args, s):
    if args.operation == "baseline":
        g.require(args.baseline is None, "No prior receipt for a first install")
        return None
    g.require(args.baseline is not None, "Verified rollback receipt required")
    raw = args.baseline.read_bytes()
    b = json.loads(raw)
    g.require(g.object_hash(raw) == s["baseline_digest"] and b["standing_test_version"] == 1
              and b["target"] == TARGET and b["operation"] == "baseline" and b["status"] == "verified"
              and b["wall"] is False and b["previous"] is None and "run_id" not in b
              and identity(b) == identity(s) and g.utc(b["verified_at"]) <= datetime.now(timezone.utc),
              "Unverified or unrelated baseline receipt")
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
    prior = inspect_state(g, state, s, s["previous"], baseline)
    receipt = dict(identity(s), standing_test_version=1, target=TARGET, operation=args.operation,
                   artifact=s["artifact"], sha=s["sha"], previous=s["previous"],
                   rollback=baseline["deployment"] if baseline else None,
                   wall=args.operation == "wall", status="plan" if planning else "pending")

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
        if args.operation == "wall":
            g.smoke(s["origin"], access=access)
        with tempfile.TemporaryDirectory() as tmp:
            staged = Path(tmp)
            shutil.copytree(args.artifact / "assets", staged / "assets", symlinks=True)
            shutil.copyfile(args.artifact / "release.json", staged / "release.json")
            bundle(g, staged, s)
            latest = inspect_state(g, custodian.inspect(), s, s["previous"], baseline)
            g.require(latest == prior and custodian.authorize() == s, "Preflight or approval changed")
            validate_scope(g, s, args.operation)
            launcher_scope(g, s)
            uid = custodian.upload(["pages", "deploy", "assets", "--project-name", s["project"],
                                    "--branch", BRANCH, "--commit-hash", s["sha"],
                                    "--commit-dirty=false", "--no-bundle"], tmp)
        g.matched(g.UUID, uid, "new TEST deployment")
        g.require(uid not in prior, "Reconcile existing deployment before retry")
        receipt.update(deployment=uid, status="uploaded")
        record()

        def verify():
            rows = inspect_state(g, custodian.inspect(), s, uid, baseline, after=True)
            launcher_scope(g, s)
            g.require(custodian.authorize() == s, "Approval changed during verification")
            g.require({k: v for k, v in rows.items() if k != uid} == prior, "Deployment history changed")
            validate_scope(g, s, args.operation)

        verify()
        g.smoke(s["origin"], access=access)
        verify()
        receipt.update(status="verified", verified_at=datetime.now(timezone.utc).isoformat())
        record()
