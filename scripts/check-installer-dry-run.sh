#!/bin/bash
#
# scripts/check-installer-dry-run.sh - prove ./setup dry runs change nothing.
#
# Runs the help, list, and dry-run commands for every category and every catalog item, in temporary
# HOME, Pi agent, and skills folders. Commands that could change the machine (brew, curl, sudo, chsh,
# git, pi, ...) are shimmed: they log and fail, so an accidental call fails this check. Only the
# read-only probes `brew list --cask`, `gh auth status` and `pi list` may run. Afterwards the temporary folders
# must still be empty.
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
# pi list is read-only: it prints the configured packages, and none are configured here.
if [[ "$name" == pi && "\$1" == list ]]; then exit 0; fi
exit 97
SHIM
    chmod +x "$SHIMS/$name"
done

export HOME="$HOME_DIR"
export PI_CODING_AGENT_DIR="$PI_DIR"
export PI_SKILLS_DIR="$SKILLS_DIR"
export PATH="$SHIMS:$PATH"

# expect_ok LABEL ARGS...: the command must exit 0, and a dry run must say so.
expect_ok() {
    local label="$1"; shift
    local output="$WORK/out-$RANDOM.txt"
    if ! "$ROOT/setup" "$@" > "$output" 2>&1; then
        echo "FAIL: ./setup $* exited non-zero" >&2
        cat "$output" >&2
        exit 1
    fi
    if [[ " $* " == *" --dry-run "* ]] && ! grep -q "Dry run" "$output"; then
        echo "FAIL: ./setup $* did not announce a dry run" >&2
        cat "$output" >&2
        exit 1
    fi
    echo "ok: $label"
}

# expect_fail STATUS ARGS...: the command must exit with STATUS.
expect_fail() {
    local status="$1"; shift
    local output="$WORK/fail-$RANDOM.txt" code=0
    "$ROOT/setup" "$@" > "$output" 2>&1 || code=$?
    if [[ "$code" != "$status" ]]; then
        echo "FAIL: ./setup $* exited $code, expected $status" >&2
        cat "$output" >&2
        exit 1
    fi
    echo "ok: ./setup $* exits $status"
}

expect_ok "help" --help
expect_ok "list" list
expect_ok "update dry run" update --dry-run

categories="$("$ROOT/setup" --help | sed -n 's/^Categories: //p')"
[[ -n "$categories" ]] || { echo "FAIL: --help lists no categories" >&2; exit 1; }
for category in $categories; do
    expect_ok "list $category" list "$category"
    expect_ok "install $category" install "$category" --dry-run
done
expect_ok "install all" install all --dry-run
expect_ok "--all" --all --dry-run

# Every catalog item on its own, so each item's dry-run path runs.
items="$(awk -F '\t' '!/^#/ && NF > 0 { print $1 }' "$ROOT/lib/catalog.tsv")"
for item in $items; do
    expect_ok "install $item" install "$item" --dry-run
done

expect_fail 2 install not-a-real-item --dry-run
expect_fail 2 --dry-run
expect_fail 2 list not-a-category

unexpected="$(grep -vE '^(brew list --cask |gh auth status|pi list$)' "$LOG" || true)"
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
