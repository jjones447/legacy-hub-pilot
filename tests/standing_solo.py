"""Single-install evidence and lock contract. Synthetic provider and assets only."""
from copy import deepcopy
import json
from pathlib import Path
from unittest.mock import patch

import governed_deploy as gate
import standing_test as trial
from standing_serving import config, digest


PROOF = Path(__file__).resolve().parents[1] / "docs/operations/wall-offline-receipt.json"
AUD = "CF_ACCESS_AUD"
STAFF = "PORTAL_RESPITE_TEST_STAFF_EMAIL"
MAIL = "EMAIL_API_KEY"


def audience(row, shared=False):
    row["env_vars"][AUD] = {"type": "secret_text"}
    row.update(access_aud_prefix="09f479f2" if shared else "4f4e1952", access_aud_verified=True)
    if not shared:
        row["env_vars"][STAFF] = {"type": "secret_text"}
        row["respite_staff_verified"] = True
    return row


class SoloChecks:
    def solo_baseline(self):
        self.state.pop("mail_restore_ready")
        self.state.pop("vaultwarden_item_authorized")
        self.state.update(mail_untouched=True, walkthrough=dict(approved=True, retention_approved=True,
                          access_admitted=True, active_admin=True, wall_moderator=True,
                          customer_moderator_preserved=True))
        audience(self.state["deployments"][0])
        self.defaults = deepcopy(audience(self.configs["preview"], shared=True))
        self.use("baseline")
        self.scope.update(preview_strategy="locked-solo", restore_mail=False)
        self.window.snapshot_preserving_mail.side_effect = self.snapshot_solo
        self.window.patch_preserving_mail.side_effect = self.patch_solo
        self.window.restore_preserving_mail.side_effect = self.restore_solo

    def snapshot_solo(self, *, preview_digest):
        self.assertTrue(self.locked)
        self.assertEqual(preview_digest, digest(self.defaults))
        self.assertEqual(self.configs["preview"], self.defaults)
        return True

    def patch_solo(self, *, deployment_digest):
        self.assertTrue(self.locked)
        target = deepcopy(self.state["upload_config"])
        self.assertEqual(deployment_digest, digest(target))
        target["env_vars"][MAIL] = self.configs["preview"]["env_vars"][MAIL]
        self.configs["preview"] = target
        return True

    def restore_solo(self, *, preview_digest):
        self.assertTrue(self.locked)
        self.assertEqual(preview_digest, digest(self.defaults))
        previous = deepcopy(self.defaults)
        previous["env_vars"][MAIL] = self.configs["preview"]["env_vars"][MAIL]
        self.configs["preview"] = previous
        return True

    def prepare_solo(self, simulate_seal=True):
        self.solo_baseline()
        self.invoke()
        self.use("wall")
        self.op = "solo"
        self.receipt = self.root / "solo.json"
        self.target = self.state["upload_config"] = audience(config(True, restore=True))
        self.state["practice"] = dict(eligible_pairs=1, reserved_posts=3, visible_practice_posts=3,
                                      disposable_posts=3, visible_disposable_posts=3, open_sample_reports=0)
        self.scope.update(operation="solo", preview_strategy="locked-solo", restore_mail=False,
                          artifact=json.loads(PROOF.read_bytes())["artifact"],
                          offline_digest=gate.object_hash(PROOF.read_bytes()), upload_digest=digest(self.target))
        if simulate_seal:
            # The custodian holds the real sealed bundle. Substitute only the hash
            # of this exact synthetic manifest, retaining every asset comparison.
            manifest = (self.bundle / "release.json").read_bytes()
            sha256, sealed = gate.object_hash, self.scope["artifact"]
            self.enterContext(patch.object(gate, "object_hash", side_effect=lambda raw:
                                          sealed if raw == manifest else sha256(raw)))

    def solo(self, **kwargs):
        return self.invoke("--offline", str(PROOF), **kwargs)

    def test_solo_uses_one_upload_no_mail_method_and_retains_rollback(self):
        self.prepare_solo()
        result = self.solo()
        self.assertEqual(result["status"], "verified")
        self.assertEqual(result["operation"], "solo")
        self.assertEqual(result["offline_digest"], gate.object_hash(PROOF.read_bytes()))
        self.assertIsNone(result["rehearsal_digest"])
        self.assertTrue(result["wall"])
        self.assertEqual(result["hosted_two_member"], "untested")
        self.assertEqual(result["hosted_independent_logout"], "untested")
        self.assertEqual(result["human_walkthrough"], "required")
        self.assertEqual(result["mail_provider_acceptance"], "unknown")
        self.assertEqual(result["customer_staff_respite"], "not tested")
        self.runner.upload.assert_called_once()
        self.assertEqual(self.configs["preview"], self.defaults)
        self.assertEqual(self.state["deployments"][-1]["access_aud_prefix"], "4f4e1952")
        self.assertNotIn(MAIL, str(result))
        self.use("rollback")
        self.state.pop("practice")
        self.state.pop("walkthrough")
        self.scope.update(preview_strategy="locked-solo", restore_mail=False,
                          upload_digest=digest(audience(self.state["upload_config"])))
        recovery = self.invoke()
        self.assertFalse(recovery["wall"])
        self.assertEqual(recovery["status"], "verified")
        self.assertEqual(self.configs["preview"], self.defaults)
        calls = [c[0] for c in self.window.mock_calls if c[0] != "held"]
        self.assertEqual(calls, ["snapshot_preserving_mail", "patch_preserving_mail", "restore_preserving_mail"]*2)

    def test_solo_rejects_unrelated_artifact_even_with_right_receipt(self):
        self.prepare_solo(simulate_seal=False)
        with self.assertRaisesRegex(SystemExit, "Wrong TEST bundle"):
            self.solo()
        self.runner.exclusive_preview.assert_not_called()

    def test_solo_receipt_must_be_present_exact_and_bound_to_scope(self):
        self.prepare_solo()
        altered = self.root / "altered.json"
        altered.write_bytes(PROOF.read_bytes()+b" ")
        with self.assertRaises(SystemExit):
            self.invoke()
        with self.assertRaises(SystemExit):
            self.invoke("--offline", str(altered))
        with self.assertRaises(SystemExit):
            self.invoke("--offline", str(PROOF), "--rehearsal", str(self.base))
        for key, bad in [("offline_digest",gate.object_hash(altered.read_bytes())), ("restore_mail",True),
                         ("preview_strategy","locked-restore"), ("artifact","f"*64),
                         ("rehearsal_digest","e"*64), ("sha",trial.ROLLBACK_SHA)]:
            with self.subTest(key=key), patch.dict(self.scope,{key:bad}), self.assertRaises(SystemExit):
                self.solo()
        self.runner.exclusive_preview.assert_not_called()

    def test_offline_proof_never_substitutes_for_hosted_rehearsal(self):
        self.invoke()
        self.use("wall")
        with self.assertRaises(SystemExit):
            self.solo()
        self.invoke()
        self.use("restore")
        with self.assertRaises(SystemExit):
            self.solo()
        self.runner.upload.assert_called_once()

    def test_solo_refuses_missing_permissions_or_fixture_evidence(self):
        self.prepare_solo()
        for section in ("walkthrough", "practice"):
            for key in self.state[section]:
                with self.subTest(key=key), patch.dict(self.state[section], {key:False}), self.assertRaises(SystemExit):
                    self.solo()
        for key in ("wall_primary_staff_respite_enabled", "wall_sessions_clear"):
            with patch.dict(self.state["database"],{key:False}), self.assertRaises(SystemExit):
                self.solo()
        with patch.dict(self.state, mail_untouched=False), self.assertRaises(SystemExit):
            self.solo()
        self.runner.exclusive_preview.assert_not_called()

    def test_solo_rejects_wrong_access_or_protected_settings_even_if_digest_matches(self):
        self.prepare_solo()
        env = self.target["env_vars"]
        for key in (MAIL, STAFF, AUD):
            with self.subTest(key=key), patch.dict(env), self.assertRaises(SystemExit):
                del env[key]
                self.scope["upload_digest"] = digest(self.target)
                self.solo()
        for obj,key,val in [(self.target,"access_aud_prefix","09f479f2"), (self.target,"access_aud_verified",False),
                            (self.target,"respite_staff_verified",False), (env,trial.PRACTICE,{"value":"1"}),
                            (env,"PORTAL_WALL_REHEARSAL_ADMIN",{}), (env,MAIL,{"value":"redacted"})]:
            with self.subTest(key=key), patch.dict(obj,{key:val}), self.assertRaises(SystemExit):
                self.scope["upload_digest"] = digest(self.target)
                self.solo()
        self.runner.exclusive_preview.assert_not_called()

    def test_solo_rejects_wrong_preview_or_incumbent_audience(self):
        self.solo_baseline()
        for row in (self.configs["preview"],self.state["deployments"][0]):
            with patch.dict(row,access_aud_prefix="unknown"), self.assertRaises(SystemExit):
                self.scope["preview_digest"] = digest(self.configs["preview"])
                self.invoke()
        self.runner.upload.assert_not_called()

    def test_solo_restores_defaults_on_upload_exception(self):
        self.prepare_solo()
        self.runner.upload.side_effect = RuntimeError("private")
        with self.assertRaisesRegex(SystemExit,"uncertain"):
            self.solo()
        self.assertEqual(self.configs["preview"],self.defaults)
        self.window.restore_preserving_mail.assert_called_once()
        self.window.restore_preview.assert_not_called()
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "pending")

    def test_solo_requires_shared_audience_restored_in_finally(self):
        self.prepare_solo()
        def wrong(**kw):
            self.restore_solo(**kw)
            self.configs["preview"]["access_aud_prefix"]="4f4e1952"
            return True
        self.window.restore_preserving_mail.side_effect=wrong
        with self.assertRaisesRegex(SystemExit,"restoration unverified"):
            self.solo()

    def test_solo_smoke_refusal_prevents_patch(self):
        self.prepare_solo()
        with self.assertRaisesRegex(SystemExit,"Access denied"):
            self.solo(smoke=gate.Refusal("Access denied"))
        self.runner.exclusive_preview.assert_not_called()

    def test_solo_plan_is_not_an_installation_receipt(self):
        self.prepare_solo()
        snapshot = self.root / "snapshot.json"
        snapshot.write_bytes(gate.stable_json({"scope": self.scope, "state": self.state}))
        plan = self.invoke("--offline", str(PROOF), "--plan", str(snapshot), runner=False)
        self.assertEqual(plan["status"], "plan")
        self.assertNotIn("deployment", plan)
        self.runner.exclusive_preview.assert_not_called()

    def test_solo_drift_after_patch_restores_without_upload(self):
        self.prepare_solo()

        def changed(**kwargs):
            self.patch_solo(**kwargs)
            self.state["mail_untouched"] = False
            return True

        self.window.patch_preserving_mail.side_effect = changed
        with self.assertRaises(SystemExit):
            self.solo()
        self.runner.upload.assert_not_called()
        self.window.restore_preserving_mail.assert_called_once()
        self.assertEqual(self.configs["preview"], self.defaults)

    def test_solo_post_upload_smoke_failure_never_verifies(self):
        self.prepare_solo()
        with self.assertRaisesRegex(SystemExit, "Access denied"):
            self.solo(smoke=[None, gate.Refusal("Access denied")])
        self.runner.upload.assert_called_once()
        self.assertEqual(self.configs["preview"], self.defaults)
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "uploaded")
