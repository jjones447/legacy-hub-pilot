"""Offline preview inheritance and recovery checks. No provider or real secrets."""
from contextlib import contextmanager
from copy import deepcopy
import json
from unittest.mock import Mock, patch

import governed_deploy as gate
from standing_serving import digest, shared


class WindowChecks:
    def setup_window(self):
        self.locked = False
        self.runner.exclusive_preview.side_effect = self.exclusive
        self.window = Mock()
        self.window.held.side_effect = lambda: self.locked
        self.window.snapshot_preview.side_effect = self.snapshot_preview
        self.window.patch_preview.side_effect = self.patch_preview
        self.window.restore_preview.side_effect = self.restore_preview

    @contextmanager
    def exclusive(self, *, account, project_id):
        self.assertEqual((account, project_id), (self.state["account"], self.state["project"]["id"]))
        self.assertFalse(self.locked)
        self.locked = True
        try:
            yield self.window
        finally:
            self.locked = False

    @property
    def configs(self):
        return self.state["project"]["deployment_configs"]

    def snapshot_preview(self, *, preview_digest, mail_source):
        self.assertEqual(mail_source, "301c500b")
        self.assertTrue(self.locked)
        self.assertEqual(digest(self.configs["preview"]), preview_digest)
        self.saved = deepcopy(self.configs["preview"])
        return True

    def patch_preview(self, *, deployment_digest, mail_source):
        self.assertTrue(self.locked)
        self.assertEqual(mail_source, None if self.op == "wall" else "301c500b")
        self.assertEqual(digest(self.state["upload_config"]), deployment_digest)
        self.configs["preview"] = deepcopy(self.state["upload_config"])
        return True

    def restore_preview(self, *, preview_digest, mail_source):
        self.assertTrue(self.locked)
        self.assertEqual(mail_source, "301c500b")
        self.assertEqual(digest(self.saved), preview_digest)
        self.configs["preview"] = deepcopy(self.saved)
        return True

    def start_wall(self):
        self.invoke()
        self.runner.exclusive_preview.assert_not_called()
        self.prepare("wall")

    def test_locked_patch_for_both_phases_and_recovery(self):
        self.start_wall()
        for op in ("wall", "restore", "rollback"):
            if op != "wall":
                self.prepare(op)
            self.window.reset_mock()
            result = self.invoke()
            self.assertEqual(result["standing_test_version"], 5)
            self.assertEqual(result["preview_strategy"], "locked-restore")
            self.assertNotIn("301c500b", str(result))
            self.assertFalse(self.locked)
            self.assertEqual(self.configs["preview"], shared())
            self.assertEqual([c[0] for c in self.window.mock_calls if c[0] != "held"],
                             ["snapshot_preview", "patch_preview", "restore_preview"])

    def test_old_scope_and_receipts_cannot_authorize_settings_change(self):
        with patch.dict(self.scope, preview_strategy="scoped"), self.assertRaises(SystemExit):
            self.invoke()
        self.start_wall()
        self.base.write_text(json.dumps(dict(json.loads(self.base.read_bytes()), standing_test_version=4)))
        self.scope["baseline_digest"] = gate.object_hash(self.base.read_bytes())
        with self.assertRaises(SystemExit):
            self.invoke()
        self.runner.exclusive_preview.assert_not_called()

    def test_mail_must_be_present_in_shared_snapshot_even_if_digest_matches(self):
        del self.configs["preview"]["env_vars"]["EMAIL_API_KEY"]
        self.scope["preview_digest"] = digest(self.configs["preview"])
        with self.assertRaises(SystemExit):
            self.invoke()

    def test_staff_grant_required_for_primary_not_rollback(self):
        self.start_wall()
        db = self.state["database"]
        for value in (1, False, None):
            with patch.dict(db, wall_primary_staff_respite_enabled=value), self.assertRaisesRegex(SystemExit, "Staff"):
                self.invoke()
        self.window.patch_preview.assert_not_called()
        self.invoke()
        self.prepare("restore")
        db["wall_primary_staff_respite_enabled"] = False
        with self.assertRaisesRegex(SystemExit, "Staff"):
            self.invoke()
        self.prepare("rollback")
        self.assertEqual(self.invoke()["status"], "verified")

    def test_incomplete_exclusive_lock_cannot_patch(self):
        self.start_wall()
        self.window.held.side_effect = [True, False]
        with self.assertRaisesRegex(SystemExit, "Exclusive"):
            self.invoke()
        self.window.patch_preview.assert_not_called()
        self.runner.upload.assert_not_called()

    def test_no_snapshot_no_patch(self):
        self.start_wall()
        self.window.snapshot_preview.side_effect = lambda **kw: None
        with self.assertRaises(SystemExit):
            self.invoke()
        self.window.patch_preview.assert_not_called()
        self.window.restore_preview.assert_not_called()

    def test_partial_patch_then_timeout_always_restores_and_reads_back(self):
        self.start_wall()
        def partial(**kwargs):
            self.patch_preview(**kwargs)
            raise TimeoutError("private detail")
        self.window.patch_preview.side_effect = partial
        with self.assertRaises(SystemExit) as error:
            self.invoke()
        self.assertNotIn("private detail", str(error.exception))
        self.assertEqual(self.configs["preview"], shared())
        self.assertEqual(self.runner.mock_calls[-1][0], "inspect")
        self.runner.upload.assert_not_called()

    def test_stale_readback_cannot_upload(self):
        self.start_wall()
        self.window.patch_preview.side_effect = lambda **kw: True
        with self.assertRaisesRegex(SystemExit, "Temporary preview"):
            self.invoke()
        self.window.restore_preview.assert_called_once()
        self.runner.upload.assert_not_called()

    def test_lost_lock_after_patch_still_restores(self):
        self.start_wall()
        self.window.held.side_effect = [True, True, False, False]
        with self.assertRaisesRegex(SystemExit, "Exclusive"):
            self.invoke()
        self.assertEqual(self.configs["preview"], shared())
        self.runner.upload.assert_not_called()

    def test_upload_failure_and_interruption_restore_before_unlock(self):
        self.start_wall()
        for i, error in enumerate((TimeoutError, KeyboardInterrupt)):
            self.receipt = self.root / f"pending{i}.json"
            self.runner.upload.side_effect = error("interrupted")
            with self.assertRaises(KeyboardInterrupt if i else SystemExit):
                self.invoke()
            self.assertEqual(self.configs["preview"], shared())
            self.assertFalse(self.locked)
            self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "pending")
        self.assertEqual(self.window.restore_preview.call_count, 2)

    def test_restore_response_loss_still_checks_defaults(self):
        self.start_wall()
        def lost(**kwargs):
            self.restore_preview(**kwargs)
            raise TimeoutError("private detail")
        self.window.restore_preview.side_effect = lost
        with self.assertRaises(SystemExit):
            self.invoke()
        self.assertEqual(self.runner.mock_calls[-1][0], "inspect")
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "pending")

    def test_bad_restore_never_verifies_even_after_upload(self):
        self.start_wall()
        def incomplete(**kwargs):
            self.restore_preview(**kwargs)
            del self.configs["preview"]["env_vars"]["EMAIL_API_KEY"]
            return True
        self.window.restore_preview.side_effect = incomplete
        with self.assertRaisesRegex(SystemExit, "restoration unverified"):
            self.invoke()
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "pending")

    def test_rollback_uses_same_restoration_on_error(self):
        self.installed()
        self.prepare("rollback")
        self.runner.upload.side_effect = TimeoutError()
        with self.assertRaises(SystemExit):
            self.invoke()
        self.assertEqual(self.configs["preview"], shared())
        self.assertEqual(self.window.restore_preview.call_count, 2)

    def test_same_commit_sibling_settings_and_aliases_are_pinned(self):
        sibling = deepcopy(self.state["deployments"][0])
        sibling.update(id="77777777-7777-4777-8777-777777777777", aliases=["https://other.invalid"])
        self.state["deployments"].append(sibling)
        self.start_wall()
        def move(*args, **kwargs):
            uid = self.fake_upload(*args, **kwargs)
            sibling["aliases"].clear()
            return uid
        self.runner.upload.side_effect = move
        with self.assertRaisesRegex(SystemExit, "history"):
            self.invoke()
        self.assertEqual(self.configs["preview"], shared())

    def test_first_read_after_restore_cannot_hide_trial_growth(self):
        self.start_wall()
        changed = False
        def inspect():
            nonlocal changed
            state = deepcopy(self.state)
            if self.window.restore_preview.called and not changed:
                changed = True
                state["database"]["table_counts"]["respite_request"] = 1
            return state
        self.runner.inspect.side_effect = inspect
        with self.assertRaisesRegex(SystemExit, "count decreased"):
            self.invoke()

    def test_first_read_after_restore_cannot_hide_sibling_config_drift(self):
        sibling = deepcopy(self.state["deployments"][0])
        sibling.update(id="77777777-7777-4777-8777-777777777777", aliases=["https://other.invalid"])
        self.state["deployments"].append(sibling)
        self.start_wall()
        changed = False
        def inspect():
            nonlocal changed
            state = deepcopy(self.state)
            if self.window.restore_preview.called and not changed:
                changed = True
                state["deployments"][1]["env_vars"].clear()
            return state
        self.runner.inspect.side_effect = inspect
        with self.assertRaisesRegex(SystemExit, "history"):
            self.invoke()

    def test_no_longer_authorized_after_snapshot_must_not_patch(self):
        self.start_wall()
        def changed(**kwargs):
            self.snapshot_preview(**kwargs)
            self.scope["restore_mail"] = False
            return True
        self.window.snapshot_preview.side_effect = changed
        with self.assertRaises(SystemExit):
            self.invoke()
        self.window.patch_preview.assert_not_called()

    def test_recheck_staff_after_upload(self):
        self.start_wall()
        def remove_grant(*args, **kwargs):
            uid = self.fake_upload(*args, **kwargs)
            self.state["database"]["wall_primary_staff_respite_enabled"] = False
            return uid
        self.runner.upload.side_effect = remove_grant
        with self.assertRaisesRegex(SystemExit, "Staff"):
            self.invoke()
        self.assertEqual(self.configs["preview"], shared())

    def test_temporary_configuration_is_read_from_provider(self):
        self.start_wall()
        def wrong_db(**kwargs):
            self.patch_preview(**kwargs)
            self.configs["preview"]["d1_databases"] = shared()["d1_databases"]
            return True
        self.window.patch_preview.side_effect = wrong_db
        with self.assertRaisesRegex(SystemExit, "Temporary preview"):
            self.invoke()
        self.runner.upload.assert_not_called()
        self.assertEqual(self.configs["preview"], shared())

    def test_lost_upload_response_never_replays(self):
        self.start_wall()
        def lost(*args, **kwargs):
            self.fake_upload(*args, **kwargs)
            raise SystemExit("private detail")
        self.runner.upload.side_effect = lost
        with self.assertRaises(SystemExit) as error:
            self.invoke()
        self.assertNotIn("private detail", str(error.exception))
        self.assertEqual(self.configs["preview"], shared())
        self.assertEqual(json.loads(self.receipt.read_bytes())["status"], "pending")
        with self.assertRaises(SystemExit):
            self.invoke()
        self.runner.upload.assert_called_once()
        self.window.restore_preview.assert_called_once()

    def test_no_success_if_context_swallows_failure(self):
        self.start_wall()
        @contextmanager
        def suppressed(**kwargs):
            with self.exclusive(**kwargs) as window:
                try:
                    yield window
                except TimeoutError:
                    return
        self.runner.exclusive_preview.side_effect = suppressed
        self.runner.upload.side_effect = TimeoutError()
        with self.assertRaisesRegex(SystemExit, "incomplete"):
            self.invoke()
        self.assertEqual(self.configs["preview"], shared())

    def test_no_shared_patch_with_unavailable_recovery(self):
        self.start_wall()
        self.window.restore_preview = None
        with self.assertRaises(SystemExit):
            self.invoke()
        self.window.patch_preview.assert_not_called()
        self.runner.upload.assert_not_called()
