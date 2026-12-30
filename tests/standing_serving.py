"""Serving deployment versus shared preview defaults. No provider access."""
from copy import deepcopy
import json
from unittest.mock import patch

import governed_deploy as gate
import standing_test as trial


DB = "89aeb50d-e8c4-4d16-93fa-941bbc66eb79"
SHARED = "42be536c-e354-44c7-b246-2dcac18d8ac6"
FLAGS = {
    "ENVIRONMENT": "preview", "CAREGIVER_JOURNEY": "1", "PORTAL_PROFILE_ENABLED": "1",
    "PORTAL_RESPITE_TEST_ENABLED": "1", "PORTAL_RESPITE_TEST_ORIGIN": "https://customer-test.legacy-hub-5qo.pages.dev",
    "PORTAL_SAVED_RESOURCES_ENABLED": "1", "PORTAL_SUPPORT_REQUEST_ENABLED": "0",
    "PORTAL_TEST_INBOX_ENABLED": "1", "PORTAL_PREVIEW_MAIL_ENABLED": "true",
    "NEWSLETTER_PREVIEW_ALLOWLIST": "delivered@resend.dev",
}
TABLES = ("respite_request", "respite_participant", "caregiver_need", "caregiver_need_event",
          "support_recommendation", "support_delivery", "support_feedback", "portal_support_request",
          "caregiver_profile", "wellness_checkin")


def digest(config):
    return gate.object_hash(gate.stable_json(config))


def config(wall, *, restore=False):
    env = {k: {"value": v} for k, v in FLAGS.items()}
    if wall:
        env[trial.WALL] = {"value": "1"}
    if wall and not restore:
        env[trial.PRACTICE] = {"value": "1"}
    else:
        env["EMAIL_API_KEY"] = {"type": "secret_text"}
    return {"env_vars": env, "d1_databases": {"LEGACY_DB": {"id": DB}}, "compatibility_date": "2026-07-01",
            "inbox_role": "wall-primary" if wall else "original",
            "respite_role": "wall-primary" if wall else "original",
            "respite_matches_inbox": True, "protected_bindings_verified": True}


def shared():
    return {"d1_databases": {"LEGACY_DB": {"id": SHARED}}, "compatibility_date": "2026-07-01",
            "env_vars": {"EMAIL_API_KEY": {"type": "secret_text"}, "ENVIRONMENT": {"value": "preview"}}}


class ServingChecks:
    def test_distinct_shared_preview_and_single_original(self):
        self.assertEqual(trial.PREVIEW_DB, DB)
        original = deepcopy(self.state["project"]["deployment_configs"]["preview"])
        for op in ("baseline", "wall", "restore", "rollback"):
            self.prepare(op)
            receipt = self.invoke()
            self.assertEqual(receipt["database"], DB)
            self.assertEqual(receipt["preview_digest"], digest(original))
            self.assertEqual(self.state["project"]["deployment_configs"]["preview"], original)
            self.assertEqual(self.state["database"]["preserved_count"], 1)
            self.assertEqual(self.state["database"]["total"], 1 if op == "baseline" else 3)
            self.assertEqual(self.state["deployments"][-1]["d1_databases"], {"LEGACY_DB": {"id": DB}})

    def test_shared_default_never_serves_as_target_or_export(self):
        db = self.state["database"]
        installed = self.state["deployments"][0]
        for wrong in (SHARED, trial.PRODUCTION_DB):
            for obj, key, value in ((db, "uuid", wrong), (self.scope, "database", wrong),
                                    (installed["d1_databases"]["LEGACY_DB"], "id", wrong)):
                with self.subTest(key=key), patch.dict(obj, {key: value}), self.assertRaises(SystemExit):
                    self.invoke()
            with patch.dict(db["backup"], database=wrong):
                with patch.dict(self.scope, backup_digest=digest(db["backup"])), self.assertRaises(SystemExit):
                    self.invoke()
        self.runner.upload.assert_not_called()

    def test_missing_tables_are_not_zero_and_old_count_is_rejected(self):
        db = self.state["database"]
        for name in TABLES:
            with patch.dict(db["table_counts"]):
                del db["table_counts"][name]
                with self.subTest(name=name), self.assertRaises(SystemExit):
                    self.invoke()
        for v in (1, None, False):
            with patch.dict(db["table_counts"], caregiver_profile=v), self.assertRaises(SystemExit):
                self.invoke()
        for n in (0, 21, True):
            with patch.dict(db["backup"], original_count=n), patch.dict(db, preserved_count=n, total=n):
                with patch.dict(self.scope, backup_digest=digest(db["backup"])), self.assertRaises(SystemExit):
                    self.invoke()
        self.runner.upload.assert_not_called()

    def test_every_preserved_flag_pinned_on_incumbent_and_proposed_upload(self):
        for op in ("baseline", "wall"):
            self.prepare(op)
            target = self.state["deployments"][0] if op == "baseline" else self.state["upload_config"]
            for key in FLAGS:
                with self.subTest(key=key, op=op), patch.dict(target["env_vars"], {key: {"value": "changed"}}):
                    with patch.dict(self.scope, upload_digest=None if op == "baseline" else digest(target)):
                        with self.assertRaises(SystemExit):
                            self.invoke()
            if op == "baseline":
                self.invoke()
        self.runner.upload.assert_not_called()

    def test_wrong_target_or_owner_even_with_new_digest(self):
        self.invoke()
        self.use("wall")
        target = self.state["upload_config"]
        for key, value in (("inbox_role", "original"), ("respite_matches_inbox", False),
                           ("protected_bindings_verified", None), ("compatibility_date", "2025-01-01"),
                           ("d1_databases", {"LEGACY_DB": {"id": SHARED}})):
            with patch.dict(target, {key: value}), patch.dict(self.scope, upload_digest=digest(target)):
                with self.subTest(key=key), self.assertRaises(SystemExit):
                    self.invoke()
        self.runner.upload.assert_not_called()

    def test_wrong_installed_database_never_verifies(self):
        self.invoke()
        self.use("wall")
        def wrong_db(*args, **kwargs):
            uid = self.fake_upload(*args, **kwargs)
            self.state["deployments"][-1]["d1_databases"]["LEGACY_DB"]["id"] = SHARED
            return uid
        self.runner.upload.side_effect = wrong_db
        with self.assertRaises(SystemExit):
            self.invoke()
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "uploaded")

    def test_defaults_and_installed_flags_rechecked_after_smoke(self):
        self.installed()
        self.prepare("restore")
        def drift(*args, **kwargs):
            if self.runner.upload.call_count == 2:
                self.state["deployments"][-1]["env_vars"].pop("CAREGIVER_JOURNEY")
        with self.assertRaises(SystemExit):
            self.invoke(smoke=drift)
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "uploaded")

    def test_shared_preview_must_stay_pinned_even_if_approval_changes(self):
        self.invoke()
        self.use("wall")
        shared_cfg = self.state["project"]["deployment_configs"]["preview"]
        shared_cfg["env_vars"]["extra"] = {"value": "changed"}
        with self.assertRaises(SystemExit):
            self.invoke()
        with patch.dict(self.scope, preview_digest=digest(shared_cfg)), self.assertRaises(SystemExit):
            self.invoke()
        self.runner.upload.assert_not_called()

    def test_new_answers_after_backup_block_account_switch(self):
        self.invoke()
        self.use("wall")
        def save(*args, **kwargs):
            self.state["database"]["table_counts"]["caregiver_need"] = 1
        with self.assertRaises(SystemExit):
            self.invoke(smoke=save)
        self.runner.upload.assert_not_called()

    def test_independent_respite_role_is_required(self):
        self.invoke()
        self.use("wall")
        self.state["upload_config"]["respite_role"] = "original"
        self.scope["upload_digest"] = digest(self.state["upload_config"])
        with self.assertRaises(SystemExit):
            self.invoke()
        self.runner.upload.assert_not_called()

    def test_requires_locked_preview_before_baseline(self):
        with patch.dict(self.state, locked_preview_ready=False), self.assertRaises(SystemExit):
            self.invoke()
        self.runner.upload.assert_not_called()

    def test_redacted_presence_and_custody_are_independent(self):
        row = self.state["deployments"][0]
        with patch.dict(row, mail_matches_vault=True):
            for key in ("mail_restore_ready", "vaultwarden_item_authorized"):
                with patch.dict(self.state, {key: False}), self.assertRaises(SystemExit):
                    self.invoke()
            for bad in (None, {}, {"type": "plain_text"}, {"type": "secret_text", "value": None}):
                with patch.dict(row["env_vars"], EMAIL_API_KEY=bad), self.assertRaises(SystemExit):
                    self.invoke()
        self.assertEqual(self.invoke()["status"], "verified")

    def test_shared_defaults_drift_after_upload_blocks_receipt(self):
        self.invoke()
        self.use("wall")
        def drift(*args, **kwargs):
            if self.runner.upload.called:
                self.state["project"]["deployment_configs"]["preview"]["env_vars"].clear()
        with self.assertRaises(SystemExit):
            self.invoke(smoke=drift)
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "uploaded")

    def test_installed_configuration_must_match_reviewed_plan(self):
        self.invoke()
        self.use("wall")
        def drift(*args, **kwargs):
            if self.runner.upload.called:
                self.state["deployments"][-1]["env_vars"]["NEW_SETTING"] = {"value": "unexpected"}
        with self.assertRaises(SystemExit):
            self.invoke(smoke=drift)
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "uploaded")

    def test_rollback_restores_original_pair_without_erasing_new_data(self):
        self.installed()
        self.prepare("rollback")
        self.state["database"]["table_counts"]["caregiver_profile"] = 1
        self.assertEqual(self.invoke()["status"], "verified")
        row = self.state["deployments"][-1]
        self.assertEqual(row["respite_role"], "original")
        self.assertEqual(row["inbox_role"], "original")
        self.assertEqual(self.state["database"]["table_counts"]["caregiver_profile"], 1)

    def test_restore_stops_before_upload_if_trial_rows_disappear(self):
        self.installed()
        self.prepare("restore")
        counts = self.state["database"]["table_counts"]
        counts["respite_request"] = 1
        def lose_request(*args, **kwargs):
            counts["respite_request"] = 0
            counts["caregiver_profile"] = 1
        with self.assertRaisesRegex(SystemExit, "count decreased"):
            self.invoke(smoke=lose_request)
        self.assertEqual(self.runner.upload.call_count, 1)
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "pending")

    def test_rollback_never_verifies_if_trial_rows_disappear_after_upload(self):
        self.installed()
        self.prepare("rollback")
        counts = self.state["database"]["table_counts"]
        counts["caregiver_profile"] = 1
        def lose_profile(*args, **kwargs):
            counts["caregiver_profile"] = 0
        with self.assertRaisesRegex(SystemExit, "count decreased"):
            self.invoke(smoke=lose_profile)
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "uploaded")

    def test_restore_allows_trial_growth_between_inspections(self):
        self.installed()
        self.prepare("restore")
        counts = self.state["database"]["table_counts"]
        def add_answer(*args, **kwargs):
            counts["caregiver_need"] += 1
        self.assertEqual(self.invoke(smoke=add_answer)["status"], "verified")
        self.assertEqual(counts["caregiver_need"], 2)

    def test_growth_sets_new_floor_even_with_reused_inspection_object(self):
        self.installed()
        self.prepare("restore")
        self.runner.inspect.side_effect = lambda: self.state
        counts = self.state["database"]["table_counts"]
        def change(*args, **kwargs):
            counts["caregiver_need"] = 1 if self.runner.upload.call_count == 1 else 0
        with self.assertRaisesRegex(SystemExit, "count decreased"):
            self.invoke(smoke=change)
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "uploaded")
