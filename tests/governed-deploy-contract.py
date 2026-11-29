"""Provider-free contract tests for the Legacy Pages release pipeline."""
from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import governed_deploy as gate

SHA = "1" * 40
OTHER = "2" * 40
PREVIEW = "11111111-1111-4111-8111-111111111111"
PROD = "22222222-2222-4222-8222-222222222222"
DEPLOY = "33333333-3333-4333-8333-333333333333"
STAMP = "2026-11-29T03:01:00Z"
REPO = "some-org/some-project"
NOW = datetime(2026, 11, 29, 14, tzinfo=timezone.utc)


def project():
    def config(database, environment):
        return {"d1_databases": {"LEGACY_DB": {"id": database}}, "compatibility_date": "2026-07-01",
                "env_vars": {"ENVIRONMENT": {"value": environment}}}
    return {"source": None, "subdomain": "legacy-demo.pages.dev", "production_branch": "main",
            "name": "legacy-demo", "domains": ["legacy.example.org"],
            "deployment_configs": {"preview": config(PREVIEW, "preview"), "production": config(PROD, "production")}}


class ReleaseContract(unittest.TestCase):
    def test_exact_main_ci_and_merged_pull(self):
        checks = [{"name": name, "head_sha": SHA, "app": {"slug": "github-actions"},
                   "status": "completed", "conclusion": "success"} for name in gate.CHECKS]
        pull = {"merged_at": STAMP, "merge_commit_sha": SHA,
                "base": {"ref": "main", "repo": {"full_name": REPO}}}
        evidence = {"git/ref/heads/main": {"object": {"sha": SHA}}, f"commits/{SHA}/pulls?per_page=100": [pull],
                    f"commits/{SHA}/check-runs?filter=latest&per_page=100": {"check_runs": checks}}
        with patch.dict("os.environ", {"GITHUB_REPOSITORY": REPO}), patch.object(gate, "github", side_effect=evidence.__getitem__):
            gate.reviewed_main(SHA)
            checks[0]["head_sha"] = OTHER
            with self.assertRaisesRegex(gate.Refusal, "Four green"):
                gate.reviewed_main(SHA)
            checks[0]["head_sha"] = SHA
            checks[0]["conclusion"] = "skipped"
            with self.assertRaisesRegex(gate.Refusal, "CI check failed"):
                gate.reviewed_main(SHA)
            pull["merged_at"] = None
            with self.assertRaisesRegex(gate.Refusal, "merged main pull request"):
                gate.reviewed_main(SHA)

    def test_only_successful_same_repo_originating_workflow(self):
        run = {"id": 20, "path": gate.STAGING_WORKFLOW, "event": "push", "head_branch": "main",
               "head_sha": SHA, "status": "completed", "conclusion": "success",
               "repository": {"full_name": REPO}, "head_repository": {"full_name": REPO}}
        with patch.dict("os.environ", {"GITHUB_REPOSITORY": REPO}), patch.object(gate, "github", return_value=run):
            gate.verified_run("20", gate.STAGING_WORKFLOW, "push", SHA)
            for field, bad in [("head_repository", {"full_name": "foreign/repo"}), ("event", "pull_request"),
                               ("head_sha", OTHER), ("conclusion", "failure")]:
                with self.subTest(field=field), patch.dict(run, {field: bad}):
                    with self.assertRaises(gate.Refusal):
                        gate.verified_run("20", gate.STAGING_WORKFLOW, "push", SHA)

    def test_assets_and_receipt_share_exact_fingerprint(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            assets = root / "assets"
            assets.mkdir()
            for name in ("_worker.js", "_routes.json", "index.html", "portal.html"):
                (assets / name).write_text(name)
            with patch.object(gate.subprocess, "check_output", return_value=SHA + "\n"):
                gate.seal(root, SHA)
            digest = gate.verified_artifact(root, SHA)
            record = {"deployment": DEPLOY, "target": "test", "sha": SHA, "artifact": digest,
                      "run_id": "20", "verified_at": STAMP}
            receipt = root / "receipt.json"
            receipt.write_bytes(gate.stable_json(record))
            self.assertEqual(record, gate.verified_receipt(receipt, "test", SHA, digest, "20"))
            with self.assertRaises(gate.Refusal):
                gate.verified_receipt(receipt, "test", SHA, "0" * 64, "20")
            (assets / "_worker.js").write_text("different worker")
            with self.assertRaises(gate.Refusal):
                gate.verified_artifact(root, SHA)

    def test_environment_alias_and_database_match(self):
        p = project()
        self.assertEqual(("staging", "preview"), gate.provider_binding(p, "staging", PREVIEW,
                                                                       "https://staging.legacy-demo.pages.dev"))
        self.assertEqual(("customer-test", "preview"), gate.provider_binding(p, "test", PREVIEW,
                                                                            "https://customer-test.legacy-demo.pages.dev"))
        self.assertEqual(("main", "production"), gate.provider_binding(p, "production", PROD,
                                                                      "https://legacy.example.org"))
        for target, db, origin in [("production", PREVIEW, "https://legacy.example.org"),
                                   ("test", PREVIEW, "https://staging.legacy-demo.pages.dev"),
                                   ("staging", PREVIEW, "https://attacker.example.org")]:
            with self.subTest(target=target), self.assertRaises(gate.Refusal):
                gate.provider_binding(p, target, db, origin)
        p["deployment_configs"]["preview"]["d1_databases"]["LEGACY_DB"]["id"] = PROD
        with self.assertRaisesRegex(gate.Refusal, "distinct"):
            gate.provider_binding(p, "production", PROD, "https://legacy.example.org")

    def test_provider_deployment_requires_exact_sha_and_binding(self):
        deployment = {"id": DEPLOY, "environment": "preview", "latest_stage": {"status": "success"},
                      "deployment_trigger": {"metadata": {"commit_hash": SHA, "branch": "staging"}},
                      "d1_databases": {"LEGACY_DB": {"id": PREVIEW}}}
        self.assertEqual(DEPLOY, gate.confirmed_deployment(deployment, SHA, "staging", "preview", PREVIEW))
        with self.assertRaises(gate.Refusal):
            gate.confirmed_deployment(deployment, OTHER, "staging", "preview", PREVIEW)
        with self.assertRaises(gate.Refusal):
            gate.confirmed_deployment(deployment, SHA, "staging", "preview", PROD)

    def test_customer_approval_binds_sha_test_artifact_and_migrations(self):
        artifact = "a" * 64
        plan = [{"name": "0022_example.sql", "sha256": "b" * 64}]
        test = {"deployment": DEPLOY, "verified_at": STAMP}
        body = ("Legacy production approval\n" + f"release={SHA}\ntest={DEPLOY}\nartifact={artifact}\n"
                + f"migrations={gate.object_hash(gate.stable_json(plan))}")
        approval = {"id": 20, "user": {"type": "User", "login": "customer"},
                    "body": body, "created_at": "2026-11-29T04:00:00Z"}
        with patch.dict("os.environ", {"LEGACY_PROD_APPROVER": "customer"}), patch.object(gate, "github", return_value=approval):
            gate.approval("20", SHA, test, artifact, plan)
            with self.assertRaises(gate.Refusal):
                gate.approval("20", SHA, test, artifact, [])
            for field, bad in [("created_at", "2026-11-29T02:00:00Z"),
                               ("user", {"type": "User", "login": "other"})]:
                with self.subTest(field=field), patch.dict(approval, {field: bad}), self.assertRaises(gate.Refusal):
                    gate.approval("20", SHA, test, artifact, plan)

    def test_nightly_backup_manifest_and_each_payload(self):
        prefix = "legacy-hub/2026-11-29"
        caregiver = b'[{"id":"synthetic"}]'
        manifest = {"version": 1, "timestamp": STAMP, "snapshot": {"mechanism": "d1-bounded-typed-read-batch-v3",
                                                                     "catalog_sha256": "0" * 64},
                    "tables": {"caregiver": 1}, "total_rows": 1, "integrity": {"algorithm": "SHA-256",
                    "encoding": "utf-8", "tables": {"caregiver": {"key": f"{prefix}/caregiver.json",
                    "bytes": len(caregiver), "sha256": gate.object_hash(caregiver)}}}}
        paths = {f"{prefix}/manifest.json": gate.stable_json(manifest), f"{prefix}/caregiver.json": caregiver}

        def get(path, size):
            self.assertLessEqual(len(paths[path]), size)
            return paths[path]

        self.assertEqual(gate.verify_backup(get, NOW), gate.object_hash(paths[f"{prefix}/manifest.json"]))
        self.assertEqual(gate.backup_prefix(NOW.replace(hour=2))[0], "legacy-hub/2026-11-28")
        paths[f"{prefix}/caregiver.json"] = caregiver.replace(b"synthetic", b"tampered!")
        with self.assertRaisesRegex(gate.Refusal, "hash"):
            gate.verify_backup(get, NOW)
        manifest["timestamp"] = "2026-11-28T03:00:00Z"
        paths[f"{prefix}/manifest.json"] = gate.stable_json(manifest)
        with self.assertRaisesRegex(gate.Refusal, "Latest nightly"):
            gate.verify_backup(get, NOW)

    def test_migration_plan_is_exact_ordered_and_additive(self):
        sql = b"CREATE TABLE new_rows (id INTEGER PRIMARY KEY);\nALTER TABLE caregiver ADD COLUMN note TEXT;"
        first = {"name": "0022_add_rows.sql", "sha256": gate.object_hash(sql)}
        second = {"name": "0023_add_columns.sql", "sha256": gate.object_hash(sql)}
        with patch.object(gate.subprocess, "check_output", return_value=sql) as read:
            _, files = gate.migration_plan(SHA, json.dumps([first, second]))
            self.assertEqual(list(files), [first["name"], second["name"]])
            read.assert_any_call(["git", "show", f"{SHA}:schema/{first['name']}"])
            with self.assertRaisesRegex(gate.Refusal, "deterministic"):
                gate.migration_plan(SHA, json.dumps([second, first]))
            with self.assertRaisesRegex(gate.Refusal, "bytes differ"):
                gate.migration_plan(SHA, json.dumps([{**first, "sha256": "0" * 64}]))
        for invalid in (b"DROP TABLE caregiver;", b"CREATE TABLE a AS SELECT * FROM caregiver;",
                        b"ALTER TABLE caregiver ADD COLUMN x INT; DELETE FROM caregiver;",
                        b"CREATE TABLE a (i INT)"):
            with self.subTest(sql=invalid), self.assertRaises(gate.Refusal):
                gate.additive_sql(invalid)

    def test_production_missing_approval_reaches_no_backup_or_write(self):
        p = project()
        installed = {"latest_stage": {"status": "success"}, "id": DEPLOY}
        args = SimpleNamespace(target="production", sha=SHA, artifact=Mock(), receipt=Mock(),
                               stage_run="20", stage_receipt=None, test_run="21", test_receipt=None,
                               approval="22", migrations="[]")
        args.artifact.__truediv__ = Mock(return_value=Mock(is_file=Mock(return_value=True)))
        environment = {"LEGACY_CF_PAGES_PROJECT": "legacy-demo", "LEGACY_D1_ID": PROD,
                       "LEGACY_DEPLOY_ORIGIN": "https://legacy.example.org", "GITHUB_RUN_ID": "25"}
        with patch.dict("os.environ", environment), patch.multiple(gate, verified_artifact=Mock(return_value="a" * 64),
                reviewed_main=Mock(), cloudflare=Mock(return_value=p), branch_deployment=Mock(return_value=installed),
                verified_run=Mock(), verified_receipt=Mock(return_value={"deployment": DEPLOY}),
                deployment_by_id=Mock(return_value=installed), confirmed_deployment=Mock(return_value=DEPLOY),
                approval=Mock(side_effect=gate.Refusal("missing approval")), backup_from_r2=Mock(),
                apply_migrations=Mock(), wrangler=Mock()):
            with self.assertRaisesRegex(gate.Refusal, "missing approval"):
                gate.deploy(args)
            gate.backup_from_r2.assert_not_called()
            gate.apply_migrations.assert_not_called()
            gate.wrangler.assert_not_called()


if __name__ == "__main__":
    unittest.main()
