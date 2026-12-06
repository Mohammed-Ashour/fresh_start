#!/bin/bash
#
# scripts/check-installer-dry-run.sh - prove the installers' dry runs change nothing.
#
# Runs every category with --dry-run (plus --all --dry-run) in a temporary HOME and
# temporary Pi agent and skills directories. Commands that could change the machine
# (brew, curl, sudo, chsh, git, pi, ...) are shimmed: they log and fail, so an accidental
# call fails the run. Only `brew list --cask` may run. Afterwards the temporary
# directories must still be empty.
#
# Usage: scripts/check-installer-dry-run.sh

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

SHIMS="$WORK/shims"
LOG="$WORK/commands.log"
HOME_DIR="$WORK/home"
PI_DIR="$WORK/pi-agent"
SKILLS_DIR="$WORK/skills"
mkdir -p "$SHIMS" "$HOME_DIR" "$PI_DIR" "$SKILLS_DIR"
: > "$LOG"

for name in brew curl wget sudo chsh open defaults killall launchctl git npm pi gh; do
    cat > "$SHIMS/$name" <<SHIM
#!/bin/bash
echo "$name \$*" >> "$LOG"
# Read-only probes answer "not there": \`brew list --cask\` (nothing installed) and
# \`gh auth status\` (signed out). A real gh would write ~/.local/state/gh/device-id.
if [[ "$name" == brew && "\$1" == list ]]; then exit 1; fi
if [[ "$name" == gh && "\$1" == auth && "\$2" == status ]]; then exit 1; fi
exit 97
SHIM
    chmod +x "$SHIMS/$name"
done

export HOME="$HOME_DIR"
export PI_CODING_AGENT_DIR="$PI_DIR"
export PI_SKILLS_DIR="$SKILLS_DIR"
export PATH="$SHIMS:$PATH"

run() {
    local label="$1"; shift
    local output="$WORK/$label.out"
    if ! "$ROOT/init_macos.sh" "$@" > "$output" 2>&1; then
        echo "FAIL: init_macos.sh $* exited non-zero" >&2
        cat "$output" >&2
        exit 1
    fi
    if ! grep -q "Dry run" "$output"; then
        echo "FAIL: init_macos.sh $* did not announce a dry run" >&2
        cat "$output" >&2
        exit 1
    fi
    echo "ok: init_macos.sh $*"
}

for category in core dev-tools zed productivity kubernetes cli-tools pi-extensions pi-skills; do
    run "$category" --category "$category" --dry-run
done
run all --all --dry-run

unexpected="$(grep -vE '^(brew list --cask |gh auth status)' "$LOG" || true)"
if [[ -n "$unexpected" ]]; then
    echo "FAIL: dry run called commands that can change the machine:" >&2
    echo "$unexpected" >&2
    exit 1
fi

leftovers="$(find "$HOME_DIR" "$PI_DIR" "$SKILLS_DIR" -mindepth 1 -print)"
if [[ -n "$leftovers" ]]; then
    echo "FAIL: dry run wrote files:" >&2
    echo "$leftovers" >&2
    exit 1
fi

echo "Installer dry runs changed nothing."
