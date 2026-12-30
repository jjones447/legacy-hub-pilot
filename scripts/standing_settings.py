"""Protected standing-test settings and evidence for Legacy #174, no provider I/O."""
import json

WALL = "PORTAL_COMMUNITY_WALL_ENABLED"
PRACTICE = "PORTAL_WALL_REHEARSAL_ENABLED"
FEATURES = {
    "ENVIRONMENT": "preview", "CAREGIVER_JOURNEY": "1", "PORTAL_PROFILE_ENABLED": "1",
    "PORTAL_RESPITE_TEST_ENABLED": "1", "PORTAL_SAVED_RESOURCES_ENABLED": "1",
    "PORTAL_SUPPORT_REQUEST_ENABLED": "0", "PORTAL_TEST_INBOX_ENABLED": "1",
    "PORTAL_PREVIEW_MAIL_ENABLED": "true", "NEWSLETTER_PREVIEW_ALLOWLIST": "delivered@resend.dev",
}

# The reviewed receipt pins the four suites, source comparison, operator's
# release.json hash and Engineering disposition. No CLI-supplied substitute.
OFFLINE_DIGEST = "db4f71644e2f52a236c954a0b5f0878d349b2f3ee5eb92e91f6e6e4758c70a2c"
LIMITATIONS = {"hosted_two_member": "untested", "hosted_independent_logout": "untested",
               "mail_provider_acceptance": "unknown", "customer_staff_respite": "not tested",
               "human_walkthrough": "required"}


def check_strategy(g, s, op):
    if s["preview_strategy"] == "locked-solo":
        g.require(op in ("baseline", "solo", "rollback") and s["restore_mail"] is False,
                  "Single install must preserve mail")
    else:
        g.require(s["preview_strategy"] == "locked-restore" and s["restore_mail"] is True
                  and op in ("baseline", "wall", "restore", "rollback"),
                  "Expected approved two-phase scope")


def check_offline(g, args, s):
    if args.operation != "solo":
        g.require(args.offline is None and s.get("offline_digest") is None, "Unexpected offline receipt")
        return
    g.require(args.offline is not None and s["offline_digest"] == OFFLINE_DIGEST,
              "Approved offline receipt required")
    raw = args.offline.read_bytes()
    g.require(g.object_hash(raw) == OFFLINE_DIGEST, "Offline evidence changed")
    proof = json.loads(raw)
    g.require(proof["sha"] == s["sha"] and proof["artifact"] == s["artifact"]
              and proof["tested_source"] == "2fad8637094384311e039de5e3e3564bab3216d9"
              and all(proof[k] == v for k, v in LIMITATIONS.items()),
              "Wrong offline release or artifact")


def check_access(g, config, *, shared, proposed=False):
    # Prefixes label the apps. The launcher compares the full audience privately.
    env = config["env_vars"]
    g.require(env["CF_ACCESS_AUD"] == {"type": "secret_text"} and config["access_aud_verified"] is True
              and config["access_aud_prefix"] == ("09f479f2" if shared else "4f4e1952"),
              "Access audience mismatch")
    staff = "PORTAL_RESPITE_TEST_STAFF_EMAIL"
    if shared:
        g.require(staff not in env, "Unexpected shared Respite Staff setting")
    else:
        g.require(env[staff] == {"type": "secret_text"}
                  and (not proposed or config["respite_staff_verified"] is True),
                  "Respite Staff assignment not verified")
    g.require(all(k not in env for k in ("PORTAL_WALL_REHEARSAL_ADMIN",
              "PORTAL_WALL_REHEARSAL_CAREGIVER_ID", "PORTAL_WALL_REHEARSAL_EMAIL"))
              and env.get(PRACTICE, {"value": "0"})["value"] == "0",
              "Unexpected second login settings")


def check_inventory(g, state, s, defaults, temporary):
    if s["preview_strategy"] != "locked-solo":
        g.require(state["mail_restore_ready"] is True and state["vaultwarden_item_authorized"] is True,
                  "Approved Vaultwarden recovery source not retrievable")
        return
    g.require(state["mail_untouched"] is True, "Unverified mail preservation")
    check_access(g, defaults, shared=not temporary, proposed=temporary)
    if s["operation"] == "rollback":
        return
    visit = state["walkthrough"]
    g.require(visit["approved"] is True and visit["retention_approved"] is True,
              "Standing TEST access approval unverified")
    if s["operation"] == "solo":
        g.require(all(visit[key] is True for key in ("access_admitted", "active_admin", "wall_moderator",
                  "customer_moderator_preserved")), "Walkthrough permissions unverified")
        counts = state["practice"]
        g.require(all(type(counts[k]) is int and counts[k] == v for k, v in (
            ("eligible_pairs", 1), ("reserved_posts", 3), ("visible_practice_posts", 3),
            ("disposable_posts", 3), ("visible_disposable_posts", 3), ("open_sample_reports", 0))),
            "Reserved and disposable samples required")


def check_flags(g, config, s, *, proposed):
    """Check a deployment or its proposed configuration, never project defaults."""
    env = config["env_vars"]
    g.require(config["d1_databases"] == {"LEGACY_DB": {"id": s["database"]}}
              and config["compatibility_date"] == "2026-07-01",
              "Wrong serving database or compatibility date")
    g.require(all(env[k]["value"] == v for k, v in FEATURES.items())
              and env["PORTAL_RESPITE_TEST_ORIGIN"]["value"] == s["origin"]
              and env.get("ALLOW_DEV_CONSOLE", {}).get("value") != "1",
              "Customer-Test feature settings changed")
    mail = "EMAIL_API_KEY" in env
    if mail:
        # Pages redacts secret_text. Presence and authorized custody are separate evidence.
        g.require(env["EMAIL_API_KEY"] == {"type": "secret_text"}, "Expected redacted mail binding")
    flags = tuple(env.get(k, {"value": "0"})["value"] for k in (WALL, PRACTICE))
    mode = {("0", "0", True): "baseline", ("1", "1", False): "wall",
            ("1", "0", True): "restore"}.get((*flags, mail))
    g.require(mode is not None, "Inconsistent Wall, rehearsal or mail settings")
    g.require(config["protected_bindings_verified"] is True and config["respite_matches_inbox"] is True
              and config["respite_role"] == config["inbox_role"] == (
                  "original" if mode == "baseline" else "wall-primary"),
              "Protected settings or approved Staff and Respite owner pairing not verified")
    if s["preview_strategy"] == "locked-solo":
        check_access(g, config, shared=False, proposed=proposed)
        g.require(mode != "wall", "Hosted rehearsal forbidden for solo")
        if mode == "restore":
            return "solo"
    return mode
