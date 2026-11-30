#!/usr/bin/env python3
"""Assemble the customer review package from an exact Git commit and private course PDF."""
import argparse
import hashlib
import json
import re
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def git(*args, cwd=ROOT):
    return subprocess.check_output(["git", *args], cwd=cwd, text=True).strip()


def stage_course(course, source, destination):
    # Read once so validation covers the same bytes that enter the package.
    with source.open("rb") as file:
        data = file.read(course["size"] + 1)
    if len(data) != course["size"] or hashlib.sha256(data).hexdigest() != course["sha256"]:
        raise ValueError("private course PDF differs from its reviewed size or SHA-256")
    destination.write_bytes(data)


def add_review_banner(source):
    stylesheet = "dev-review.css"
    shutil.copyfile(source / "release" / stylesheet, source / stylesheet)
    banner = '<p class="dev-review-banner">Development preview</p>'
    for page in source.glob("*.html"):
        html = page.read_text()
        if html.count("</head>") != 1:
            raise ValueError(f"missing unique head in {page.name}")
        html = html.replace("</head>", f'<link rel="stylesheet" href="/{stylesheet}">\n</head>')
        html, count = re.subn(r'(<a\b[^>]*class="skip-link"[^>]*>[^<]*</a>)',
                              lambda match: match[0] + "\n" + banner, html)
        if count != 1:
            raise ValueError(f"missing unique skip link in {page.name}")
        page.write_text(html)


def build(commit, output, private_input):
    if git("rev-parse", "HEAD") != commit:
        raise ValueError("expected the full SHA of the checked-out release commit")
    if git("status", "--porcelain", "--untracked-files=no"):
        raise ValueError("build from a clean, committed checkout")
    output = output.resolve()
    if output.exists() or output.is_relative_to(ROOT):
        raise ValueError("choose a new output directory outside the checkout")

    # Keep the private input and partial builds in a private, disposable snapshot.
    # A Git archive excludes ignored or untracked files from the site allowlist.
    with tempfile.TemporaryDirectory(prefix=".dev-review-", dir=output.parent) as temp:
        work = Path(temp)
        source = work / "source"
        source.mkdir()
        archive = work / "source.tar"
        git("archive", "--format=tar", "--output", str(archive), commit)
        subprocess.run(["tar", "-xf", str(archive), "-C", str(source)], check=True)
        archive.unlink()
        spec = json.loads((source / "release/dev-course.json").read_text())
        course = spec["course"]
        destination = source / course["asset_path"]
        if destination.exists():
            raise ValueError("the private PDF must remain outside Git")
        stage_course(course, private_input or Path(course["input_path"]), destination)
        subprocess.run([sys.executable, "build.py", "--verify"], cwd=source, check=True)
        rendered = subprocess.check_output([sys.executable, "build.py", "--render-dev-course"], cwd=source)
        (source / spec["page"]).write_bytes(rendered)
        add_review_banner(source)

        subprocess.run(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"], cwd=source, check=True)
        subprocess.run(["npm", "run", "build:site"], cwd=source, check=True)
        package = work / "release"
        package.mkdir(mode=0o700)
        assets = package / "assets"
        (source / "dist").rename(assets)
        routes = assets / "_routes.json"
        worker = assets / "_worker.js"
        # Use Wrangler's ESM output directory. Its deprecated --outfile emits
        # a multipart upload envelope, which is not a deployable _worker.js.
        compiled = work / "compiled"
        subprocess.run([
            "node", "node_modules/wrangler/bin/wrangler.js", "pages", "functions", "build", "functions",
            "--outdir", str(compiled), "--output-routes-path", str(routes),
            "--build-output-directory", str(assets), "--compatibility-date", "2026-07-01",
        ], cwd=source, check=True)
        (compiled / "index.js").rename(source / "release/pages.mjs")
        public_paths = {"/"}
        for asset in assets.rglob("*"):
            if not asset.is_file() or asset.name.startswith("_") or asset.name == "staff.html":
                continue
            path = "/" + asset.relative_to(assets).as_posix()
            public_paths.add(path)
            if path.endswith(".html"):
                public_paths.update([path[:-5], path[:-5] + "/"])
        (source / "release/public-paths.json").write_text(json.dumps(sorted(public_paths)))
        subprocess.run([
            "node_modules/.bin/esbuild", "release/dev-review-worker.mjs", "--bundle",
            "--format=esm", "--platform=browser", "--target=es2022", f"--outfile={worker}",
        ], cwd=source, check=True)
        # Parse the real delivered module before constructing its manifest.
        with worker.open("rb") as module:
            subprocess.run(["node", "--input-type=module", "--check"], stdin=module, check=True)
        config = json.loads(routes.read_text())
        if config["include"] != ["/*"] or config["exclude"] or not worker.stat().st_size:
            raise ValueError("expected a deployable Worker and all-path middleware routes")
        subprocess.run(["node", "tests/dev-review-runtime.mjs", str(assets)], cwd=source, check=True)
        files = {path.relative_to(assets).as_posix(): digest(path)
                 for path in sorted(assets.rglob("*")) if path.is_file()}
        if files[course["asset_path"]] != course["sha256"]:
            raise ValueError("packaged course differs from the private release input")
        manifest = package / "manifest.json"
        manifest.write_text(json.dumps({
            "source_commit": commit, "source_tree": git("rev-parse", f"{commit}^{{tree}}"),
            "rendered_page_before_banner_sha256": hashlib.sha256(rendered).hexdigest(),
            "scope": spec["scope"], "approval": spec["approval"], "course": course,
            "template": spec["template"], "template_sha256": digest(source / "templates" / spec["template"]),
            "middleware_sha256": digest(source / "functions/_middleware.js"),
            "files": files,
        }, indent=2, sort_keys=True) + "\n")
        fingerprint = digest(manifest)
        package.rename(output)
        print(f"{fingerprint}  {output / 'manifest.json'}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("commit", help="full reviewed Git commit SHA")
    parser.add_argument("output", type=Path, help="new private directory outside this repository")
    parser.add_argument("--course", type=Path, help="private PDF, defaults to the reviewed attachment path")
    args = parser.parse_args()
    try:
        build(args.commit, args.output, args.course)
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
