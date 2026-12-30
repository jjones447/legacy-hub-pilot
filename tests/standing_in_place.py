"""In-place migration evidence contracts, mixed into the offline launcher tests."""
from contextlib import closing
from datetime import datetime, timedelta, timezone
import sqlite3
from unittest.mock import patch

import standing_test as trial


class InPlaceChecks:
    def test_candidate_preserves_original_rows_and_export_restores(self):
        with closing(sqlite3.connect(":memory:")) as db, closing(sqlite3.connect(":memory:")) as backup:
            db.execute("PRAGMA foreign_keys=ON")
            root = trial.SCHEMA.parents[1]
            db.executescript((root / "0001_init.sql").read_text())
            db.executescript((root / "0011_staff_member.sql").read_text().split("INSERT OR IGNORE")[0])
            db.execute("""INSERT INTO caregiver(id,first_name,sanctuary_member,source,segment_tags)
                          VALUES('prior','Example',0,'customer_test_synthetic_fixture','["qa_test","exclude_reporting"]')""")
            db.commit()
            query = "SELECT * FROM caregiver ORDER BY id"
            before = db.execute(query).fetchall()
            db.backup(backup)
            db.executescript(trial.SCHEMA.read_text())
            db.executemany("""INSERT INTO caregiver(id,first_name,email,sanctuary_member,source,segment_tags)
                              VALUES(?,?,?,1,'customer_test_synthetic_fixture','["qa_test","exclude_reporting"]')""",
                           [(f"test_{i}", "Example", f"member{i}@example.invalid") for i in range(2)])
            self.assertEqual(db.execute(query).fetchall()[:1], before)
            self.assertEqual(db.execute("SELECT count(*) FROM caregiver").fetchone(), (3,))
            self.assertEqual(db.execute("""SELECT id FROM caregiver WHERE status='active' AND sanctuary_member=1
                                      AND source='customer_test_synthetic_fixture' ORDER BY id""").fetchall(),
                             [("test_0",), ("test_1",)])
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            with closing(sqlite3.connect(":memory:")) as restored:
                backup.backup(restored)
                self.assertEqual(restored.execute(query).fetchall(), before)
                self.assertEqual(restored.execute("PRAGMA integrity_check").fetchone(), ("ok",))
                self.assertIsNone(restored.execute("SELECT name FROM sqlite_master WHERE name='community_wall_post'").fetchone())

    def test_missing_or_changed_export_and_incomplete_inventory(self):
        db = self.state["database"]
        for key, value in (("verified", False), ("database", trial.PRODUCTION_DB), ("export_sha256", "changed")):
            with self.subTest(key=key), patch.dict(db["backup"], {key: value}), self.assertRaises(SystemExit):
                self.invoke()
        for key, value in (("backup", None), ("preserved_count", 0), ("preserved_digest", "a"*64),
                           ("eligible_fixtures", 1), ("other_fixture_access", True)):
            with self.subTest(key=key), patch.dict(db, {key: value}), self.assertRaises(SystemExit):
                self.invoke()
        self.runner.upload.assert_not_called()

    def test_schema_evidence_and_pair_required(self):
        self.invoke()
        self.use("wall")
        db = self.state["database"]
        past = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
        for key, value in (("database", trial.PRODUCTION_DB), ("additive_only", False),
                           ("schema_sha256", "9"*64), ("backup_digest", "0"*64), ("applied_at", past)):
            with self.subTest(key=key), patch.dict(db["migration"], {key: value}), self.assertRaises(SystemExit):
                self.invoke()
        for key, value in (("original_wall_eligible", 1), ("total", 4), ("distinct_approved_pair", False),
                           ("eligible_fixtures", 3), ("preserved_digest", "c"*64)):
            with self.subTest(key=key), patch.dict(db, {key: value}), self.assertRaises(SystemExit):
                self.invoke()
        self.runner.upload.assert_not_called()

    def test_shared_project_requires_independent_evidence_for_other_previews(self):
        old = {"id": "88888888-8888-4888-8888-888888888888", "environment": "preview",
               "project_id": self.scope["project_id"], "aliases": ["https://dev.legacy-hub-5qo.pages.dev"],
               "deployment_trigger": {"metadata": {"branch": "dev", "commit_hash": "4"*40}}}
        self.state["deployments"].append(old)
        for value in (None, True):
            with patch.dict(old, {"fixture_access": value}), self.assertRaises(SystemExit):
                self.invoke()
        self.runner.upload.assert_not_called()
        old["fixture_access"] = False
        with self.assertRaises(SystemExit):
            self.invoke()
        old.update(d1_databases={}, env_vars={})
        self.assertEqual(self.invoke()["status"], "verified")

    def test_preview_only_flags_production_unchanged(self):
        self.invoke()
        self.use("wall")
        cfg = self.state["upload_config"]
        for key, value in (("EMAIL_API_KEY", {}), ("PORTAL_PREVIEW_MAIL_ENABLED", {"value": "0"}),
                           ("PORTAL_TEST_INBOX_ENABLED", {"value": "0"})):
            with patch.dict(cfg["env_vars"], {key: value}), self.assertRaises(SystemExit):
                self.invoke()
        def drift(*args, **kwargs):
            self.state["production_digest"] = "d"*64
        with self.assertRaises(SystemExit):
            self.invoke(smoke=drift)
        self.runner.upload.assert_not_called()

    def test_explicitly_unavailable_wall_can_still_roll_back(self):
        self.invoke()
        self.use("wall")
        self.invoke()
        self.use("rollback")
        active = self.state["deployments"][-1]
        active["fixture_access"] = False
        for field, value in (("fixture_access", None), ("fixture_access", 0), ("other_hosts_denied", False)):
            with patch.dict(active, {field: value}), self.assertRaises(SystemExit):
                self.invoke()
        self.assertFalse(self.invoke()["wall"])

    def test_install_fails_when_enabled_wall_is_not_usable(self):
        self.invoke()
        self.use("wall")
        def lose_access(*args, **kwargs):
            self.state["deployments"][-1]["fixture_access"] = False
        with self.assertRaises(SystemExit):
            self.invoke(smoke=lose_access)

    def test_activation_and_recovery_require_session_cleanup(self):
        self.invoke()
        self.use("wall")
        db = self.state["database"]
        with patch.dict(db, {"wall_sessions_clear": False}), self.assertRaisesRegex(SystemExit, "sessions"):
            self.invoke()
        self.runner.upload.assert_not_called()
        self.invoke()
        self.use("rollback")
        db["wall_sessions_clear"] = False
        with self.assertRaisesRegex(SystemExit, "sessions"):
            self.invoke()
        self.assertEqual(self.runner.upload.call_count, 2)

    def test_reject_independent_rollback_source_change(self):
        self.invoke()
        self.use("wall")
        self.invoke()
        self.use("rollback")
        with patch.dict(self.scope, {"sha": "a"*40}), self.assertRaisesRegex(SystemExit, "release SHA"):
            self.invoke()
        self.assertEqual(self.runner.upload.call_count, 1)
