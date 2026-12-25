#!/bin/bash
#
# scripts/check-installer-dry-run.sh - prove ./setup dry runs change nothing.
#
# Runs the help, list, and dry-run commands for every category and every catalog item, in temporary
# HOME, Pi agent, and skills folders. Commands that could change the machine (brew, curl, sudo, chsh,
# git, pi, npm, pi-roam, ...) are shimmed: they log and fail, so an accidental call fails this check. Only
# the read-only probes `brew list --cask`, `gh auth status`, `pi list`, `pi-roam list --json` and
# `pi-roam plugin sources --json` may run.
# Afterwards the temporary folders must still be empty. Fixture items (npm dependencies, a git: package, a
# Pi Roam plugin) run from a sandbox copy of setup and lib/ with scripts/fixtures/installer/catalog.tsv.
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
ROAM_DIR="$WORK/roam-plugins"
mkdir -p "$SHIMS" "$HOME_DIR" "$PI_DIR" "$SKILLS_DIR"
: > "$LOG"

for name in brew curl wget sudo chsh open defaults killall launchctl git npm node pi gh pi-roam; do
    cat > "$SHIMS/$name" <<SHIM
#!/bin/bash
echo "$name \$*" >> "$LOG"
# Read-only probes answer "not there": \`brew list --cask\` (nothing installed) and
# \`gh auth status\` (signed out). A real gh would write ~/.local/state/gh/device-id.
if [[ "$name" == brew && "\$1" == list ]]; then exit 1; fi
if [[ "$name" == gh && "\$1" == auth && "\$2" == status ]]; then exit 1; fi
# pi list is read-only: it prints the configured packages, none unless FAKE_PI_LIST names some.
if [[ "$name" == pi && "\$1" == list ]]; then
    for package in \${FAKE_PI_LIST:-}; do printf '  %s\n' "\$package"; done
    exit 0
fi
# pi-roam list is read-only; one Pi, running.
if [[ "$name" == pi-roam && "\$1 \$2" == "list --json" ]]; then echo '{"v":1,"pis":[{"name":"default","state":"running"}]}'; exit 0; fi
# pi-roam plugin sources is read-only: no sources unless FAKE_ROAM_SOURCES holds the JSON.
if [[ "$name" == pi-roam && "\$1 \$2 \$3" == "plugin sources --json" ]]; then
    sources='{"v":1,"sources":[]}'
    [[ -z "\${FAKE_ROAM_SOURCES:-}" ]] || sources="\$FAKE_ROAM_SOURCES"
    printf '%s\n' "\$sources"
    exit 0
fi
exit 97
SHIM
    chmod +x "$SHIMS/$name"
done
# The pi-roam shim is used through PI_ROAM_BIN only; off PATH, a run without it finds no Pi Roam.
mv "$SHIMS/pi-roam" "$SHIMS/fake-pi-roam"

export HOME="$HOME_DIR"
export PI_CODING_AGENT_DIR="$PI_DIR"
export PI_SKILLS_DIR="$SKILLS_DIR"
export PI_ROAM_PLUGINS_DIR="$ROAM_DIR"
export PI_ROAM_BIN="$SHIMS/fake-pi-roam"
export PI_ROAM_APP="$WORK/no-such-app"
export HOMEBREW_PREFIX="$WORK/brew-absent"
# The shims and the system folders only: no /opt/homebrew/bin, no nvm, so no real brew, npm, node or pi.
export PATH="$SHIMS:/usr/bin:/bin:/usr/sbin:/sbin"
# Only fakes may answer for the tools that change a machine. HOMEBREW_PREFIX points at a folder without brew,
# so ./setup never loads a real Homebrew's shellenv (which would put /opt/homebrew/bin first on PATH), and
# PI_ROAM_APP points at no app.
for tool in brew npm node pi pi-roam; do
    found="$(command -v "$tool" || true)"
    case "$found" in
        "" | "$WORK"/*) ;;
        *) echo "FAIL: $tool resolves outside the sandbox: $found" >&2; exit 1 ;;
    esac
done

LAST_OUT=""
# expect_ok LABEL ARGS...: the command must exit 0, and a dry run must say so. Keeps the output in LAST_OUT.
expect_ok() {
    local label="$1"; shift
    local output="$WORK/out-$RANDOM.txt"
    LAST_OUT="$output"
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

# Every catalog item on its own, so each item's dry-run path runs.
items="$(awk -F '\t' '!/^#/ && NF > 0 { print $1 }' "$ROOT/lib/catalog.tsv")"
for item in $items; do
    expect_ok "install $item" install "$item" --dry-run
done

# expect_text TEXT: the last expect_ok output contains TEXT.
expect_text() {
    if ! grep -Fq -- "$1" "$LAST_OUT"; then
        echo "FAIL: \"$1\" is missing from the output" >&2
        cat "$LAST_OUT" >&2
        exit 1
    fi
    echo "ok: output has \"$1\""
}

# A machine without pi or node: the pi item says how it would install, and an extension with no agent
# folder would install after it instead of failing. PATH holds every shim except pi and node.
NOPI="$WORK/shims-without-pi"
NO_AGENT="$WORK/no-pi-agent"
mkdir -p "$NOPI"
for shim in "$SHIMS"/*; do case "${shim##*/}" in pi|node) ;; *) cp "$shim" "$NOPI/" ;; esac; done
PATH="$NOPI:/usr/bin:/bin:/usr/sbin:/sbin" expect_ok "install pi without pi or node" install pi --dry-run
expect_text "Would run: npm install -g --no-audit --no-fund @earendil-works/pi-coding-agent@1.11.0"
expect_text "Would run: brew install node"
PATH="$NOPI:/usr/bin:/bin:/usr/sbin:/sbin" PI_CODING_AGENT_DIR="$NO_AGENT" \
    expect_ok "install an extension without pi or its folder" install latest-model --dry-run
expect_text "would install"
if grep -q "no pi folder" "$LAST_OUT"; then
    echo "FAIL: the extension dry run reports no pi folder although pi would be installed first" >&2
    exit 1
fi
[[ ! -e "$NO_AGENT" ]] || { echo "FAIL: dry run created the pi agent folder" >&2; exit 1; }

# Fixture items in a sandbox repository (this checkout's setup and lib/ with the fixture catalog): the
# npm dependency step is announced, not run.
REPO="$WORK/repo"
mkdir -p "$REPO/scripts"
cp -R "$ROOT/setup" "$ROOT/lib" "$REPO/"
cp -R "$ROOT/scripts/fixtures" "$REPO/scripts/"
cp "$REPO/scripts/fixtures/installer/catalog.tsv" "$REPO/lib/catalog.tsv"
repo_before="$(cd "$REPO" && find . | LC_ALL=C sort)"
ROOT_SAVED="$ROOT"
ROOT="$REPO"
expect_ok "fixture list" list
expect_ok "fixture extension with npm dependencies" install fixture-ext --dry-run
expect_text "Would run: npm ci --omit=dev --no-audit --no-fund --ignore-scripts (in the new copy of $PI_DIR/extensions/fixture-ext)"
expect_ok "fixture git: pi package" install fixture-git-pkg --dry-run
expect_text "would install"
expect_ok "fixture Pi Roam plugin" install roam-fixture --dry-run
expect_text "would install"
expect_text "would apply"
PI_ROAM_BIN="" expect_ok "fixture Pi Roam plugin without Pi Roam" install roam-fixture --dry-run
expect_text "Pi Roam is not installed"
PI_ROAM_BIN="$WORK/no-pi-roam" expect_ok "fixture Pi Roam plugin with a bad PI_ROAM_BIN" install roam-fixture --dry-run
expect_text "is not an executable file"
expect_ok "every fixture item" install all --dry-run
ROOT="$ROOT_SAVED"
[[ "$(cd "$REPO" && find . | LC_ALL=C sort)" == "$repo_before" ]] || { echo "FAIL: a fixture dry run changed the sandbox repository" >&2; exit 1; }
echo "ok: fixture dry runs left the sandbox repository unchanged"

# Replaced third-party plugins: with pi-vibe-acp in pi list and the mistral-vibe-models source in Pi Roam, a
# dry run of their replacements says it would remove them, and only the read-only probes run (any pi remove
# or pi-roam plugin remove would fail the command-log check below).
FAKE_PI_LIST="git:github.com/huaxel/pi-vibe-acp@0123abc npm:pi-web-access@0.48.0" \
    expect_ok "mistral-vibe with pi-vibe-acp configured" install mistral-vibe --dry-run
expect_text "would remove"
expect_text "pi remove git:github.com/huaxel/pi-vibe-acp@0123abc"
FAKE_ROAM_SOURCES='{"v":1,"sources":[{"source":"dir:/Users/x/.local/share/pi-roam-sources/mistral-vibe-models","label":"~/.local/share/pi-roam-sources/mistral-vibe-models","running":{"kind":"dir","path":"/Users/x/.local/share/pi-roam-sources/mistral-vibe-models"},"plugins":["local.mistral-vibe-models"],"state":{"kind":"ready"}}]}' \
    expect_ok "mistral-vibe-roam with the mistral-vibe-models source" install mistral-vibe-roam --dry-run
expect_text "mistral-vibe-models"
expect_text "would remove"
FAKE_PI_LIST="git:github.com/huaxel/pi-vibe-acp" expect_ok "pi-vibe-acp without its replacement" install latest-model --dry-run
if grep -q "pi-vibe-acp" "$LAST_OUT"; then echo "FAIL: pi-vibe-acp is retired although mistral-vibe is neither installed nor planned" >&2; cat "$LAST_OUT" >&2; exit 1; fi
echo "ok: pi-vibe-acp stays without its replacement"

expect_fail 2 install not-a-real-item --dry-run
expect_fail 2 --dry-run
expect_fail 2 list not-a-category

unexpected="$(grep -vE '^(brew list --cask |gh auth status|pi list$|pi --version$|pi-roam list --json$|pi-roam plugin sources --json --pi [a-z]+$)' "$LOG" || true)"
if [[ -n "$unexpected" ]]; then
    echo "FAIL: dry run called commands that can change the machine:" >&2
    echo "$unexpected" >&2
    exit 1
fi

[[ ! -e "$ROAM_DIR" ]] || { echo "FAIL: dry run created the Pi Roam plugins folder" >&2; exit 1; }
leftovers="$(find "$HOME_DIR" "$PI_DIR" "$SKILLS_DIR" -mindepth 1 -print)"
if [[ -n "$leftovers" ]]; then
    echo "FAIL: dry run wrote files:" >&2
    echo "$leftovers" >&2
    exit 1
fi

echo "Installer dry runs changed nothing."
