#!/bin/bash
#
# tests/roam.sh - check and test the Pi Roam plugin against the installed Pi Roam app.
#
# Copies this folder to a temp dir, links the app runtime's node_modules there (never into the
# source folder), then runs `pi-roam plugin check`, a type-check, and the Roam tests with the app's
# Node. Skips with exit 0 when Pi Roam is not installed.
#
# Env: PI_ROAM_RUNTIME (default /Applications/Pi Roam.app/Contents/Resources/runtime), TSC.

set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
RT="${PI_ROAM_RUNTIME:-/Applications/Pi Roam.app/Contents/Resources/runtime}"
NODE="$RT/node/bin/node"
CLI="$RT/pi-roam/node_modules/@earendil-works/pi-roam/dist/pi-roam.js"
if [[ ! -x "$NODE" || ! -f "$CLI" ]]; then
    echo "Pi Roam runtime not found at $RT; skipping Roam checks."
    exit 0
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir "$WORK/mistral-vibe"
(cd "$SRC" && tar --exclude node_modules -cf - .) | (cd "$WORK/mistral-vibe" && tar -xf -)
ln -s "$RT/pi-roam/node_modules" "$WORK/mistral-vibe/node_modules"
cd "$WORK/mistral-vibe"

echo "== pi-roam plugin check"
"$NODE" "$CLI" plugin check

TSC="${TSC:-$(command -v tsc || true)}"
if [[ -n "$TSC" ]]; then
    echo "== type-check ($("$TSC" --version))"
    "$TSC" -p tsconfig.json
else
    echo "== type-check skipped: no tsc (set TSC=/path/to/tsc)"
fi

echo "== Roam tests ($("$NODE" --version))"
"$NODE" --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register \
    --test --test-timeout=120000 roam/test/*.test.ts
