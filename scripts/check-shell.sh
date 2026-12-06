#!/bin/bash
#
# scripts/check-shell.sh - bash syntax and shellcheck for ./setup and every tracked *.sh file.
# Needs shellcheck on PATH (brew install shellcheck, or apt-get install shellcheck).
#
# Usage: scripts/check-shell.sh

set -euo pipefail

cd "$(dirname "$0")/.."

command -v shellcheck >/dev/null 2>&1 || {
    echo "shellcheck is required: brew install shellcheck (or apt-get install shellcheck)" >&2
    exit 1
}

scripts=()
while IFS= read -r file; do scripts+=("$file"); done < <(git ls-files -- '*.sh' setup)
[[ ${#scripts[@]} -gt 0 ]] || { echo "No tracked *.sh files found" >&2; exit 1; }

for file in "${scripts[@]}"; do
    bash -n "$file"
done

# -x follows the sourced installer library; -P SCRIPTDIR resolves those paths from each script's own folder.
shellcheck -x -P SCRIPTDIR -s bash "${scripts[@]}"
echo "ok: bash -n and shellcheck passed for ${#scripts[@]} scripts"
