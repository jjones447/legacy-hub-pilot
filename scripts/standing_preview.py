"""The single preview window for standing-test installs and recovery (Legacy #174).

The launcher owns the cross-uploader lock, private snapshot and provider I/O.
Never pass secret values, provider exceptions or private snapshots to the CLI.
"""
MAIL_ITEM = "301c500b"  # Public reference to the approved item, not its value.


def check_lock(g, window):
    g.require(window.held() is True, "Exclusive preview window not confirmed")


def restore(g, window, custodian, s, restore_settings):
    # Never condition recovery on a still-valid approval, lease or upload result.
    # Read back even if the restore response was lost. Neither an acknowledgement
    # alone nor a masked value can prove that the shared settings were restored.
    try:
        done = restore_settings()
    finally:
        state = custodian.inspect()
        if s["preview_strategy"] == "locked-solo":
            g.require(state["mail_untouched"] is True, "Mail preservation uncertain. Keep uploads frozen")
        project = state["project"]
        preview = project["deployment_configs"]["preview"]
        g.require(state["complete"] is True and state["account"] == s["account"]
                  and project["id"] == s["project_id"] and project["name"] == s["project"]
                  and state["production_digest"] == s["production_digest"]
                  and g.object_hash(g.stable_json(preview)) == s["preview_digest"],
                  "Shared preview restoration unverified. Keep uploads frozen and reconcile")
    g.require(done is True, "Restore not acknowledged. Reconcile before releasing preview")
    check_lock(g, window)
    return state


def upload_with_restore(g, custodian, s, cwd, preflight, verify):
    """Bound the temporary settings to one upload, including rollback."""
    verified = False
    try:
        with custodian.exclusive_preview(account=s["account"], project_id=s["project_id"]) as window:
            check_lock(g, window)
            # Resolve recovery before any mutation. Snapshot must also confirm
            # that every touched private setting is recoverable under custody.
            if s["preview_strategy"] == "locked-solo":
                # Different methods deliberately have no mail argument. In the
                # two-phase adapter mail_source=None means *remove* the key.
                snapshot = window.snapshot_preserving_mail
                patch = window.patch_preserving_mail
                recover = window.restore_preserving_mail
                shared, target = {}, {}
            else:
                snapshot, patch, recover = window.snapshot_preview, window.patch_preview, window.restore_preview
                shared = {"mail_source": MAIL_ITEM}
                target = {"mail_source": None if s["operation"] == "wall" else MAIL_ITEM}
            g.require(callable(custodian.upload) and callable(patch) and callable(recover)
                      and snapshot(preview_digest=s["preview_digest"], **shared) is True,
                      "Cannot recover shared preview settings")

            def restore_settings():
                return recover(preview_digest=s["preview_digest"], **shared)

            preflight(temporary=False)
            check_lock(g, window)
            try:
                g.require(patch(deployment_digest=s["upload_digest"], **target) is True,
                          "Temporary preview patch not acknowledged")
                preflight(temporary=True)
                check_lock(g, window)
                uid = custodian.upload(
                    ["pages", "deploy", "assets", "--project-name", s["project"],
                     "--branch", s["branch"], "--commit-hash", s["sha"],
                     "--commit-dirty=false", "--no-bundle"], cwd,
                    deployment_digest=s["upload_digest"])
            finally:
                restored = restore(g, window, custodian, s, restore_settings)
            verify(uid, restored)
            check_lock(g, window)
            verified = True
    except g.Refusal:
        raise
    except (Exception, SystemExit):
        raise g.Refusal("Preview operation uncertain. Keep uploads frozen and reconcile") from None
    # A launcher context manager must never turn a suppressed failure into success.
    g.require(verified, "Preview operation incomplete. Keep uploads frozen and reconcile")
    return uid
