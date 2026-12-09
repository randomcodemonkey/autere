#!/usr/bin/env bash
# Dev build: compile frontend + backend in the repo, then copy the built
# resources into the running install's home tree:
#   ~/dist          frontend build (vite outDir is already ../../dist)
#   ~/dist-backend  compiled backend (tsc)
#   ~/pi-ext-extra  bundled custom pi extensions (repo extras/)
#
# Usage: ./build-dev.sh [--no-ext]   (skip the extensions copy)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
cd "$here"

npm run build

# extras/ → ~/pi-ext-extra (mirrored copy: remove then copy so deletions in
# the repo propagate; rsync','=',$ semantics are the same thing).
if [[ "${1:-}" != "--no-ext" ]]; then
  rsync -a --delete extras/ ~/pi-ext-extra/
fi
# vite writes frontend to the repo's dist/ (outDir ../../dist) — copy it
# to the running install's ~/dist (tsc outDir dist-backend needs the same
# treatment). node_modules is image-baked and root-owned (rsync --delete
# cannot remove it, and must not): keep it out of the sync.
rsync -a --delete --exclude node_modules dist/ ~/dist/
rsync -a --delete dist-backend/ ~/dist-backend/

# The compiled backend resolves bare imports starting at /home/autere/dist-backend
# (chain: dist-backend/node_modules → ~/node_modules → …). The image's deps live
# in ~/dist/node_modules — NOT in that chain — so put a node_modules where the
# backend actually looks. It sits in $HOME on purpose: rsync --delete on
# dist-backend/ would fight a link inside that tree.
#
# Keep that tree satisfied from the lock: a dependency added since the image was
# built (nodemailer, web-push) is otherwise missing and the backend dies at
# startup with ERR_MODULE_NOT_FOUND. The check is the truth - image-baked trees
# are root-owned, so only install when something actually does not resolve.
cp package.json package-lock.json "$HOME/dist/"
# $HOME/node_modules must BE the link into ~/dist/node_modules: it sits in the
# backend's resolution path, so a real directory there - an "npm install <pkg>"
# run in $HOME by mistake - shadows every runtime dependency, and -n then turns
# the old link into a nested one, which only fails much later and confusingly.
if [ -d "$HOME/node_modules" ] && [ ! -L "$HOME/node_modules" ]; then
  echo "build-dev: $HOME/node_modules is a real directory, not the link to dist/node_modules." >&2
  echo "  Move it into the project that owns it (e.g. ~/code/.tools/<tool>), then re-run." >&2
  exit 1
fi
ln -sfn "$HOME/dist/node_modules" "$HOME/node_modules"

# Every runtime import has to resolve from the tree the backend will use.
runtime_deps_ok() {
  node -e '
const { createRequire } = require("node:module");
const fs = require("node:fs");
const home = process.env.HOME;
const req = createRequire(home + "/dist-backend/backend/index.js");
const { dependencies = {} } = JSON.parse(fs.readFileSync(home + "/dist/package.json", "utf8"));
const missing = Object.keys(dependencies).filter((d) => { try { req.resolve(d); return false; } catch { return true; } });
if (missing.length) { console.error(missing.join(" ")); process.exit(1); }
'
}

if ! runtime_deps_ok; then
  echo "build-dev: refreshing $HOME/dist/node_modules from the lock" >&2
  if ! ( cd "$HOME/dist" && npm ci --omit=dev --no-audit --no-fund ); then
    echo "build-dev: could not write $HOME/dist/node_modules (image-baked, root-owned):" >&2
    echo "  sudo npm ci --omit=dev --prefix $HOME/dist" >&2
  fi
  runtime_deps_ok || { echo "build-dev: runtime deps still unresolved - do not restart yet" >&2; exit 1; }
fi

echo "build-dev done: dist, dist-backend, pi-ext-extra updated"
