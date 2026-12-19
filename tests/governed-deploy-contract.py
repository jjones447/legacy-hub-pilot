"""Provider-free contract tests for the Legacy Pages release pipeline."""
from datetime import datetime, timezone
from email.message import Message
from io import BytesIO
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import governed_deploy as gate

SHA = "1" * 40
OTHER = "2" * 40
PULL_HEAD = "3" * 40
PREVIEW = "11111111-1111-4111-8111-111111111111"
PROD = "22222222-2222-4222-8222-222222222222"
DEPLOY = "33333333-3333-4333-8333-333333333333"
NEXT_DEPLOY = "44444444-4444-4444-8444-444444444444"
STAGING_ALIAS = "https://staging.legacy-hub-5qo.pages.dev"
STAGING_ORIGIN = "https://staging.caregiversanctuary.org"
PRODUCTION_ORIGIN = "https://caregiversanctuary.org"
STAMP = "2026-11-29T03:01:00Z"
REPO = "some-org/some-project"
NOW = datetime(2026, 11, 29, 14, tzinfo=timezone.utc)


def project():
    def config(database, environment):
        return {"d1_databases": {"LEGACY_DB": {"id": database}}, "compatibility_date": "2026-07-01",
                "env_vars": {"ENVIRONMENT": {"value": environment}}}
    return {"source": None, "subdomain": "legacy-demo.pages.dev", "production_branch": "main",
            "id": "legacy-pages-id", "name": "legacy-demo",
            "domains": ["caregiversanctuary.org", "staging.caregiversanctuary.org"],
            "deployment_configs": {"preview": config(PREVIEW, "preview"), "production": config(PROD, "production")}}


def merged_pull():
    return {"number": 7, "merged_at": "2026-11-29T04:00:00Z", "merge_commit_sha": SHA,
            "user": {"id": 10}, "head": {"sha": PULL_HEAD},
            "base": {"ref": "main", "repo": {"full_name": REPO}}}


def review(**overrides):
    return {"commit_id": PULL_HEAD, "submitted_at": STAMP, "state": "APPROVED",
            "author_association": "COLLABORATOR", "user": {"id": 20, "login": "reviewer", "type": "User"},
            **overrides}


class ReleaseContract(unittest.TestCase):
    def test_customer_test_qa_flag_is_refused_in_production_config_and_deployment(self):
        for flag in ("PORTAL_CUSTOMER_TEST_QA_ENABLED", "NEWSLETTER_CUSTOMER_TEST_QA_ENABLED",
                     "NEWSLETTER_CUSTOMER_TEST_QA_STAFF_EMAIL"):
            with self.subTest(flag=flag):
                record = project()
                record["deployment_configs"]["preview"]["env_vars"][flag] = {"value": "1"}
                self.assertEqual(("main", "production"), gate.provider_binding(record, "production", PROD, PRODUCTION_ORIGIN))
                record["deployment_configs"]["production"]["env_vars"][flag] = {"value": "0"}
                with self.assertRaisesRegex(gate.Refusal, "QA authentication settings must be absent"):
                    gate.provider_binding(record, "production", PROD, PRODUCTION_ORIGIN)
                installed = {"id": DEPLOY, "environment": "production", "latest_stage": {"status": "success"},
                             "deployment_trigger": {"metadata": {"commit_hash": SHA, "branch": "main"}},
                             "d1_databases": {"LEGACY_DB": {"id": PROD}}, "env_vars": {flag: {"value": "1"}}}
                with self.assertRaisesRegex(gate.Refusal, "QA authentication settings must be absent"):
                    gate.confirmed_deployment(installed, SHA, "main", "production", PROD)

    def test_exact_main_ci_and_merged_pull(self):
        checks = [{"name": name, "head_sha": SHA, "app": {"slug": "github-actions"},
                   "status": "completed", "conclusion": "success"} for name in gate.CHECKS]
        pull = merged_pull()
        evidence = {"git/ref/heads/main": {"object": {"sha": SHA}}, f"commits/{SHA}/pulls?per_page=100": [pull],
                    "pulls/7/reviews?per_page=100&page=1": [review()],
                    "collaborators/reviewer/permission": {"permission": "write", "user": {"id": 20}},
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

    def test_merge_approval_must_be_current_independent_premerge_and_write_authorized(self):
        evidence = {"collaborators/reviewer/permission": {"permission": "write", "user": {"id": 20}}}
        path = "pulls/7/reviews?per_page=100&page=1"
        refused = {
            "missing": [],
            "comment only": [review(state="COMMENTED")],
            "old head": [review(commit_id=OTHER)],
            "post-merge": [review(submitted_at="2026-11-29T05:00:00Z")],
            "dismissed": [review(state="DISMISSED")],
            "superseded": [review(), review(commit_id=OTHER)],
            "self approval": [review(user={"id": 10, "login": "author", "type": "User"})],
            "bot approval": [review(user={"id": 20, "login": "reviewer", "type": "Bot"})],
        }
        with patch.object(gate, "github", side_effect=evidence.__getitem__):
            for scenario, reviews in refused.items():
                with self.subTest(scenario=scenario):
                    evidence[path] = reviews
                    with self.assertRaisesRegex(gate.Refusal, "effective pre-merge approval"):
                        gate.require_pull_approval(merged_pull())
            evidence[path] = [review(), review(state="COMMENTED")]
            gate.require_pull_approval(merged_pull())
            evidence["collaborators/reviewer/permission"]["permission"] = "read"
            with self.assertRaisesRegex(gate.Refusal, "effective pre-merge approval"):
                gate.require_pull_approval(merged_pull())

    def test_later_authorized_changes_request_on_next_page_blocks_approval(self):
        blocker = review(state="CHANGES_REQUESTED", user={"id": 30, "login": "blocker", "type": "User"})
        evidence = {
            "pulls/7/reviews?per_page=100&page=1": [review()] + [review(state="COMMENTED")] * 99,
            "pulls/7/reviews?per_page=100&page=2": [blocker],
            "collaborators/reviewer/permission": {"permission": "admin", "user": {"id": 20}},
            "collaborators/blocker/permission": {"permission": "write", "user": {"id": 30}},
        }
        with patch.object(gate, "github", side_effect=evidence.__getitem__):
            with self.assertRaisesRegex(gate.Refusal, "outstanding request for changes"):
                gate.require_pull_approval(merged_pull())
            evidence["pulls/7/reviews?per_page=100&page=2"] = [{**blocker, "state": "DISMISSED"}]
            gate.require_pull_approval(merged_pull())

    def test_operator_allowlisted_bot_can_supply_independent_exact_head_approval(self):
        bot = {"id": 360093038, "login": "pc2-gemini-gui-5[bot]", "type": "Bot"}
        allowed = [[bot["id"], bot["login"]]]
        bot_review = review(user=bot, author_association="NONE")
        scenarios = [
            ("not allowlisted", [], bot_review),
            ("different ID", allowed, {**bot_review, "user": {**bot, "id": 99}}),
            ("same ID different login", allowed, {**bot_review, "user": {**bot, "login": "other[bot]"}}),
            ("stale head", allowed, {**bot_review, "commit_id": OTHER}),
            ("post-merge", allowed, {**bot_review, "submitted_at": "2026-11-29T05:00:00Z"}),
            ("dismissed", allowed, {**bot_review, "state": "DISMISSED"}),
            ("comment only", allowed, {**bot_review, "state": "COMMENTED"}),
        ]
        for scenario, entries, opinion in scenarios:
            with self.subTest(scenario=scenario), patch.dict("os.environ", {"LEGACY_SOURCE_REVIEW_BOTS": json.dumps(entries)}), patch.object(
                gate, "github", return_value=[opinion],
            ):
                with self.assertRaisesRegex(gate.Refusal, "effective pre-merge approval"):
                    gate.require_pull_approval(merged_pull())
        with patch.dict("os.environ", {"LEGACY_SOURCE_REVIEW_BOTS": json.dumps(allowed)}), patch.object(
            gate, "github", return_value=[bot_review],
        ) as github:
            gate.require_pull_approval(merged_pull())
            github.assert_called_once_with("pulls/7/reviews?per_page=100&page=1")
            with self.assertRaisesRegex(gate.Refusal, "effective pre-merge approval"):
                gate.require_pull_approval({**merged_pull(), "user": bot})
        with patch.dict("os.environ", {"LEGACY_SOURCE_REVIEW_BOTS": json.dumps(allowed * 2)}):
            with self.assertRaisesRegex(gate.Refusal, "repeated source reviewer"):
                gate.require_pull_approval(merged_pull())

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
        self.assertEqual(("staging", "preview"), gate.provider_binding(p, "staging", PREVIEW, STAGING_ORIGIN))
        self.assertEqual(("customer-test", "preview"), gate.provider_binding(p, "test", PREVIEW,
                                                                            "https://customer-test.legacy-demo.pages.dev"))
        self.assertEqual(("main", "production"), gate.provider_binding(p, "production", PROD, PRODUCTION_ORIGIN))
        for target, db, origin in [("production", PREVIEW, PRODUCTION_ORIGIN),
                                   ("test", PREVIEW, "https://staging.legacy-demo.pages.dev"),
                                   ("staging", PREVIEW, "https://attacker.example.org")]:
            with self.subTest(target=target), self.assertRaises(gate.Refusal):
                gate.provider_binding(p, target, db, origin)
        p["deployment_configs"]["preview"]["d1_databases"]["LEGACY_DB"]["id"] = PROD
        with self.assertRaisesRegex(gate.Refusal, "distinct"):
            gate.provider_binding(p, "production", PROD, PRODUCTION_ORIGIN)

    def test_real_staging_origin_requires_active_custom_domain_and_proxied_exact_branch(self):
        host = "staging.caregiversanctuary.org"
        zone = "a" * 32
        record_id = "b" * 32
        p = {**project(), "subdomain": "legacy-hub-5qo.pages.dev",
             "domains": ["caregiversanctuary.org", host]}
        self.assertEqual(gate.provider_binding(p, "staging", PREVIEW, STAGING_ORIGIN), ("staging", "preview"))
        record = {"id": record_id, "type": "CNAME", "name": host, "proxied": True,
                  "content": "staging.legacy-hub-5qo.pages.dev"}
        path = "pages/projects/legacy-hub"
        with patch.dict("os.environ", {"LEGACY_CF_DNS_ZONE_ID": zone, "LEGACY_CF_DNS_RECORD_ID": record_id}), patch.object(
            gate, "cloudflare", return_value={"name": host, "status": "active"},
        ) as pages, patch.object(gate, "cloudflare_result", return_value=record) as dns:
            self.assertEqual(gate.verified_staging_alias(path, p, STAGING_ORIGIN), STAGING_ALIAS)
            pages.assert_called_once_with(f"{path}/domains/{host}")
            dns.assert_called_once_with(f"zones/{zone}/dns_records/{record_id}", "LEGACY_CF_DNS_READ_TOKEN")
            for invalid in ({**record, "content": "legacy-hub-5qo.pages.dev"},
                            {**record, "content": "customer-test.legacy-hub-5qo.pages.dev"},
                            {**record, "proxied": False}):
                with self.subTest(record=invalid), self.assertRaisesRegex(gate.Refusal, "exact preview branch"):
                    dns.return_value = invalid
                    gate.verified_staging_alias(path, p, STAGING_ORIGIN)
            pages.return_value = {"name": host, "status": "pending"}
            with self.assertRaisesRegex(gate.Refusal, "not active"):
                gate.verified_staging_alias(path, p, STAGING_ORIGIN)

    def test_staging_smoke_accepts_only_real_alias_to_exact_canonical_route(self):
        def response(body, status, **headers):
            result = BytesIO(body)
            result.status = status
            result.headers = Message()
            for name, value in headers.items():
                result.headers[name.replace("_", "-")] = value
            return result

        requested = []
        redirect_origin = STAGING_ORIGIN

        def open_url(request, timeout):
            url = request.full_url
            requested.append(url)
            if url.startswith(STAGING_ALIAS):
                target = redirect_origin + url.removeprefix(STAGING_ALIAS)
                redirect = response(b"", 308, Location=target)
                raise HTTPError(url, redirect.status, "redirect", redirect.headers, redirect)
            if url.endswith("/api/events"):
                return response(b"[]", 200, Content_Type="application/json")
            return response(b"html", 200, Content_Type="text/html")

        with patch.object(gate, "build_opener", return_value=Mock(open=open_url)):
            gate.smoke(STAGING_ORIGIN, STAGING_ALIAS)
            self.assertEqual(requested, [STAGING_ALIAS + "/", STAGING_ORIGIN + "/",
                                         STAGING_ALIAS + "/portal", STAGING_ORIGIN + "/portal",
                                         STAGING_ALIAS + "/profile", STAGING_ORIGIN + "/profile",
                                         STAGING_ORIGIN + "/api/events"])
            for wrong in ("https://caregiversanctuary.org", "https://unrelated.example.org",
                          "http://staging.caregiversanctuary.org", STAGING_ORIGIN + ":443"):
                with self.subTest(redirect=wrong), self.assertRaisesRegex(gate.Refusal, "Unexpected canonical staging redirect"):
                    requested.clear()
                    redirect_origin = wrong
                    gate.smoke(STAGING_ORIGIN, STAGING_ALIAS)
                self.assertEqual(requested, [STAGING_ALIAS + "/"])

    def test_staging_requires_verified_origin_before_upload_and_same_deployment_after_smoke(self):
        p = {**project(), "subdomain": "legacy-hub-5qo.pages.dev", "domains": ["staging.caregiversanctuary.org"]}
        environment = {"LEGACY_CF_PAGES_PROJECT": "legacy-demo", "LEGACY_D1_ID": PREVIEW,
                       "LEGACY_DEPLOY_ORIGIN": STAGING_ORIGIN, "GITHUB_RUN_ID": "25"}
        installed = {"id": NEXT_DEPLOY, "environment": "preview", "latest_stage": {"status": "success"},
                     "deployment_trigger": {"metadata": {"commit_hash": SHA, "branch": "staging"}},
                     "d1_databases": {"LEGACY_DB": {"id": PREVIEW}}}
        rollback = {**installed, "id": DEPLOY}
        for scenario in ("bad DNS", "alias drift", "stable"):
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / "assets").mkdir()
                (root / "assets/profile.html").write_text("<h1>Profile</h1>")
                args = SimpleNamespace(target="staging", sha=SHA, artifact=root, receipt=root / "receipt.json")
                origin_check = Mock(return_value=STAGING_ALIAS)
                if scenario == "bad DNS":
                    origin_check.side_effect = gate.Refusal("Bad staging DNS")
                alias_reads = [rollback, installed, rollback if scenario == "alias drift" else installed]
                with patch.dict("os.environ", environment), patch.multiple(
                    gate, verified_artifact=Mock(return_value="a" * 64), reviewed_main=Mock(), on_main=Mock(),
                    cloudflare=Mock(return_value=p), branch_deployment=Mock(side_effect=alias_reads), recheck_target=Mock(),
                    verified_staging_alias=origin_check, wrangler=Mock(), smoke=Mock(),
                ):
                    if scenario == "bad DNS":
                        with self.assertRaisesRegex(gate.Refusal, "Bad staging DNS"):
                            gate.deploy(args)
                        gate.wrangler.assert_not_called()
                        gate.smoke.assert_not_called()
                        continue
                    if scenario == "alias drift":
                        with self.assertRaisesRegex(gate.Refusal, "Staging deployment changed"):
                            gate.deploy(args)
                    else:
                        with patch("builtins.print"):
                            gate.deploy(args)
                    gate.smoke.assert_called_once_with(STAGING_ORIGIN, STAGING_ALIAS)
                    receipt = json.loads(args.receipt.read_bytes())
                    self.assertEqual(receipt["deployment"], NEXT_DEPLOY)
                    self.assertEqual(receipt["origin"], STAGING_ORIGIN)
                    self.assertEqual(receipt["staging_alias"], STAGING_ALIAS)
                    self.assertEqual("verified_at" in receipt, scenario == "stable")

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
            with patch.dict(approval, {"user": {"type": "Bot", "login": "customer"}}), self.assertRaises(gate.Refusal):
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
                       "LEGACY_DEPLOY_ORIGIN": PRODUCTION_ORIGIN, "GITHUB_RUN_ID": "25"}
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

    def test_registered_staging_origin_is_refused_before_production_migration_or_upload(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "assets").mkdir()
            (root / "assets/profile.html").write_text("<h1>Profile</h1>")
            args = SimpleNamespace(target="production", sha=SHA, artifact=root, receipt=root / "receipt.json")
            environment = {"LEGACY_CF_PAGES_PROJECT": "legacy-demo", "LEGACY_D1_ID": PROD,
                           "LEGACY_DEPLOY_ORIGIN": STAGING_ORIGIN}
            with patch.dict("os.environ", environment), patch.multiple(
                gate, verified_artifact=Mock(return_value="a" * 64), reviewed_main=Mock(),
                cloudflare=Mock(return_value=project()), branch_deployment=Mock(), backup_from_r2=Mock(),
                apply_migrations=Mock(), wrangler=Mock(), smoke=Mock(),
            ):
                with self.assertRaisesRegex(gate.Refusal, "Production smoke origin must match the canonical site"):
                    gate.deploy(args)
                gate.branch_deployment.assert_not_called()
                gate.backup_from_r2.assert_not_called()
                gate.apply_migrations.assert_not_called()
                gate.wrangler.assert_not_called()
                gate.smoke.assert_not_called()
                self.assertFalse(args.receipt.exists())

    def test_production_rechecks_rollback_and_binding_before_each_mutation(self):
        def deployment(deployment_id, branch, environment, database):
            return {"id": deployment_id, "environment": environment, "latest_stage": {"status": "success"},
                    "deployment_trigger": {"metadata": {"commit_hash": SHA, "branch": branch}},
                    "d1_databases": {"LEGACY_DB": {"id": database}}}

        rollback = deployment(DEPLOY, "main", "production", PROD)
        test = deployment(DEPLOY, "customer-test", "preview", PREVIEW)
        stage = deployment(DEPLOY, "staging", "preview", PREVIEW)
        environment = {"LEGACY_CF_PAGES_PROJECT": "legacy-demo", "LEGACY_D1_ID": PROD,
                       "LEGACY_DEPLOY_ORIGIN": PRODUCTION_ORIGIN, "GITHUB_RUN_ID": "25",
                       "LEGACY_D1_NAME": "legacy-prod"}
        cases = {
            "prior ID drifts before migration": ("alias", 2, []),
            "prior binding drifts before migration": ("rollback binding", 2, []),
            "project binding drifts before migration": ("project binding", 2, []),
            "prior ID drifts after migration": ("alias", 3, ["migrations"]),
            "project binding drifts after migration": ("project binding", 3, ["migrations"]),
            "stable": (None, None, ["migrations", "upload"]),
        }
        for scenario, (drift, read_at, expected_writes) in cases.items():
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / "assets").mkdir()
                (root / "assets/profile.html").write_text("<h1>Profile</h1>")
                args = SimpleNamespace(target="production", sha=SHA, artifact=root, receipt=root / "receipt.json",
                                       stage_run="20", stage_receipt=None, test_run="21", test_receipt=None,
                                       approval="22", migrations="[]")
                mutations = []
                project_reads = 0
                production_reads = 0

                def provider(path, token=None):
                    nonlocal project_reads
                    if path.endswith("/bookmark"):
                        return {"bookmark": "synthetic"}
                    if path.startswith("d1/database/"):
                        return {"uuid": PROD, "name": "legacy-prod"}
                    project_reads += 1
                    result = project()
                    if drift == "project binding" and project_reads == read_at:
                        result["deployment_configs"]["production"]["d1_databases"]["LEGACY_DB"]["id"] = PREVIEW
                    return result

                def alias(path, target, snapshot=None):
                    nonlocal production_reads
                    if target == "test":
                        return test
                    production_reads += 1
                    if production_reads == read_at and drift == "alias":
                        return {**rollback, "id": NEXT_DEPLOY}
                    if production_reads == read_at and drift == "rollback binding":
                        return deployment(DEPLOY, "main", "production", PREVIEW)
                    if mutations == ["migrations", "upload"]:
                        return deployment(NEXT_DEPLOY, "main", "production", PROD)
                    return rollback

                with patch.dict("os.environ", environment), patch.multiple(
                    gate, verified_artifact=Mock(return_value="a" * 64), reviewed_main=Mock(),
                    cloudflare=Mock(side_effect=provider), branch_deployment=Mock(side_effect=alias),
                    verified_run=Mock(), verified_receipt=Mock(return_value={"deployment": DEPLOY}),
                    deployment_by_id=Mock(return_value=stage), approval=Mock(), backup_from_r2=Mock(return_value="b" * 64),
                    migration_plan=Mock(return_value=([], {"0022_add_note.sql": b"synthetic"})),
                    apply_migrations=Mock(side_effect=lambda *_: mutations.append("migrations")),
                    wrangler=Mock(side_effect=lambda *_: mutations.append("upload")), smoke=Mock(),
                ):
                    if drift:
                        with self.assertRaisesRegex(gate.Refusal, "changed during preflight"):
                            gate.deploy(args)
                    else:
                        with patch("builtins.print"):
                            gate.deploy(args)
                        self.assertEqual(json.loads(args.receipt.read_bytes())["deployment"], NEXT_DEPLOY)
                    self.assertEqual(mutations, expected_writes)


if __name__ == "__main__":
    unittest.main()
