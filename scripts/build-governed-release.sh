#!/usr/bin/env bash
set -euo pipefail

release="$1"
sha="$2"
worker="$(mktemp -d)"
trap 'rm -rf "$worker"' EXIT

npm ci --ignore-scripts --no-audit --no-fund
python -m pip install 'jinja2==3.1.6'
python build.py --verify
npm run build:site
mkdir -p "$release"
mv dist "$release/assets"
node node_modules/wrangler/bin/wrangler.js pages functions build \
  --outdir "$worker" --build-output-directory "$release/assets" \
  --output-routes-path "$release/assets/_routes.json" --compatibility-date 2026-07-01
cp "$worker/index.js" "$release/assets/_worker.js"
python scripts/governed_deploy.py seal "$release" "$sha"
