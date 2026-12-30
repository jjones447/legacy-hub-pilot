#!/usr/bin/env python3
"""Release only a reviewed main commit and its sealed Pages artifact."""

import argparse
from datetime import datetime, timedelta, timezone
import hashlib
from itertools import count
import json
import os
from pathlib import Path
import re
import runpy
import select
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"[0-9a-f]{64}")
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
SLUG = re.compile(r"[a-z0-9][a-z0-9-]*")
TABLE = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,127}")
MIGRATION = re.compile(r"[0-9]{4}_[a-z0-9_]+\.sql")
CHECKS = {"node --test", "templates match generated HTML", "People Add DOM controls", "Staff DOM controls"}
STAGING_WORKFLOW = ".github/workflows/legacy-staging.yml"
PROMOTION_WORKFLOW = ".github/workflows/legacy-promote.yml"
TARGETS = {"staging": ("staging", "preview"), "test": ("customer-test", "preview"),
           "production": ("main", "production")}
STANDING_TEST_PROJECT = "legacy-hub"
STANDING_TEST_ORIGIN = "https://customer-test.legacy-hub-5qo.pages.dev"
PRODUCTION_ORIGIN = "https://caregiversanctuary.org"
WRANGLER = Path(__file__).resolve().parents[1] / "node_modules/wrangler/bin/wrangler.js"


class Refusal(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def require(condition, message):
    if not condition:
        raise Refusal(message)


def matched(pattern, value, name):
    require(isinstance(value, str) and pattern.fullmatch(value), f"Invalid {name}")
    return value


def setting(name):
    value = os.environ.get(name, "")
    require(value and value == value.strip(), f"Missing or invalid {name}")
    return value


def object_hash(data):
    return hashlib.sha256(data).hexdigest()


def stable_json(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":")).encode() + b"\n"


def json_request(url, token):
    request = Request(url, headers={"Authorization": f"Bearer {token}", "Accept": "application/json",
                                    "User-Agent": "Legacy-governed-deploy"})
    try:
        with build_opener(NoRedirect).open(request, timeout=25) as result:
            return json.load(result)
    except HTTPError as error:
        raise Refusal(f"Provider read failed with HTTP {error.code}") from None


def github(suffix):
    repo = matched(re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+"), setting("GITHUB_REPOSITORY"), "repository")
    return json_request(f"https://api.github.com/repos/{repo}/{suffix}", setting("GH_TOKEN"))


def cloudflare(suffix, token="LEGACY_CF_PAGES_TOKEN"):
    account = matched(re.compile(r"[a-f0-9]{32}"), setting("CLOUDFLARE_ACCOUNT_ID"), "Cloudflare account")
    return cloudflare_result(f"accounts/{account}/{suffix}", token)


def cloudflare_result(path, token):
    record = json_request(f"https://api.cloudflare.com/client/v4/{path}", setting(token))
    require(record.get("success") is True, "Cloudflare refused provider read")
    return record["result"]


def on_main(sha, latest=False):
    matched(SHA, sha, "release SHA")
    ref = github("git/ref/heads/main")["object"]["sha"]
    if latest:
        require(sha == ref, "Staging run is superseded by a newer main commit")
    elif sha != ref:
        require(github(f"compare/{sha}...{ref}")["status"] == "ahead", "Release SHA is outside main history")


def source_review_bots():
    raw = os.environ.get("LEGACY_SOURCE_REVIEW_BOTS", "")
    entries = json.loads(raw) if raw else []
    require(isinstance(entries, list), "Invalid source reviewer allowlist")
    bots = {}
    for entry in entries:
        require(isinstance(entry, list) and len(entry) == 2, "Invalid source reviewer entry")
        bot_id, login = entry
        matched(re.compile(r"[a-z0-9][a-z0-9-]{0,38}\[bot\]"), login, "source reviewer bot login")
        require(type(bot_id) is int and bot_id > 0 and bot_id not in bots and login not in bots.values(),
                "Invalid or repeated source reviewer bot identity")
        bots[bot_id] = login
    return bots


def require_pull_approval(pull):
    number, author_id = pull["number"], pull["user"]["id"]
    require(type(number) is int and number > 0 and type(author_id) is int, "Invalid merged pull request evidence")
    head = matched(SHA, pull["head"]["sha"], "merged pull request head")
    merged_at = utc(pull["merged_at"])
    bots = source_review_bots()
    opinions = {}
    for page in count(1):
        reviews = github(f"pulls/{number}/reviews?per_page=100&page={page}")
        require(isinstance(reviews, list), "Invalid pull request review evidence")
        # GitHub returns reviews in chronological order. A comment does not
        # replace the reviewer's last approval or request for changes.
        for review in reviews:
            user = review.get("user") or {}
            reviewer_id = user.get("id")
            if (type(reviewer_id) is int and reviewer_id != author_id and user.get("type") in {"User", "Bot"}
                    and review["state"] in {"APPROVED", "CHANGES_REQUESTED", "DISMISSED"}):
                opinions[reviewer_id] = review
        if len(reviews) < 100:
            break

    approved = False
    for reviewer_id, review in opinions.items():
        state = review["state"]
        if state == "DISMISSED":
            continue
        if state == "APPROVED" and (review.get("commit_id") != head or utc(review["submitted_at"]) > merged_at):
            continue
        user = review["user"]
        if user["type"] == "Bot":
            if reviewer_id not in bots or bots[reviewer_id] != user.get("login"):
                continue
        else:
            if review.get("author_association") not in {"OWNER", "MEMBER", "COLLABORATOR"}:
                continue
            login = matched(re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}"), user["login"], "reviewer login")
            role = github(f"collaborators/{login}/permission")
            if role.get("permission") not in {"admin", "write"} or (role.get("user") or {}).get("id") != reviewer_id:
                continue
        require(state != "CHANGES_REQUESTED", "Merged pull request has an outstanding request for changes")
        approved = True
    require(approved, "Merged pull request needs an effective pre-merge approval of its exact head")


def reviewed_main(sha, wait=False):
    on_main(sha, latest=wait)
    repo = setting("GITHUB_REPOSITORY")
    pulls = github(f"commits/{sha}/pulls?per_page=100")
    matches = [p for p in pulls if p.get("merged_at") and p.get("merge_commit_sha") == sha
               and p["base"]["ref"] == "main" and p["base"]["repo"]["full_name"] == repo]
    require(len(matches) == 1,
            "Release SHA must be the result of a merged main pull request")
    require_pull_approval(matches[0])
    for attempt in range(30 if wait else 1):
        runs = github(f"commits/{sha}/check-runs?filter=latest&per_page=100")["check_runs"]
        selected = {c["name"]: c for c in runs if c["name"] in CHECKS and c["head_sha"] == sha
                    and c["app"]["slug"] == "github-actions"}
        require(all(c["status"] != "completed" or c["conclusion"] == "success" for c in selected.values()),
                "A required exact-SHA CI check failed")
        if set(selected) == CHECKS and all(c["conclusion"] == "success" for c in selected.values()):
            return
        if wait and attempt < 29:
            time.sleep(10)
    raise Refusal("Four green exact-SHA CI checks are required")


def artifact_hashes(root):
    require(root.is_dir() and not root.is_symlink(), "Missing or invalid asset directory")
    paths = sorted(root.rglob("*"))
    require(all(not p.is_symlink() and (p.is_file() or p.is_dir()) for p in paths), "Unsupported artifact entry")
    files = {str(p.relative_to(root)): object_hash(p.read_bytes()) for p in paths if p.is_file()}
    require({"_worker.js", "_routes.json", "index.html", "portal.html"} <= set(files), "Incomplete Pages bundle")
    require(not any(Path(name).suffix in {".sql", ".toml", ".py"} or Path(name).name.startswith(".env")
                    for name in files), "Private file in Pages assets")
    return files


def seal(root, sha):
    matched(SHA, sha, "release SHA")
    require(subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip() == sha, "Wrong checkout")
    (root / "release.json").write_bytes(stable_json({"sha": sha, "assets": artifact_hashes(root / "assets")}))


def verified_artifact(root, sha):
    raw = (root / "release.json").read_bytes()
    require(json.loads(raw) == {"sha": sha, "assets": artifact_hashes(root / "assets")}, "Release artifact mismatch")
    return object_hash(raw)


def verified_run(run_id, workflow, event, sha=None):
    matched(re.compile(r"[1-9][0-9]{0,18}"), run_id, "workflow run ID")
    run = github(f"actions/runs/{run_id}")
    repo = setting("GITHUB_REPOSITORY")
    require(run.get("id") == int(run_id) and run.get("path", "").split("@", 1)[0] == workflow
            and run.get("event") == event and run.get("head_branch") == "main"
            and run.get("conclusion") == "success" and run.get("status") == "completed"
            and run.get("repository", {}).get("full_name") == repo
            and run.get("head_repository", {}).get("full_name") == repo
            and (sha is None or run.get("head_sha") == sha), "Run is not the required successful same-repository workflow")
    return run


def verified_receipt(path, target, sha, fingerprint, run_id):
    record = json.loads(path.read_bytes())
    require("standing_test_version" not in record, "Standing TEST cannot be promoted")
    require(record.get("target") == target and record.get("sha") == sha and record.get("artifact") == fingerprint
            and record.get("run_id") == run_id, "Promotion receipt does not match the selected artifact and run")
    matched(UUID, record.get("deployment"), "previous promotion deployment")
    utc(record["verified_at"])
    return record


def utc(value):
    result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(result.tzinfo is not None, "Timestamp must include timezone")
    return result.astimezone(timezone.utc)


def approval(comment_id, sha, test, artifact, plan):
    matched(re.compile(r"[1-9][0-9]{0,18}"), comment_id, "customer approval comment ID")
    comment = github(f"issues/comments/{comment_id}")
    expected = (f"Legacy production approval\nrelease={sha}\ntest={test['deployment']}\n"
                f"artifact={artifact}\nmigrations={object_hash(stable_json(plan))}")
    require(comment.get("id") == int(comment_id) and comment.get("user", {}).get("type") == "User"
            and comment.get("user", {}).get("login", "").lower() == setting("LEGACY_PROD_APPROVER").lower()
            and comment.get("body", "").strip() == expected
            and utc(comment["created_at"]) >= utc(test["verified_at"]),
            "Customer approval must be an exact, authorized comment after TEST acceptance")


def branch_deployment(path, target, project=None):
    branch, environment = TARGETS[target]
    if project is None:
        project = cloudflare(path)
    if environment == "production":
        selected = project.get("canonical_deployment")
        return deployment_by_id(path, selected["id"]) if selected else None
    host = f"https://{branch}.{project['subdomain']}"
    for page in range(1, 21):
        deployments = cloudflare(f"{path}/deployments?env=preview&per_page=25&page={page}")
        selected = next((d for d in deployments if host in (d.get("aliases") or [])), None)
        if selected:
            return deployment_by_id(path, selected["id"])
        if len(deployments) < 25:
            return None
    raise Refusal("Could not locate the stable preview alias in Pages history")


def deployment_by_id(path, deployment_id):
    matched(UUID, deployment_id, "Pages deployment ID")
    return cloudflare(f"{path}/deployments/{deployment_id}")


def refuse_customer_test_auth_in_production(env_vars):
    require(not any(key.startswith(("PORTAL_CUSTOMER_TEST_QA_", "NEWSLETTER_CUSTOMER_TEST_QA_")) for key in (env_vars or {})),
            "Customer-Test QA authentication settings must be absent in production")


def provider_binding(project, target, database, origin):
    branch, environment = TARGETS[target]
    require(project.get("source") is None and project.get("production_branch") == "main", "Expected a Direct Upload project with main production")
    domain = project.get("subdomain", "")
    require(re.fullmatch(r"[a-z0-9-]+\.pages\.dev", domain), "Invalid Pages subdomain")
    configs = project["deployment_configs"]
    refuse_customer_test_auth_in_production(configs["production"].get("env_vars"))
    require(configs["preview"]["d1_databases"]["LEGACY_DB"]["id"] != configs["production"]["d1_databases"]["LEGACY_DB"]["id"],
            "Preview and production D1 bindings must be distinct")
    cfg = configs[environment]
    require(cfg["d1_databases"]["LEGACY_DB"]["id"] == database and cfg["compatibility_date"] == "2026-07-01"
            and cfg["env_vars"]["ENVIRONMENT"]["value"] == environment, "Configured Pages binding or environment differs")
    host = urlsplit(origin).hostname or ""
    require(origin == f"https://{host}" and re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+", host),
            "Invalid Pages smoke origin")
    if target == "test":
        require(host == f"{branch}.{domain}", "Origin does not match the customer TEST Pages alias")
    else:
        if target == "production":
            require(origin == PRODUCTION_ORIGIN, "Production smoke origin must match the canonical site")
        require(not host.endswith(".pages.dev") and host in project.get("domains", []),
                "Origin does not match a registered Pages custom domain")
    return branch, environment


def verified_staging_alias(path, project, origin):
    host = urlsplit(origin).hostname
    alias = f"staging.{project['subdomain']}"
    domain = cloudflare(f"{path}/domains/{host}")
    require(domain.get("name") == host and domain.get("status") == "active", "Staging custom domain is not active in Pages")
    identifier = re.compile(r"[a-f0-9]{32}")
    zone = matched(identifier, setting("LEGACY_CF_DNS_ZONE_ID"), "staging DNS zone")
    record_id = matched(identifier, setting("LEGACY_CF_DNS_RECORD_ID"), "staging DNS record ID")
    record = cloudflare_result(f"zones/{zone}/dns_records/{record_id}", "LEGACY_CF_DNS_READ_TOKEN")
    require(isinstance(record, dict) and record.get("id") == record_id and record.get("type") == "CNAME"
            and record.get("name") == host and record.get("proxied") is True
            and record.get("content", "").rstrip(".") == alias,
            "Staging custom domain is not proxied to the exact preview branch")
    return f"https://{alias}"


def confirmed_deployment(record, sha, branch, environment, database):
    meta = (record or {}).get("deployment_trigger", {}).get("metadata", {})
    require(record and record.get("environment") == environment and record.get("latest_stage", {}).get("status") == "success"
            and meta.get("commit_hash") == sha and meta.get("branch") == branch
            and record.get("d1_databases", {}).get("LEGACY_DB", {}).get("id") == database,
            "Installed source, binding or deployment success could not be verified")
    if environment == "production":
        refuse_customer_test_auth_in_production(record.get("env_vars"))
    return matched(UUID, record["id"], "deployment ID")


def recheck_target(path, target, project, rollback, database, origin):
    latest = cloudflare(path)
    require(latest["id"] == project["id"] and latest["name"] == project["name"]
            and latest["deployment_configs"] == project["deployment_configs"], "Pages project or configuration changed during preflight")
    branch, environment = provider_binding(latest, target, database, origin)
    installed = branch_deployment(path, target, latest) or {}
    require(installed.get("id") == rollback and installed.get("environment") == environment
            and installed.get("latest_stage", {}).get("status") == "success"
            and installed.get("deployment_trigger", {}).get("metadata", {}).get("branch") == branch
            and installed.get("d1_databases", {}).get("LEGACY_DB", {}).get("id") == database,
            "Target alias or rollback deployment changed during preflight")


def wrangler(args, cwd, token):
    env = {**os.environ, "CLOUDFLARE_API_TOKEN": setting(token), "CI": "true", "WRANGLER_SEND_METRICS": "false"}
    # Other environment credentials are for different steps, not subprocesses.
    for name in ("LEGACY_CF_PAGES_TOKEN", "LEGACY_CF_D1_TOKEN", "LEGACY_CF_R2_READ_TOKEN",
                 "LEGACY_CF_DNS_READ_TOKEN", "GH_TOKEN"):
        env.pop(name, None)
    result = subprocess.run(["node", str(WRANGLER), *args], cwd=cwd, env=env, capture_output=True, timeout=240)
    require(result.returncode == 0, "Wrangler command failed; reconcile provider state before retrying")


def backup_prefix(now):
    cutoff = now.replace(hour=3, minute=0, second=0, microsecond=0)
    if now < cutoff:
        cutoff -= timedelta(days=1)
    return f"legacy-hub/{cutoff.date()}", cutoff


def verify_backup(get, now):
    prefix, cutoff = backup_prefix(now)
    raw = get(f"{prefix}/manifest.json", 65536)
    manifest = json.loads(raw)
    verify = manifest.get("integrity", {})
    snapshot = manifest.get("snapshot", {})
    require(manifest.get("version") == 1 and cutoff <= utc(manifest["timestamp"]) <= now
            and snapshot.get("mechanism") == "d1-bounded-typed-read-batch-v3"
            and verify.get("algorithm") == "SHA-256" and verify.get("encoding") == "utf-8", "Latest nightly backup manifest is not verified v3")
    matched(DIGEST, snapshot.get("catalog_sha256"), "backup catalog SHA-256")
    tables, entries = manifest["tables"], verify["tables"]
    require(isinstance(tables, dict) and 0 < len(tables) <= 32 and "caregiver" in tables
            and set(tables) == set(entries), "Backup manifest table set is invalid")
    require(all(type(n) is int and 0 <= n <= 4096 for n in tables.values())
            and sum(tables.values()) == manifest["total_rows"], "Backup row counts are invalid")
    total_size = 0
    for name, count in tables.items():
        matched(TABLE, name, "backup table")
        entry = entries[name]
        size = entry["bytes"]
        key = f"{prefix}/{name}.json"
        require(entry["key"] == key and type(size) is int and size >= 2, "Backup table metadata is invalid")
        total_size += size
        require(total_size <= 8 * 1024 * 1024, "Backup exceeds the worker manifest bound")
        data = get(key, size)
        require(len(data) == size and object_hash(data) == entry["sha256"], "Backup table hash or size mismatch")
        rows = json.loads(data)
        require(isinstance(rows, list) and len(rows) == count, "Backup table row count mismatch")
    return object_hash(raw)


def backup_from_r2():
    bucket = matched(SLUG, setting("LEGACY_BACKUP_BUCKET"), "backup bucket")
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "object"

        def fetch(key, maximum):
            path.unlink(missing_ok=True)
            wrangler(["r2", "object", "get", f"{bucket}/{key}", "--remote", "--file", str(path)], tmp, "LEGACY_CF_R2_READ_TOKEN")
            require(path.stat().st_size <= maximum, "Backup object exceeds expected size")
            return path.read_bytes()

        return verify_backup(fetch, datetime.now(timezone.utc))


def additive_sql(raw):
    # The reviewed plan accepts ordinary table/index creation and added columns.
    # Triggers, data statements and arbitrary SQLite scripts need a separate release.
    text = re.sub(r"(?m)^\s*--[^\n]*", "", raw.decode("utf-8")).strip()
    require(text and len(text) <= 65536 and "/*" not in text and "\x00" not in text, "Invalid additive SQL")
    start = re.compile(r"^(?:CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[\w\"]+\s*\(|"
                       r"CREATE\s+(?:UNIQUE\s+)?INDEX\s+|ALTER\s+TABLE\s+[\w\"]+\s+ADD\s+(?:COLUMN\s+)?)", re.I)
    blocked = re.compile(r"\b(SELECT|INSERT|UPDATE|DELETE|DROP|REPLACE|TRIGGER|PRAGMA|ATTACH|DETACH|VACUUM|RENAME)\b", re.I)
    statements = []
    statement = ""
    for char in text:
        statement += char
        if char == ";" and sqlite3.complete_statement(statement):
            value = statement.strip()
            require(start.match(value) and not blocked.search(value), "SQL is outside the supported additive subset")
            statements.append(value)
            statement = ""
    require(not statement.strip() and statements and len(statements) <= 32, "Additive SQL must end with complete statements")


def migration_plan(source, value):
    entries = json.loads(value)
    require(isinstance(entries, list) and len(entries) <= 12, "Invalid migration plan")
    names, files = [], {}
    for item in entries:
        require(isinstance(item, dict) and set(item) == {"name", "sha256"}, "Invalid migration entry")
        name = matched(MIGRATION, item["name"], "migration name")
        require(name not in names, "Duplicate migration")
        names.append(name)
        raw = subprocess.check_output(["git", "show", f"{source}:schema/{name}"])
        require(object_hash(raw) == matched(DIGEST, item["sha256"], "migration SHA-256"), "Migration bytes differ from approved plan")
        additive_sql(raw)
        files[name] = raw
    require(names == sorted(names), "Migrations must be listed in deterministic filename order")
    return entries, files


def apply_migrations(database, files):
    if not files:
        return
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "migrations").mkdir()
        for name, raw in files.items():
            (root / "migrations" / name).write_bytes(raw)
        config = {"name": "legacy-approved-migrations", "compatibility_date": "2026-07-01",
                  "d1_databases": [{"binding": "LEGACY_DB", "database_name": setting("LEGACY_D1_NAME"),
                                    "database_id": database, "migrations_dir": "migrations"}]}
        (root / "wrangler.json").write_bytes(stable_json(config))
        wrangler(["d1", "migrations", "apply", "LEGACY_DB", "--remote", "--config", "wrangler.json"], tmp, "LEGACY_CF_D1_TOKEN")


def test_access():
    """Consume one bounded JSON message from a custodian pipe, never an env secret."""
    error = "Missing or invalid TEST Access input"
    try:
        fd = int(os.environ.get("LEGACY_TEST_ACCESS_FD", ""))
        require(fd >= 3 and stat.S_ISFIFO(os.fstat(fd).st_mode), error)
        with os.fdopen(fd, "rb", buffering=0) as pipe:
            deadline = time.monotonic() + 5
            data = bytearray()
            while True:
                remaining = deadline - time.monotonic()
                require(remaining > 0 and select.select([pipe], [], [], remaining)[0], error)
                chunk = pipe.read(4097 - len(data))
                if chunk == b"":
                    break
                data.extend(chunk)
                require(len(data) <= 4096, error)
        pair = json.loads(data)
        require(isinstance(pair, dict) and set(pair) == {"client_id", "client_secret"}, error)
        require(all(isinstance(v, str) and re.fullmatch(r"[!-~]{1,1024}", v) for v in pair.values()), error)
        return pair["client_id"], pair["client_secret"]
    except (OSError, ValueError, TypeError, OverflowError, RecursionError):
        raise Refusal(error) from None


def verify_test_body(route, result):
    if route == "/api/events":
        body = result.read(1048577)
        require(len(body) <= 1048576, "Oversized TEST events response")
        try:
            payload = json.loads(body)
        except (ValueError, RecursionError):
            raise Refusal("Invalid TEST events response") from None
        require(isinstance(payload, dict) and payload.get("ok") is True and isinstance(payload.get("events"), list),
                "Unexpected TEST events response")
    else:
        titles = {"/": b"Legacy Home & Respite Care Foundation", "/portal": b"Caregiver Portal",
                  "/profile": b"My Caregiver Profile"}
        require(b"<title>" + titles[route] in result.read(8192), f"Unexpected TEST page for {route}")


def smoke(origin, staging_alias=None, *, access=None):
    opener = build_opener(NoRedirect)
    headers = {"User-Agent": "Mozilla/5.0 (Legacy release smoke)"}
    if access is not None:
        require(staging_alias is None and setting("LEGACY_CF_PAGES_PROJECT") == STANDING_TEST_PROJECT
                and origin == setting("LEGACY_DEPLOY_ORIGIN")
                and origin == STANDING_TEST_ORIGIN,
                "Access restricted to the verified standing TEST origin")
        headers.update({"CF-Access-Client-Id": access[0], "CF-Access-Client-Secret": access[1]})
    for route in ("/", "/portal", "/profile", "/api/events"):
        if staging_alias and not route.startswith("/api/"):
            try:
                with opener.open(Request(staging_alias + route, headers=headers), timeout=30):
                    raise Refusal(f"Missing canonical staging redirect for {route}")
            except HTTPError as redirect:
                require(redirect.code == 308 and redirect.headers.get("Location") == origin + route,
                        f"Unexpected canonical staging redirect for {route}")
        request = Request(origin + route, headers=headers)
        try:
            result = opener.open(request, timeout=30)
        except HTTPError as error:
            target = urlsplit(error.headers.get("Location", ""))
            if (error.code in (301, 302, 307, 308) and not target.netloc and not target.scheme
                    and target.path in (route.removesuffix(".html") + ".html", route + "/")):
                result = opener.open(Request(origin + target.path, headers=request.headers), timeout=30)
            else:
                raise Refusal(f"Smoke failed for {route}: HTTP {error.code}") from None
        with result:
            content_type = "application/json" if route.startswith("/api/") else "text/html"
            require(result.status == 200 and result.headers.get_content_type() == content_type,
                    f"Unexpected response for {route}")
            if access is not None:
                verify_test_body(route, result)
            else:
                require(result.read(1), f"Unexpected response for {route}")


def deploy(args):
    target, sha = args.target, matched(SHA, args.sha, "release SHA")
    artifact = verified_artifact(args.artifact, sha)
    require((args.artifact / "assets/profile.html").is_file(), "Release does not contain the /profile smoke route")
    reviewed_main(sha)
    project_name = matched(SLUG, setting("LEGACY_CF_PAGES_PROJECT"), "Pages project")
    database = matched(UUID, setting("LEGACY_D1_ID"), "environment D1 UUID")
    origin = setting("LEGACY_DEPLOY_ORIGIN")
    path = f"pages/projects/{project_name}"
    project = cloudflare(path)
    require(project.get("name") == project_name, "Wrong Pages project")
    branch, environment = provider_binding(project, target, database, origin)
    before = branch_deployment(path, target, project)
    rollback = matched(UUID, (before or {}).get("id"), "existing rollback deployment")
    require(before["latest_stage"]["status"] == "success", "Current rollback deployment is not successful")
    preview_db = project["deployment_configs"]["preview"]["d1_databases"]["LEGACY_DB"]["id"]
    if target != "staging":
        verified_run(args.stage_run, STAGING_WORKFLOW, "push", sha)
        receipt = verified_receipt(args.stage_receipt, "staging", sha, artifact, args.stage_run)
        stage = deployment_by_id(path, receipt["deployment"])
        require(confirmed_deployment(stage, sha, "staging", "preview", preview_db) == receipt["deployment"],
                "Verified staging deployment no longer exists with its original binding")
    result = {"sha": sha, "target": target, "artifact": artifact, "rollback": rollback, "origin": origin,
              "run_id": setting("GITHUB_RUN_ID")}
    if target == "production":
        verified_run(args.test_run, PROMOTION_WORKFLOW, "workflow_dispatch")
        test = verified_receipt(args.test_receipt, "test", sha, artifact, args.test_run)
        require(confirmed_deployment(branch_deployment(path, "test"), sha, "customer-test", "preview", preview_db)
                == test["deployment"], "Customer TEST alias no longer matches its approval target")
        plan, files = migration_plan(sha, args.migrations)
        approval(args.approval, sha, test, artifact, plan)
        result["backup_manifest_sha256"] = backup_from_r2()
        db = cloudflare(f"d1/database/{database}", "LEGACY_CF_D1_TOKEN")
        require(db["uuid"] == database and db["name"] == setting("LEGACY_D1_NAME"), "Production migration target mismatch")
        bookmark = cloudflare(f"d1/database/{database}/time_travel/bookmark", "LEGACY_CF_D1_TOKEN")
        require(bool(bookmark.get("bookmark")), "Pre-apply D1 bookmark unavailable")
        result["d1_bookmark"] = bookmark["bookmark"]
        result["migration_plan_sha256"] = object_hash(stable_json(plan))
        # Save recovery evidence before an operation whose result could be uncertain.
        args.receipt.write_bytes(stable_json(result))
        require(confirmed_deployment(branch_deployment(path, "test"), sha, "customer-test", "preview", preview_db)
                == test["deployment"], "Customer TEST changed during verification")
        approval(args.approval, sha, test, artifact, plan)
        recheck_target(path, target, project, rollback, database, origin)
        apply_migrations(database, files)
    else:
        args.receipt.write_bytes(stable_json(result))
    staging_alias = None
    with tempfile.TemporaryDirectory() as tmp:
        assets = Path(tmp) / "dist"
        shutil.copytree(args.artifact / "assets", assets)
        if target == "staging":
            staging_alias = verified_staging_alias(path, project, origin)
            on_main(sha, latest=True)
        recheck_target(path, target, project, rollback, database, origin)
        wrangler(["pages", "deploy", "dist", "--project-name", project_name, "--branch", branch,
                  "--commit-hash", sha, "--commit-dirty=false", "--no-bundle"], tmp, "LEGACY_CF_PAGES_TOKEN")
    result["deployment"] = confirmed_deployment(branch_deployment(path, target), sha, branch, environment, database)
    if staging_alias:
        result["staging_alias"] = staging_alias
    args.receipt.write_bytes(stable_json(result))
    if staging_alias:
        verified_staging_alias(path, project, origin)
    smoke(origin, staging_alias)
    if staging_alias:
        require(confirmed_deployment(branch_deployment(path, target), sha, branch, environment, database)
                == result["deployment"], "Staging deployment changed during smoke verification")
        verified_staging_alias(path, project, origin)
    result["verified_at"] = datetime.now(timezone.utc).isoformat()
    args.receipt.write_bytes(stable_json(result))
    print(f"{target} {sha} deployed as {result['deployment']}; rollback {rollback}")


def main(*, custodian=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    check = commands.add_parser("check")
    check.add_argument("sha")
    check.add_argument("--wait", action="store_true")
    run = commands.add_parser("verify-run")
    run.add_argument("target", choices=("staging", "test"))
    run.add_argument("run_id")
    run.add_argument("--sha")
    build = commands.add_parser("seal")
    build.add_argument("root", type=Path)
    build.add_argument("sha")
    trial = commands.add_parser("standing-test", help="Isolated preview only. Use --plan for offline inspection.")
    trial.add_argument("operation", choices=("baseline", "wall", "restore", "solo", "rollback"))
    trial.add_argument("artifact", type=Path)
    trial.add_argument("receipt", type=Path, help="New file outside the sealed release")
    trial.add_argument("--baseline", type=Path, help="Verified first Wall-off receipt")
    trial.add_argument("--rehearsal", type=Path, help="Verified Wall installation receipt for restore")
    trial.add_argument("--offline", type=Path, help="Pinned offline two-member receipt for solo only")
    trial.add_argument("--plan", type=Path, help="Offline scope and inventory snapshot, never uploads")
    promote = commands.add_parser("deploy")
    promote.add_argument("target", choices=TARGETS)
    promote.add_argument("sha")
    promote.add_argument("artifact", type=Path)
    promote.add_argument("receipt", type=Path)
    promote.add_argument("--stage-run")
    promote.add_argument("--stage-receipt", type=Path)
    promote.add_argument("--test-run")
    promote.add_argument("--test-receipt", type=Path)
    promote.add_argument("--approval")
    promote.add_argument("--migrations", default="[]")
    args = parser.parse_args()
    try:
        require(custodian is None or args.command == "standing-test",
                "The TEST launcher cannot run promotion or release commands")
        if args.command == "check":
            reviewed_main(args.sha, args.wait)
        elif args.command == "verify-run":
            if args.target == "staging":
                verified_run(args.run_id, STAGING_WORKFLOW, "push", matched(SHA, args.sha, "release SHA"))
            else:
                verified_run(args.run_id, PROMOTION_WORKFLOW, "workflow_dispatch")
        elif args.command == "seal":
            seal(args.root, args.sha)
        elif args.command == "standing-test":
            # Resolve the reviewed sibling even with Python safe-path mode enabled.
            module = runpy.run_path(str(Path(__file__).resolve().with_name("standing_test.py")))
            module["run"](sys.modules[__name__], args, custodian)
        else:
            deploy(args)
    except Refusal as error:
        raise SystemExit(str(error)) from None
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
        raise SystemExit("Release input or provider evidence invalid; reconcile before retrying") from None


if __name__ == "__main__":
    main()
