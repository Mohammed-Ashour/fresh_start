#!/bin/bash
#
# scripts/check-repo.sh - repository consistency checks (skills, extensions, README rows,
# manifest, Zed JSONC) and the zsh syntax check of the Powerlevel10k config.
# Needs node and zsh on PATH.
#
# Usage: scripts/check-repo.sh

set -euo pipefail

cd "$(dirname "$0")/.."

node scripts/check-repo.mjs

command -v zsh >/dev/null 2>&1 || { echo "zsh is required to check configs/zsh/p10k.zsh" >&2; exit 1; }
zsh -n configs/zsh/p10k.zsh
echo "ok: zsh -n configs/zsh/p10k.zsh"
