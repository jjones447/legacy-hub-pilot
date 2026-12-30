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

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import governed_deploy as gate
import standing_test as trial

TEST_ORIGIN = "https://customer-test.synthetic-qa.pages.dev"
STAGING_ORIGIN = "https://staging.caregiversanctuary.org"
STAGING_ALIAS = "https://staging.legacy-hub-5qo.pages.dev"
PROJECT = "11111111-1111-4111-8111-111111111111"
DB = "22222222-2222-4222-8222-222222222222"
OLD = "33333333-3333-4333-8333-333333333333"
NEW = "44444444-4444-4444-8444-444444444444"
RESTORED = "55555555-5555-4555-8555-555555555555"


def config(on):
    flags = {"ENVIRONMENT": {"value": "preview"}}
    if on:
        flags.update({k: {"value": "1"} for k in (trial.WALL, trial.PRACTICE)})
    return {"env_vars": flags, "d1_databases": {"LEGACY_DB": {"id": DB}}, "compatibility_date": "2026-07-01"}


def inventory():
    return {"project": {"id": PROJECT, "name": gate.STANDING_TEST_PROJECT,
                        "subdomain": "synthetic-qa.pages.dev", "domains": [], "source": None,
                        "production_branch": "main", "deployment_configs": {
                            "production": {"env_vars": {}, "d1_databases": {}}, "preview": config(False)}},
            "database": {"uuid": DB, "name": "legacy-hub-customer-test-db", "synthetic_only": True,
                         "consumers": [{"project_id": PROJECT, "environment": "preview", "branch": trial.BRANCH}]},
            "complete": True, "access_enforced": True, "account": "a"*32, "deployments": []}


class StandingTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.state = inventory()
        self.previous = None
        self.runner = Mock()
        self.runner.inspect.side_effect = lambda: deepcopy(self.state)
        self.runner.authorize.side_effect = lambda: dict(self.scope)
        self.runner.upload.side_effect = self.fake_upload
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
        self.bundle = self.root / ("wall" if operation == "wall" else "base")
        sha = ("1" if operation == "wall" else "2") * 40
        assets = self.bundle / "assets"
        if not assets.exists():
            assets.mkdir(parents=True)
            for f in ("_worker.js", "_routes.json", "profile.html", "index.html", "portal.html"):
                (assets / f).write_text(f + sha)
            (self.bundle / "release.json").write_bytes(gate.stable_json(
                {"sha": sha, "assets": gate.artifact_hashes(assets)}))
        self.state["project"]["deployment_configs"]["preview"] = config(operation == "wall")
        self.base = self.root / "baseline.json"
        self.scope = {"operation": operation, "target": trial.TARGET, "project": gate.STANDING_TEST_PROJECT,
                      "account": "a"*32, "project_id": PROJECT, "database": DB, "environment": "preview",
                      "origin": TEST_ORIGIN, "sha": sha, "branch": trial.BRANCH, "previous": self.previous,
                      "valid_from": (now - timedelta(minutes=1)).isoformat(),
                      "valid_until": (now + timedelta(minutes=30)).isoformat(),
                      "artifact": gate.verified_artifact(self.bundle, sha),
                      "baseline_digest": gate.object_hash(self.base.read_bytes()) if self.previous else None}

    def fake_upload(self, argv, cwd):
        self.assertEqual(argv, ["pages", "deploy", "assets", "--project-name", "legacy-hub-customer-test",
                                "--branch", "customer-test", "--commit-hash", self.scope["sha"],
                                "--commit-dirty=false", "--no-bundle"])
        self.assertEqual(gate.verified_artifact(Path(cwd), self.scope["sha"]), self.scope["artifact"])
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "pending")
        records = self.state["deployments"]
        self.previous = [OLD, NEW, RESTORED][len(records)]
        for row in records:
            row["aliases"] = []
        records.append(dict(config(self.op == "wall"), id=self.previous, project_id=PROJECT,
                            aliases=[TEST_ORIGIN], environment="preview", latest_stage={"status": "success"},
                            deployment_trigger={"metadata": {"branch": trial.BRANCH, "commit_hash": self.scope["sha"]}}))
        return self.previous

    def invoke(self, *extra, smoke=None, runner=True):
        args = ["deploy-script", "standing-test", self.op, str(self.bundle), str(self.receipt)]
        if self.op != "baseline":
            args += ["--baseline", str(self.base)]
        with patch.object(sys, "argv", args + list(extra)), patch.object(
                gate, "test_access", return_value=("mock", "sample")) as access, patch.object(
                gate, "smoke", side_effect=smoke) as check:
            gate.main(custodian=self.runner if runner else None)
        if extra:
            access.assert_not_called()
        else:
            access.assert_called_once()
            self.assertEqual(check.call_count, 2 if self.op == "wall" else 1)
            check.assert_called_with(TEST_ORIGIN, access=("mock", "sample"))
        return json.loads(self.receipt.read_bytes())

    def test_first_copy_wall_then_reinstall_exact_rollback(self):
        for op, uid, prior in [("baseline", OLD, None), ("wall", NEW, OLD), ("rollback", RESTORED, NEW)]:
            self.use(op)
            receipt = self.invoke()
            self.assertEqual(receipt["status"], "verified")
            self.assertEqual(receipt["wall"], op == "wall")
            self.assertEqual(receipt["deployment"], uid)
            self.assertEqual(receipt["previous"], prior)
            self.assertEqual(receipt["rollback"], OLD if prior else None)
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
        self.assertEqual(self.runner.upload.call_count, 3)

    def test_plan_never_uses_launcher_and_is_not_evidence(self):
        with self.assertRaisesRegex(SystemExit, "launcher"):
            self.invoke(runner=False)
        snapshot = self.root / "input.json"
        snapshot.write_bytes(gate.stable_json({"scope": self.scope, "state": self.state}))
        self.assertEqual(self.invoke("--plan", str(snapshot))["status"], "plan")
        self.assertFalse(self.runner.mock_calls)
        self.previous = OLD
        self.use("wall")
        with self.assertRaisesRegex(SystemExit, "baseline"):
            self.invoke()
        self.runner.upload.assert_not_called()

    def test_reject_bad_scope_history_or_binding_before_upload(self):
        for key, value in (("operation", "production"), ("target", "production"), ("environment", "production"),
                           ("branch", "main"), ("project", "legacy-hub"), ("origin", gate.PRODUCTION_ORIGIN),
                           ("origin", "https://customer-test.legacy-hub-5qo.pages.dev"), ("account", "b"*32),
                           ("origin", TEST_ORIGIN + "/"), ("project_id", OLD), ("previous", OLD),
                           ("database", NEW), ("artifact", "0"*64), ("sha", "0"*40),
                           ("valid_until", "2000-01-01T00:00:00Z")):
            with self.subTest(key=key), patch.dict(self.scope, {key: value}), self.assertRaises(SystemExit):
                self.invoke()
        p = self.state["project"]
        cfg = p["deployment_configs"]
        for obj, key, value in [(self.state, "complete", False), (self.state, "access_enforced", False),
                               (self.state, "deployments", None), (p, "domains", ["caregiversanctuary.org"]),
                               (p, "source", {}), (p, "name", "legacy-hub"), (p, "subdomain", "other.pages.dev"),
                               (self.state["database"], "synthetic_only", None),
                               (self.state["database"], "consumers", [{"branch": "dev"}]),
                               (self.state["database"], "uuid", OLD), (cfg, "preview", config(True)),
                               (cfg["production"], "d1_databases", config(False)["d1_databases"]),
                               (cfg["preview"]["d1_databases"], "OTHER", {"id": NEW}),
                               (cfg["preview"]["env_vars"], "EMAIL_API_KEY", None),
                               (cfg["production"]["env_vars"], "EMAIL_API_KEY", {}),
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
        self.assertEqual(json.loads(self.base.read_bytes())["status"], "uploaded")
        self.use("wall")
        with self.assertRaises(SystemExit):
            self.invoke()
        self.assertEqual(self.runner.upload.call_count, 1)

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
        self.assertEqual(self.runner.upload.call_count, 1)

    def test_first_copy_cannot_replace_an_existing_preview(self):
        self.invoke()
        self.receipt = self.root / "again.json"
        with self.assertRaisesRegex(SystemExit, "empty project"):
            self.invoke()
        self.assertEqual(self.runner.upload.call_count, 1)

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
        self.assertEqual(self.runner.upload.call_count, 2)

    def test_post_install_drift_never_verified(self):
        def drift(*args, **kwargs):
            self.state["deployments"][-1]["env_vars"]["EMAIL_API_KEY"] = {}
        with self.assertRaises(SystemExit):
            self.invoke(smoke=drift)
        self.assertEqual(json.loads(self.base.read_bytes())["status"], "uploaded")
        self.assertEqual(self.runner.upload.call_count, 1)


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
