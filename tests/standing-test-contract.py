"""Offline only. The fake custodian never reads a provider or invokes a CLI."""
from copy import deepcopy
from datetime import datetime, timezone, timedelta
from email.message import Message
from io import BytesIO
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import governed_deploy as gate
import standing_test as trial
from standing_window import WindowChecks
from standing_solo import SoloChecks
from standing_in_place import InPlaceChecks
from standing_restore import RestoreChecks
from standing_serving import DB, TABLES, ServingChecks, config, digest, shared

TEST_ORIGIN = "https://customer-test.legacy-hub-5qo.pages.dev"
STAGING_ORIGIN = "https://staging.caregiversanctuary.org"
STAGING_ALIAS = "https://staging.legacy-hub-5qo.pages.dev"
PROJECT = "11111111-1111-4111-8111-111111111111"
START = trial.ROLLBACK_ID
OLD = "33333333-3333-4333-8333-333333333333"
NEW = "44444444-4444-4444-8444-444444444444"
RESTORED = "55555555-5555-4555-8555-555555555555"


def deployment(uid, sha, wall):
    return dict(config(wall), id=uid, project_id=PROJECT, aliases=[TEST_ORIGIN],
                fixture_access=wall, other_hosts_denied=True, environment="preview",
                latest_stage={"status": "success"},
                deployment_trigger={"metadata": {"branch": trial.BRANCH, "commit_hash": sha}})


def inventory():
    backup = {"database": DB, "verified": True, "export_sha256": "d"*64, "rows_digest": "e"*64,
              "original_count": 1, "verified_at": (datetime.now(timezone.utc)-timedelta(minutes=5)).isoformat()}
    return {"project": {"id": PROJECT, "name": gate.STANDING_TEST_PROJECT,
                        "subdomain": "legacy-hub-5qo.pages.dev", "domains": ["caregiversanctuary.org"], "source": None,
                        "production_branch": "main", "deployment_configs": {
                            "production": {"d1_databases": {"LEGACY_DB": {"id": trial.PRODUCTION_DB}}},
                            "preview": shared()}},
            "production_digest": "f"*64, "mail_restore_ready": True, "vaultwarden_item_authorized": True,
            "database": {"uuid": DB, "name": "legacy-schedule-411-qualification-db", "backup": backup,
                         "table_counts": dict.fromkeys(TABLES, 0), "preserved_count": 1, "preserved_digest": "e"*64, "original_wall_eligible": 0,
                         "total": 1, "eligible_fixtures": 0, "migration": None, "other_fixture_access": False},
            "complete": True, "locked_preview_ready": True, "access_enforced": True, "account": "a"*32,
            "deployments": [deployment(START, trial.ROLLBACK_SHA, False)]}


class StandingTest(SoloChecks, WindowChecks, InPlaceChecks, RestoreChecks, ServingChecks, unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.state = inventory()
        self.previous = START
        self.runner = Mock()
        self.runner.inspect.side_effect = lambda: deepcopy(self.state)
        self.runner.authorize.side_effect = lambda: dict(self.scope)
        self.runner.upload.side_effect = self.fake_upload
        self.setup_window()
        self.use("baseline")
        env = {"CLOUDFLARE_ACCOUNT_ID": "a"*32, "LEGACY_CF_PAGES_PROJECT": gate.STANDING_TEST_PROJECT,
               "LEGACY_D1_ID": DB, "LEGACY_DEPLOY_ORIGIN": TEST_ORIGIN}
        self.enterContext(patch.dict(os.environ, env, clear=True))
        for k in ("github", "cloudflare", "wrangler", "apply_migrations", "backup_from_r2", "reviewed_main"):
            self.enterContext(patch.object(gate, k, side_effect=AssertionError(k)))
        self.enterContext(patch.object(gate.subprocess, "run", side_effect=AssertionError("external call")))
        self.enterContext(patch.object(gate, "build_opener", side_effect=AssertionError("network")))

    def use(self, operation):
        now = datetime.now(timezone.utc)
        self.op = operation
        self.receipt = self.root / (operation + ".json")
        wall = operation in ("wall", "restore")
        self.bundle = self.root / ("wall" if wall else "base")
        sha = trial.WALL_SHA if wall else trial.ROLLBACK_SHA
        assets = self.bundle / "assets"
        if not assets.exists():
            assets.mkdir(parents=True)
            for f in ("_worker.js", "_routes.json", "profile.html", "index.html", "portal.html"):
                (assets / f).write_text(f + sha)
            (self.bundle / "release.json").write_bytes(gate.stable_json(
                {"sha": sha, "assets": gate.artifact_hashes(assets)}))
        self.state["upload_config"] = config(wall, restore=operation == "restore") if operation != "baseline" else None
        self.base = self.root / "baseline.json"
        db = self.state["database"]
        proof = gate.object_hash(gate.stable_json(db["backup"]))
        if operation == "wall":
            db.update(wall_primary_staff_respite_enabled=True, total=3, eligible_fixtures=2, distinct_approved_pair=True, wall_sessions_clear=True,
                      migration={"database": DB, "additive_only": True, "backup_digest": proof,
                                 "schema_sha256": gate.object_hash(trial.SCHEMA.read_bytes()),
                                 "applied_at": now.isoformat()})
        self.scope = {"operation": operation, "preview_strategy": "locked-restore", "restore_mail": True,
                      "preview_digest": digest(self.state["project"]["deployment_configs"]["preview"]),
                      "upload_digest": digest(self.state["upload_config"]) if operation != "baseline" else None,
                      "backup_digest": proof, "production_digest": "f"*64, "target": trial.TARGET, "project": gate.STANDING_TEST_PROJECT,
                      "account": "a"*32, "project_id": PROJECT, "database": DB, "environment": "preview",
                      "origin": TEST_ORIGIN, "sha": sha, "branch": trial.BRANCH, "previous": self.previous,
                      "valid_from": (now - timedelta(minutes=1)).isoformat(),
                      "valid_until": (now + timedelta(minutes=30)).isoformat(),
                      "artifact": gate.verified_artifact(self.bundle, sha),
                      "baseline_digest": gate.object_hash(self.base.read_bytes()) if operation != "baseline" else None}

    def fake_upload(self, argv, cwd, *, deployment_digest):
        self.assertTrue(self.locked)
        self.assertEqual(deployment_digest, digest(self.state["project"]["deployment_configs"]["preview"]))
        self.assertEqual(argv, ["pages", "deploy", "assets", "--project-name", "legacy-hub",
                                "--branch", "customer-test", "--commit-hash", self.scope["sha"],
                                "--commit-dirty=false", "--no-bundle"])
        self.assertEqual(gate.verified_artifact(Path(cwd), self.scope["sha"]), self.scope["artifact"])
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "pending")
        records = self.state["deployments"]
        self.previous = {"solo": NEW, "wall": NEW, "restore": OLD, "rollback": RESTORED}[self.op]
        for row in records:
            if TEST_ORIGIN in row["aliases"]:
                row["aliases"] = []
                row["fixture_access"] = False
        row = deployment(self.previous, self.scope["sha"], self.op in ("wall", "restore", "solo"))
        row.update(deepcopy(self.state["project"]["deployment_configs"]["preview"]))
        records.append(row)
        return self.previous

    def invoke(self, *extra, smoke=None, runner=True):
        args = ["deploy-script", "standing-test", self.op, str(self.bundle), str(self.receipt)]
        if self.op != "baseline":
            args += ["--baseline", str(self.base)]
        if self.op == "restore":
            args += ["--rehearsal", str(self.root / "wall.json")]
        with patch.object(sys, "argv", args + list(extra)), patch.object(
                gate, "test_access", return_value=("mock", "sample")) as access, patch.object(
                gate, "smoke", side_effect=smoke) as check:
            gate.main(custodian=self.runner if runner else None)
        if "--plan" in extra:
            access.assert_not_called()
        else:
            access.assert_called_once()
            self.assertEqual(check.call_count, 2 if self.op in ("wall", "restore", "solo") else 1)
            check.assert_called_with(TEST_ORIGIN, access=("mock", "sample"))
        return json.loads(self.receipt.read_bytes())

    def test_pin_wall_then_reinstall_exact_rollback(self):
        for op, uid, prior in [("baseline", START, START), ("wall", NEW, START), ("rollback", RESTORED, NEW)]:
            self.use(op)
            receipt = self.invoke()
            self.assertEqual(receipt["status"], "verified")
            self.assertEqual(receipt["wall"], op == "wall")
            self.assertEqual(receipt["deployment"], uid)
            self.assertEqual(receipt["previous"], prior)
            self.assertEqual(receipt["rollback"], START)
            self.assertNotIn("run_id", receipt)
            self.assertNotIn("sample", str(receipt))
            for target in ("test", "production"):
                with self.assertRaises(gate.Refusal):
                    gate.verified_receipt(self.receipt, target, receipt["sha"], receipt["artifact"], None)
            altered = dict(receipt, target="test", run_id="123")
            path = self.root / "relabelled.json"
            path.write_bytes(gate.stable_json(altered))
            with self.assertRaises(gate.Refusal):
                gate.verified_receipt(path, "test", receipt["sha"], receipt["artifact"], "123")
        self.assertEqual(self.runner.upload.call_count, 2)

    def test_plan_never_uses_launcher_and_is_not_evidence(self):
        with self.assertRaisesRegex(SystemExit, "launcher"):
            self.invoke(runner=False)
        snapshot = self.root / "input.json"
        snapshot.write_bytes(gate.stable_json({"scope": self.scope, "state": self.state}))
        self.assertEqual(self.invoke("--plan", str(snapshot))["status"], "plan")
        self.assertFalse(self.runner.mock_calls)
        self.previous = START
        self.use("wall")
        with self.assertRaisesRegex(SystemExit, "baseline"):
            self.invoke()
        self.runner.upload.assert_not_called()

    def test_reject_bad_scope_history_or_binding_before_upload(self):
        for key, value in (("operation", "production"), ("target", "production"), ("environment", "production"),
                           ("branch", "main"), ("project", "legacy-hub-customer-test"), ("origin", gate.PRODUCTION_ORIGIN),
                           ("origin", "https://dev.legacy-hub-5qo.pages.dev"), ("account", "b"*32),
                           ("origin", TEST_ORIGIN + "/"), ("project_id", OLD), ("previous", OLD),
                           ("database", NEW), ("artifact", "0"*64), ("sha", "0"*40),
                           ("valid_until", "2000-01-01T00:00:00Z")):
            with self.subTest(key=key), patch.dict(self.scope, {key: value}), self.assertRaises(SystemExit):
                self.invoke()
        p = self.state["project"]
        cfg = p["deployment_configs"]
        for obj, key, value in [(self.state, "complete", False), (self.state, "access_enforced", False),
                               (self.state, "deployments", None), (p, "production_branch", "customer-test"),
                               (p, "source", {}), (p, "name", "other"), (p, "subdomain", "other.pages.dev"),
                               (self.state["database"], "original_wall_eligible", 1),
                               (self.state["database"], "other_fixture_access", None),
                               (self.state["database"], "uuid", OLD), (cfg, "preview", config(True)),
                               (cfg["production"], "d1_databases", config(False)["d1_databases"]),
                               (cfg["preview"]["d1_databases"], "OTHER", {"id": NEW}),
                               (cfg["preview"]["env_vars"], "EMAIL_API_KEY", None),
                               (self.state, "production_digest", "0"*64),
                               (cfg["preview"]["env_vars"], trial.WALL, {"value": "1"})]:
            with self.subTest(key=key), patch.dict(obj, {key: value}), self.assertRaises(SystemExit):
                self.invoke()
        self.runner.upload.assert_not_called()

    def test_launcher_cannot_select_production(self):
        argv = ["deploy-script", "deploy", "production", "1"*40, str(self.bundle), str(self.receipt)]
        with patch.object(sys, "argv", argv), patch.object(gate, "deploy") as release, self.assertRaisesRegex(
                SystemExit, "launcher"):
            gate.main(custodian=self.runner)
        release.assert_not_called()

    def test_scope_change_stops_before_upload(self):
        self.runner.authorize.side_effect = [self.scope, dict(self.scope, project_id=OLD)]
        with self.assertRaisesRegex(SystemExit, "changed"):
            self.invoke()
        self.runner.upload.assert_not_called()
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "pending")

    def test_receipt_must_be_new_and_outside_bundle(self):
        self.receipt.write_bytes(b"preserve")
        with self.assertRaises(SystemExit):
            self.invoke()
        self.assertEqual(self.receipt.read_bytes(), b"preserve")
        self.receipt = self.bundle / "unexpected.json"
        with self.assertRaises(SystemExit):
            self.invoke()
        self.runner.upload.assert_not_called()

    def test_preflight_drift_and_changed_sealed_bytes(self):
        moved = deepcopy(self.state)
        moved["complete"] = False
        self.runner.inspect.side_effect = [self.state, moved]
        with self.assertRaises(SystemExit):
            self.invoke()
        self.receipt = self.root / "retry.json"
        (self.bundle / "assets/index.html").write_text("changed")
        with self.assertRaises(SystemExit):
            self.invoke()
        self.runner.upload.assert_not_called()

    def test_failed_smoke_cannot_be_used_as_verified_baseline(self):
        with self.assertRaises(SystemExit):
            self.invoke(smoke=gate.Refusal("failed"))
        self.assertEqual(json.loads(self.base.read_bytes())["status"], "pending")
        self.use("wall")
        with self.assertRaises(SystemExit):
            self.invoke()
        self.runner.upload.assert_not_called()

    def test_rollback_unavailable_or_prior_alias_changed(self):
        self.invoke()
        self.use("wall")
        for field, value in (("aliases", []), ("environment", "production"),
                             ("env_vars", config(True)["env_vars"]), ("id", NEW),
                             ("latest_stage", {"status": "failure"})):
            with self.subTest(field=field), patch.dict(self.state["deployments"][0], {field: value}), self.assertRaises(SystemExit):
                self.invoke()
        self.base.write_bytes(self.base.read_bytes() + b" ")
        with self.assertRaises(SystemExit):
            self.invoke()
        self.runner.upload.assert_not_called()

    def test_baseline_requires_full_id_source_and_never_uploads(self):
        prior = self.state["deployments"][0]
        wrong = START[:8] + OLD[8:]
        with patch.dict(self.scope, {"previous": wrong}), patch.dict(prior, {"id": wrong}), self.assertRaises(SystemExit):
            self.invoke()
        with patch.dict(prior["deployment_trigger"]["metadata"], {"commit_hash": "9"*40}), self.assertRaises(SystemExit):
            self.invoke()
        self.assertEqual(self.invoke()["deployment"], START)
        self.runner.upload.assert_not_called()

    def test_rollback_rejects_different_bytes_and_mismatched_deployment(self):
        self.invoke()
        self.use("wall")
        self.invoke()
        self.use("rollback")
        with patch.dict(self.scope, {"artifact": "0"*64}), self.assertRaisesRegex(SystemExit, "original sealed"):
            self.invoke()
        self.state["deployments"][0]["deployment_trigger"]["metadata"]["commit_hash"] = "9"*40
        with self.assertRaisesRegex(SystemExit, "Rollback copy"):
            self.invoke()
        self.assertEqual(self.runner.upload.call_count, 1)

    def test_baseline_receipt_changed_during_either_smoke(self):
        self.invoke()
        self.use("wall")
        original = self.base.read_bytes()
        for change_at in (1, 2):
            calls = []
            def mutate(*args, **kwargs):
                calls.append(1)
                if len(calls) == change_at:
                    self.base.write_bytes(original + b" ")
            with self.subTest(change_at=change_at), self.assertRaisesRegex(SystemExit, "baseline"):
                self.invoke(smoke=mutate)
            self.assertEqual(self.runner.upload.call_count, change_at - 1)
            self.base.write_bytes(original)
            self.receipt = self.root / "second.json"

    def test_installed_date_must_match(self):
        def drift(*args, **kwargs):
            self.state["deployments"][-1]["compatibility_date"] = "2025-01-01"
        with self.assertRaises(SystemExit):
            self.invoke(smoke=drift)

    def test_rollback_refuses_retained_wall_with_fixture_access(self):
        self.invoke()
        self.use("wall")
        self.invoke()
        self.use("rollback")
        def drift(*args, **kwargs):
            self.state["deployments"][-2]["fixture_access"] = True
        with self.assertRaises(SystemExit):
            self.invoke(smoke=drift)

    def test_post_install_drift_never_verified(self):
        def drift(*args, **kwargs):
            self.state["deployments"][-1]["env_vars"]["EMAIL_API_KEY"] = {}
        with self.assertRaises(SystemExit):
            self.invoke(smoke=drift)
        self.assertEqual(json.loads(self.base.read_bytes())["status"], "pending")
        self.runner.upload.assert_not_called()

    def test_standing_credentials_only_from_bounded_private_pipe(self):
        with patch.dict(os.environ, {}, clear=True), self.assertRaises(gate.Refusal):
            gate.test_access()
        with tempfile.TemporaryFile() as f, patch.dict(os.environ, {"LEGACY_TEST_ACCESS_FD":str(f.fileno())}):
            with self.assertRaises(gate.Refusal):
                gate.test_access()
        for value in (b'', b'bad', b'{"client_id":"mock","client_secret":"' + b'a' * 1025 + b'"}', b'{"client_id":"mock"}',
                      b'{"client_id":"mock","client_secret":"bad\\nheader"}',
                      b'{"client_id":"mock","client_secret":"sample"}'):
            r, w = os.pipe()
            with os.fdopen(w, 'wb') as writer:
                writer.write(value)
            with patch.dict(os.environ, {"LEGACY_TEST_ACCESS_FD":str(r)}):
                if b'sample' in value:
                    self.assertEqual(gate.test_access(), ("mock", "sample"))
                else:
                    with self.assertRaisesRegex(gate.Refusal, "^Missing or invalid TEST Access input$"):
                        gate.test_access()

    def test_standing_smoke_requires_app_content_and_never_forwards_credentials(self):
        routes = ["/", "/portal", "/profile", "/api/events"]
        pair = ("mock", "sample")
        def read(request, timeout):
            url = request.full_url
            seen.append(url)
            self.assertTrue(url.startswith(TEST_ORIGIN + "/"))
            self.assertEqual(request.get_header("Cf-access-client-id"), "mock")
            self.assertEqual(request.get_header("Cf-access-client-secret"), "sample")
            route = url[len(TEST_ORIGIN):]
            if case == "denied":
                raise HTTPError(url, 403, "denied", {}, BytesIO())
            if route == "/portal" and redirect:
                raise HTTPError(url, 302, "redirect", {"Location":redirect}, BytesIO())
            api = route == "/api/events"
            if api:
                body = b'{"ok":true,"events":[]}' if case != "bad api" else b'{"ok":false}'
            else:
                name = route.strip("/") or "index"
                body = (Path(gate.__file__).parents[1] / (name + ".html")).read_bytes()
                if case == "login":
                    body = b"<title>Sign in</title>"
            result = BytesIO(body)
            result.status = 200
            result.headers = Message()
            result.headers["Content-Type"] = "application/json" if api else "text/html"
            return result
        env = {"LEGACY_DEPLOY_ORIGIN":TEST_ORIGIN, "LEGACY_CF_PAGES_PROJECT":gate.STANDING_TEST_PROJECT}
        with patch.dict(os.environ, env), patch.object(gate, "build_opener", return_value=Mock(open=read)):
            for case, redirect in [("login", ""), ("bad api", ""), ("denied", ""),
                                   ("external", "https://login.invalid/"),
                                   ("external", "//other.invalid/portal/"), ("pass", "/portal/"), ("pass", "")]:
                seen = []
                if case != "pass":
                    with self.assertRaises(gate.Refusal):
                        gate.smoke(TEST_ORIGIN, access=pair)
                    if redirect:
                        self.assertEqual(len(seen), 2)
                else:
                    gate.smoke(TEST_ORIGIN, access=pair)
                    self.assertEqual(seen, [TEST_ORIGIN + r for r in routes[:2] + ([redirect] if redirect else []) + routes[2:]])
            for site, alias in [(TEST_ORIGIN, STAGING_ALIAS), (STAGING_ORIGIN, None),
                                ("https://customer-test.other.pages.dev", None), (gate.PRODUCTION_ORIGIN, None)]:
                seen = []
                with self.assertRaises(gate.Refusal):
                    gate.smoke(site, alias, access=pair)
                self.assertEqual(seen, [])


if __name__ == "__main__":
    unittest.main()
