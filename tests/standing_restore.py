"""Provider-free two-phase tests. Secret bindings are metadata only."""
from unittest.mock import patch
import json

import governed_deploy as gate
import standing_test as trial


class RestoreChecks:
    def prepare(self, op):
        self.use(op)
        self.target = self.state["upload_config"]
        if op == "restore":
            self.proof = self.root / "wall.json"
            self.scope["rehearsal_digest"] = gate.object_hash(self.proof.read_bytes())
            self.state["rehearsal_passed_for"] = self.previous

    def installed(self):
        for op in ("baseline", "wall"):
            self.prepare(op)
            self.invoke()

    def test_restore_then_rollback(self):
        self.installed()
        self.prepare("restore")
        r = self.invoke()
        self.assertEqual(r["status"], "verified")
        self.assertEqual(r["rehearsal_digest"], self.scope["rehearsal_digest"])
        self.assertTrue(r["wall"])
        self.assertNotIn("EMAIL_API_KEY", str(r))
        self.prepare("rollback")
        self.assertFalse(self.invoke()["wall"])
        self.assertEqual(self.runner.upload.call_count, 3)

    def test_restore_on_rollback_after_failed_rehearsal(self):
        self.installed()
        self.state["deployments"][-1]["fixture_access"] = False
        self.prepare("rollback")
        self.assertEqual(self.invoke()["status"], "verified")

    def test_baseline_needs_separate_vault_and_approval_evidence(self):
        self.prepare("baseline")
        for target, key, value in ((self.scope, "restore_mail", False), (self.scope, "restore_mail", 1),
                                   (self.state, "mail_restore_ready", False),
                                   (self.state, "vaultwarden_item_authorized", None),
                                   (self.state["deployments"][0]["env_vars"], "EMAIL_API_KEY", None)):
            with self.subTest(key=key), patch.dict(target, {key: value}), self.assertRaises(SystemExit):
                self.invoke()
        self.runner.upload.assert_not_called()

    def test_phase_one_remains_mail_free(self):
        self.prepare("baseline")
        self.invoke()
        self.prepare("wall")
        self.target["env_vars"]["EMAIL_API_KEY"] = {"type": "secret_text"}
        with self.assertRaises(SystemExit):
            self.invoke()
        self.runner.upload.assert_not_called()

    def test_restore_requires_verified_rehearsal_for_current_install(self):
        self.installed()
        self.prepare("restore")
        original = json.loads(self.proof.read_bytes())
        for key, value in (("status", "plan"), ("status", "uploaded"), ("deployment", trial.ROLLBACK_ID),
                           ("artifact", "3"*64), ("origin", gate.PRODUCTION_ORIGIN),
                           ("baseline_digest", "5"*64), ("operation", "restore")):
            raw = gate.stable_json(dict(original, **{key: value}))
            self.proof.write_bytes(raw)
            self.scope["rehearsal_digest"] = gate.object_hash(raw)
            with self.subTest(key=key), self.assertRaises(SystemExit):
                self.invoke()
        self.assertEqual(self.runner.upload.call_count, 1)

    def test_restore_refuses_config_or_approval_drift(self):
        self.installed()
        self.prepare("restore")
        flags = self.target["env_vars"]
        for target, key, value in (
            (self.scope, "restore_mail", False), (self.scope, "rehearsal_digest", "1"*64),
            (self.state, "rehearsal_passed_for", trial.ROLLBACK_ID),
            (self.state, "mail_restore_ready", False), (self.state["database"], "wall_sessions_clear", False),
            (flags, trial.PRACTICE, {"value": "1"}), (flags, "EMAIL_API_KEY", {"type": "plain_text"}),
            (flags, "EMAIL_API_KEY", {"type": "secret_text", "value": None}),
            (flags, "PORTAL_PREVIEW_MAIL_ENABLED", {"value": "0"}),
            (self.state, "vaultwarden_item_authorized", False),
            (self.state["deployments"][0]["env_vars"], "EMAIL_API_KEY", {}),
            (self.state["deployments"][-1]["env_vars"], "EMAIL_API_KEY", {"type": "secret_text"}),
        ):
            with self.subTest(key=key), patch.dict(target, {key: value}), self.assertRaises(SystemExit):
                self.invoke()
        self.assertEqual(self.runner.upload.call_count, 1)

    def test_restore_rechecks_receipt_before_upload(self):
        self.installed()
        self.prepare("restore")
        def drift(*args, **kwargs):
            self.proof.write_bytes(b"{}")
        with self.assertRaises(SystemExit):
            self.invoke(smoke=drift)
        self.assertEqual(self.runner.upload.call_count, 1)

    def test_installed_restore_must_match_after_smoke(self):
        self.installed()
        self.prepare("restore")
        def drift(*args, **kwargs):
            if self.runner.upload.call_count == 2:
                del self.state["deployments"][-1]["env_vars"]["EMAIL_API_KEY"]
        with self.assertRaises(SystemExit):
            self.invoke(smoke=drift)
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "uploaded")

    def test_mail_free_scope_cannot_substitute_for_incumbent(self):
        self.scope["restore_mail"] = False
        del self.state["deployments"][0]["env_vars"]["EMAIL_API_KEY"]
        with self.assertRaises(SystemExit):
            self.invoke()
        self.runner.upload.assert_not_called()

    def test_rollback_requires_baseline_mail_and_cleared_sessions(self):
        self.installed()
        self.prepare("rollback")
        del self.target["env_vars"]["EMAIL_API_KEY"]
        with self.assertRaises(SystemExit):
            self.invoke()
        self.assertEqual(self.runner.upload.call_count, 1)
        self.target["env_vars"]["EMAIL_API_KEY"] = {"type": "secret_text"}
        self.state["database"]["wall_sessions_clear"] = False
        with self.assertRaises(SystemExit):
            self.invoke()
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "uploaded")

    def test_restore_checks_rehearsal_again_after_smoke(self):
        self.installed()
        self.prepare("restore")
        def drift(*args, **kwargs):
            if self.runner.upload.call_count == 2:
                self.state["rehearsal_passed_for"] = None
        with self.assertRaises(SystemExit):
            self.invoke(smoke=drift)
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "uploaded")
