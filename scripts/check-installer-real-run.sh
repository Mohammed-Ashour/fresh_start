#!/bin/bash
#
# scripts/check-installer-real-run.sh - run ./setup for real in temporary folders, with shimmed commands.
#
# Unlike check-installer-dry-run.sh, the installs really happen: files are copied, config lines are
# appended, and the state files are written. The machine is kept out of it:
#   - HOME, PI_CODING_AGENT_DIR, and PI_SKILLS_DIR point into a temporary folder;
#   - PATH holds only the shims and the system folders, and Homebrew is absent (no brew anywhere);
#   - curl, git, pi, gh, and chsh are shims. They log every call. curl prints a tiny installer when
#     CURL_MODE=ok and fails (offline) otherwise; git clone creates the folder; pi keeps a package list.
# The checks: an offline Homebrew download fails, reports its skipped brew items, and does not touch
# .zprofile; a skill installs with no pi agent folder; a config line is appended to a file without a
# trailing newline; a re-run reports up to date; retired auto-mode is removed even when everything
# else is current; and the replaced pi-vibe-acp package and mistral-vibe-models Roam source are removed
# only once mistral-vibe / mistral-vibe-roam is installed (a dry run, a failed removal, and a stopped Pi
# Roam change nothing). Both install from their git source, and the folders that earlier versions copied
# are removed once that worked, put back when it did not, and kept when edited (unless --force).
#
# Fixture items from scripts/fixtures/installer run in a sandbox copy of setup and lib/: junk files are
# never copied or hashed, npm dependencies install into the staged copy, a git: pi package installs
# through pi, and a Pi Roam plugin installs, updates, keeps local edits, and runs pi-roam apply only when
# Pi Roam is running (a hint otherwise).
#
# Usage: scripts/check-installer-real-run.sh        (macOS: needs /bin/bash and the system tools)

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

SHIMS="$WORK/shims"
STATE="$WORK/state"
LOG="$WORK/commands.log"
HOME_DIR="$WORK/home"
PI_DIR="$WORK/pi-agent"
SKILLS_DIR="$WORK/skills"
ROAM_DIR="$WORK/config/pi/plugins"
BREW_PREFIX="$WORK/brew-absent"
mkdir -p "$SHIMS" "$STATE" "$HOME_DIR"
: > "$LOG"

# Shims. Each logs its arguments to $SHIM_LOG first. Unknown uses exit 97, so an unexpected call fails.
cat > "$SHIMS/curl" <<'SHIM'
#!/bin/bash
echo "curl $*" >> "$SHIM_LOG"
if [[ "${CURL_MODE:-fail}" != ok ]]; then
    echo "curl: (6) Could not resolve host (offline shim)" >&2
    exit 6
fi
for url in "$@"; do last="$url"; done
case "$last" in
    *ohmyzsh*) printf '%s\n' 'mkdir -p "$HOME/.oh-my-zsh" && touch "$HOME/.oh-my-zsh/oh-my-zsh.sh"' ;;
    *) exit 22 ;;
esac
SHIM
cat > "$SHIMS/git" <<'SHIM'
#!/bin/bash
echo "git $*" >> "$SHIM_LOG"
if [[ "$1" == clone ]]; then
    for dest in "$@"; do last="$dest"; done
    mkdir -p "$last" && touch "$last/powerlevel10k.zsh-theme"
    exit $?
fi
exit 97
SHIM
cat > "$SHIMS/pi" <<'SHIM'
#!/bin/bash
echo "pi $*" >> "$SHIM_LOG"
case "$1" in
    --version)
        # The version the last npm install -g put in place, else the catalog pin.
        if [[ -s "$SHIM_STATE/pi-version" ]]; then cat "$SHIM_STATE/pi-version"; else echo 1.11.0; fi
        exit 0
        ;;
    list)
        if [[ -s "$SHIM_STATE/pi-packages" ]]; then sed 's/^/  /' "$SHIM_STATE/pi-packages"; else echo "No packages installed."; fi
        exit 0
        ;;
    install)
        # PI_INSTALL_MODE=fail: the install fails and nothing is listed.
        [[ "${PI_INSTALL_MODE:-ok}" != fail ]] || { echo "Error: simulated install failure" >&2; exit 1; }
        echo "$2" >> "$SHIM_STATE/pi-packages"
        echo "Installed $2"
        exit 0
        ;;
    remove)
        # PI_REMOVE_MODE=fail: the removal fails and the package stays.
        [[ "${PI_REMOVE_MODE:-ok}" != fail ]] || { echo "Error: simulated remove failure" >&2; exit 1; }
        grep -Fxv -- "$2" "$SHIM_STATE/pi-packages" > "$SHIM_STATE/pi-packages.tmp" || true
        mv "$SHIM_STATE/pi-packages.tmp" "$SHIM_STATE/pi-packages"
        echo "Removed $2"
        exit 0
        ;;
esac
exit 97
SHIM
# npm shim: a global install of the pi package puts a pi shim in $SHIM_STATE/npm-global/bin; a local
# ci or install logs its folder and creates node_modules there (or fails when NPM_MODE=fail).
cat > "$SHIMS/npm" <<'SHIM'
#!/bin/bash
echo "npm $* (in ${PWD##*/})" >> "$SHIM_LOG"
if [[ "$1" == install && "$2" == -g ]]; then
    mkdir -p "$SHIM_STATE/npm-global/bin"
    cp "$SHIM_DIR/pi" "$SHIM_STATE/npm-global/bin/pi"
    for spec in "$@"; do last="$spec"; done
    echo "${last##*@}" > "$SHIM_STATE/pi-version"
    exit 0
fi
[[ "$1 $2" == "prefix -g" ]] && { echo "$SHIM_STATE/npm-global"; exit 0; }
case "$1" in
    ci|install)
        [[ "${NPM_MODE:-ok}" != fail ]] || { echo "npm ERR! simulated failure" >&2; exit 1; }
        if [[ "${NPM_MODE:-ok}" == hang ]]; then
            mkdir -p node_modules/half-done
            touch "$SHIM_STATE/npm-hanging"
            sleep 30
            exit 1
        fi
        mkdir -p node_modules/fixture-dep && echo "module.exports = 1;" > node_modules/fixture-dep/index.js
        exit 0
        ;;
esac
exit 97
SHIM
# Fake pi-roam, used through PI_ROAM_BIN (or the fake app below); its name keeps it off PATH. PI_ROAM_PIS lists
# the Pis as name:state words (default "default:running"). `list --json` prints them like the real CLI, or
# fails when PI_ROAM_LIST=fail (an older CLI); `status` answers for the default Pi and, like the real CLI,
# exits 1 with "not running" when it is stopped; `apply --pi NAME` logs. `plugin sources --json --pi NAME`
# prints the sources in $SHIM_STATE/roam-sources ("source plugin" lines; roam-sources-NAME for a Pi other than
# default) in the real CLI's JSON shape, for a running Pi: a git: source is keyed without its @ref, which only
# the label has. `plugin remove SOURCE --pi NAME` drops that line, or fails when PI_ROAM_REMOVE=fail.
# `plugin install SOURCE --yes --pi NAME` adds a line. Like the real CLI (1.12) it exits 0 and changes nothing
# for a repository that is listed at any ref, and it refuses a source whose plugin a folder in the plugins folder
# claims, judged by the last `apply` (roam-applied-NAME). PI_ROAM_INSTALL_FAIL names a "NAME" or "NAME@ref" whose
# install fails; PI_ROAM_INSTALL=noisy installs but exits 1, as for an unrelated broken plugin.
cat > "$SHIMS/fake-pi-roam" <<'SHIM'
#!/bin/bash
echo "pi-roam $*" >> "$SHIM_LOG"
pis="${PI_ROAM_PIS:-default:running}"
case "$1" in
    list)
        [[ "${PI_ROAM_LIST:-ok}" != fail ]] || exit 1
        printf '{"v":1,"pis":['
        sep=""
        for pi in $pis; do
            printf '%s{"name":"%s","state":"%s","port":8799,"dataDir":"/tmp/x"}' "$sep" "${pi%%:*}" "${pi#*:}"
            sep=","
        done
        printf ']}\n'
        exit 0
        ;;
    status)
        state=stopped
        for pi in $pis; do [[ "${pi%%:*}" == default ]] && state="${pi#*:}"; done
        if [[ "$state" == running ]]; then echo "running on port 8799"; exit 0; fi
        echo "not running"
        exit 1
        ;;
    apply)
        [[ "$2" == --pi && -n "$3" ]] || exit 97
        ls "$PI_ROAM_PLUGINS_DIR" > "$SHIM_STATE/roam-applied-$3" 2>/dev/null
        exit 0
        ;;
    plugin)
        case "$2" in
            sources) target="$5"; [[ "$3 $4" == "--json --pi" ]] || exit 97 ;;
            remove) target="$5"; [[ -n "$3" && "$4" == --pi ]] || exit 97 ;;
            install) target="$6"; [[ -n "$3" && "$4 $5" == "--yes --pi" ]] || exit 97 ;;
            *) exit 97 ;;
        esac
        [[ -n "$target" ]] || exit 97
        state=stopped
        for pi in $pis; do [[ "${pi%%:*}" == "$target" ]] && state="${pi#*:}"; done
        [[ "$state" == running ]] || { echo "pi-roam: not running" >&2; exit 1; }
        file="$SHIM_STATE/roam-sources"
        [[ "$target" == default ]] || file="$file-$target"
        touch "$file"
        key_of() { case "$1" in git:*@*) echo "${1%@*}" ;; *) echo "$1" ;; esac; }
        if [[ "$2" == sources ]]; then
            printf '{"v":1,"sources":['
            sep=""
            while read -r source plugin; do
                [[ -n "$source" ]] || continue
                printf '%s{"source":"%s","label":"%s","listing":{"layer":"app","file":null,"shadows":[]},"pinned":false,"running":{"kind":"dir","path":"%s"},"wanted":null,"plugins":["%s"],"boundary":[],"state":{"kind":"ready"},"update":null}' \
                    "$sep" "$(key_of "$source")" "${source#dir:}" "${source#dir:}" "$plugin"
                sep=","
            done < "$file"
            printf ']}\n'
            exit 0
        fi
        if [[ "$2" == install ]]; then
            while read -r source plugin; do
                [[ "$(key_of "$source")" == "$(key_of "$3")" ]] && { echo "$(key_of "$3") is a plugin source already"; exit 0; }
            done < "$file"
            case "${PI_ROAM_INSTALL_FAIL:-}" in
                "$target"|"$target@${3##*@}") echo "failed: simulated install failure" >&2; exit 1 ;;
            esac
            if grep -qx mistral-vibe-roam "$SHIM_STATE/roam-applied-$target" 2>/dev/null; then
                echo "refused: $3: plugin.json: \"local.mistralvibe\" is also claimed by $PI_ROAM_PLUGINS_DIR/mistral-vibe-roam/roam: remove or rename one of them" >&2
                exit 1
            fi
            echo "$3 local.mistralvibe" >> "$file"
            echo "installed $3"
            [[ "${PI_ROAM_INSTALL:-ok}" != noisy ]] || { echo "server  local.other  failed"; exit 1; }
            exit 0
        fi
        [[ "${PI_ROAM_REMOVE:-ok}" != fail ]] || { echo "pi-roam: simulated remove failure" >&2; exit 1; }
        while read -r source plugin; do
            [[ "$source" == "$3" || "$(key_of "$source")" == "$3" ]] || echo "$source $plugin"
        done < "$file" > "$file.tmp"
        mv "$file.tmp" "$file"
        exit 0
        ;;
esac
exit 97
SHIM
cat > "$SHIMS/node" <<'SHIM'
#!/bin/bash
echo "node $*" >> "$SHIM_LOG"
exit 97
SHIM
cat > "$SHIMS/gh" <<'SHIM'
#!/bin/bash
echo "gh $*" >> "$SHIM_LOG"
[[ "$1 $2" == "auth status" ]] && exit 1
exit 97
SHIM
for name in chsh sudo; do
    cat > "$SHIMS/$name" <<SHIM
#!/bin/bash
echo "$name \$*" >> "\$SHIM_LOG"
exit 97
SHIM
done
# cp shim: fails when CP_MODE=fail, otherwise passes through to the real cp.
cat > "$SHIMS/cp" <<'SHIM'
#!/bin/bash
echo "cp $*" >> "$SHIM_LOG"
if [[ "${CP_MODE:-ok}" == fail ]]; then
    echo "cp: simulated copy failure" >&2
    exit 1
fi
exec /bin/cp "$@"
SHIM
chmod +x "$SHIMS"/*

# A sandbox repository for the fixture items: this checkout's setup and lib/, with the fixture catalog.
# The fixture checks add junk files to it, never to this checkout.
REPO="$WORK/repo"
mkdir -p "$REPO/scripts"
/bin/cp -R "$ROOT/setup" "$ROOT/lib" "$REPO/"
/bin/cp -R "$ROOT/scripts/fixtures" "$REPO/scripts/"
/bin/cp "$REPO/scripts/fixtures/installer/catalog.tsv" "$REPO/lib/catalog.tsv"
FIXTURES="$REPO/scripts/fixtures/installer"

export HOME="$HOME_DIR"
export PI_CODING_AGENT_DIR="$PI_DIR"
export PI_SKILLS_DIR="$SKILLS_DIR"
export PI_ROAM_PLUGINS_DIR="$ROAM_DIR"
export HOMEBREW_PREFIX="$BREW_PREFIX"
export SHIM_LOG="$LOG" SHIM_STATE="$STATE" SHIM_DIR="$SHIMS"
export PATH="$SHIMS:/usr/bin:/bin:/usr/sbin:/sbin"
export PI_ROAM_APP="$WORK/no-such-app"
unset ZSH_CUSTOM PI_ROAM_BIN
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

[[ -z "$(command -v brew || true)" ]] || { echo "FAIL: brew is on the test PATH" >&2; exit 1; }

OUT=""
SETUP="$ROOT/setup"
# run_setup LABEL STATUS ARGS...: runs $SETUP, requires STATUS as its exit status, keeps the output in OUT.
run_setup() {
    local label="$1" want="$2" code=0
    shift 2
    OUT="$WORK/out-$RANDOM.txt"
    "$SETUP" "$@" > "$OUT" 2>&1 || code=$?
    if [[ "$code" != "$want" ]]; then
        echo "FAIL: $label: ./setup $* exited $code, expected $want" >&2
        cat "$OUT" >&2
        exit 1
    fi
    echo "ok: $label"
}

# expect_text TEXT LABEL: the last run's output contains TEXT.
expect_text() {
    if ! grep -Fq -- "$1" "$OUT"; then
        echo "FAIL: $2: \"$1\" is missing from the output" >&2
        cat "$OUT" >&2
        exit 1
    fi
    echo "ok: $2"
}

# expect_file FILE TEXT LABEL: FILE contains the whole line TEXT.
expect_file() {
    if ! grep -Fxq -- "$2" "$1" 2>/dev/null; then
        echo "FAIL: $3: line \"$2\" is missing from $1" >&2
        exit 1
    fi
    echo "ok: $3"
}

# expect_row NAME TEXT LABEL: the last run's output has a row for NAME that contains TEXT.
expect_row() {
    if ! grep -Fq -- "$2" < <(grep -F -- " $1 " "$OUT"); then
        echo "FAIL: $3: no \"$1\" row with \"$2\"" >&2
        cat "$OUT" >&2
        exit 1
    fi
    echo "ok: $3"
}

expect_log() {
    if ! grep -Fq -- "$1" "$LOG"; then
        echo "FAIL: $2: no \"$1\" in the command log" >&2
        cat "$LOG" >&2
        exit 1
    fi
    echo "ok: $2"
}

# 1. Offline Homebrew: the download fails, so brew items are skipped with one line, and nothing is appended.
export CURL_MODE=fail
run_setup "offline Homebrew: dry run lists the download without running it" 0 install bat --dry-run
[[ ! -e "$HOME_DIR/.zprofile" ]] || { echo "FAIL: dry run wrote .zprofile" >&2; exit 1; }
run_setup "offline Homebrew: install fails and the run exits 1" 1 install bat
expect_text "Skipped 1 item(s) because homebrew failed: bat" "brew items are skipped with one reason"
expect_log "curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh" "Homebrew installer was downloaded first"
[[ ! -e "$HOME_DIR/.zprofile" ]] || { echo "FAIL: .zprofile was written after a failed Homebrew install" >&2; exit 1; }
[[ ! -e "$BREW_PREFIX/bin/brew" ]] || { echo "FAIL: a brew binary appeared" >&2; exit 1; }
echo "ok: no shellenv line was appended to .zprofile"

# 1b. Probes: macOS ships /bin/zsh and the /usr/bin/git stub, which are not the brew formulas.
OUT="$WORK/out-probes.txt"
PATH="/usr/bin:/bin:/usr/sbin:/sbin" "$ROOT/setup" list core > "$OUT" 2>&1 || { echo "FAIL: list core exited non-zero" >&2; cat "$OUT" >&2; exit 1; }
expect_row zsh "installed" "macOS /bin/zsh counts as zsh"
if grep -Fq "not installed" < <(grep -F " zsh " "$OUT"); then echo "FAIL: zsh shows not installed although /bin/zsh exists" >&2; cat "$OUT" >&2; exit 1; fi
expect_row git "not installed" "the /usr/bin/git stub does not count as the git formula"

# 1c. The pi CLI installs as an npm global when it is missing; node is already there (a shim here).
NOPI="$WORK/shims-without-pi"
mkdir -p "$NOPI"
for shim in "$SHIMS"/*; do [[ "${shim##*/}" == pi ]] || /bin/cp "$shim" "$NOPI/"; done
OUT="$WORK/out-pi.txt"
PATH="$NOPI:$STATE/npm-global/bin:/usr/bin:/bin:/usr/sbin:/sbin" "$ROOT/setup" install pi > "$OUT" 2>&1 \
    || { echo "FAIL: install pi exited non-zero" >&2; cat "$OUT" >&2; exit 1; }
expect_log "npm install -g --no-audit --no-fund @earendil-works/pi-coding-agent@1.11.0" "pi installs from its pinned npm spec"
[[ -x "$STATE/npm-global/bin/pi" ]] || { echo "FAIL: pi was not installed" >&2; exit 1; }
if grep -q "homebrew" "$OUT"; then echo "FAIL: node on PATH should not pull in Homebrew" >&2; cat "$OUT" >&2; exit 1; fi
echo "ok: an installed node does not bring Homebrew along"

# 1c2. An installed pi that is not the pinned version shows an update, and installing it updates pi.
# Two pi commands are on PATH now (the shim and the npm global one), which gets a warning.
echo 0.73.1 > "$STATE/pi-version"
OUT="$WORK/out-pi-old.txt"
PATH="$SHIMS:$STATE/npm-global/bin:/usr/bin:/bin:/usr/sbin:/sbin" "$ROOT/setup" list core > "$OUT" 2>&1 \
    || { echo "FAIL: list core exited non-zero" >&2; cat "$OUT" >&2; exit 1; }
expect_row pi "update available" "an old pi shows an update"
expect_text "Several pi commands are on PATH. ./setup uses the first, $SHIMS/pi (0.73.1); also found: $STATE/npm-global/bin/pi" "several pi commands get a warning that names the one used"
OUT="$WORK/out-pi-update.txt"
PATH="$SHIMS:/usr/bin:/bin:/usr/sbin:/sbin" "$ROOT/setup" install pi > "$OUT" 2>&1 \
    || { echo "FAIL: updating pi exited non-zero" >&2; cat "$OUT" >&2; exit 1; }
expect_row pi "updated" "installing an old pi updates it to the pin"
[[ "$(cat "$STATE/pi-version")" == 1.11.0 ]] || { echo "FAIL: pi was not updated to the pin" >&2; exit 1; }

# 1d. A missing machine item still brings its requirements: without node, pi pulls in node and Homebrew.
# Homebrew's download fails (offline), so node and pi are skipped with that reason.
NONODE="$WORK/shims-without-node"
mkdir -p "$NONODE"
for shim in "$SHIMS"/*; do case "${shim##*/}" in pi|node) ;; *) /bin/cp "$shim" "$NONODE/" ;; esac; done
OUT="$WORK/out-nonode.txt"
code=0
PATH="$NONODE:/usr/bin:/bin:/usr/sbin:/sbin" "$ROOT/setup" install pi > "$OUT" 2>&1 || code=$?
[[ "$code" == 1 ]] || { echo "FAIL: install pi without node exited $code, expected 1" >&2; cat "$OUT" >&2; exit 1; }
expect_text "Skipped 2 item(s) because homebrew failed: node, pi" "missing node brings Homebrew, and its failure skips node and pi"

# 2. Oh My Zsh and Powerlevel10k from downloaded scripts; a config file without a trailing newline.
printf 'font-size = 14' > "$HOME_DIR/ghostty-config.tmp"
mkdir -p "$HOME_DIR/.config/ghostty"
mv "$HOME_DIR/ghostty-config.tmp" "$HOME_DIR/.config/ghostty/config"
export CURL_MODE=ok
run_setup "Oh My Zsh, Powerlevel10k, and Ghostty keybinds install" 0 install powerlevel10k ghostty-keybinds
[[ -f "$HOME_DIR/.oh-my-zsh/oh-my-zsh.sh" ]] || { echo "FAIL: Oh My Zsh was not installed" >&2; exit 1; }
echo "ok: Oh My Zsh installed from the downloaded script"
expect_file "$HOME_DIR/.config/ghostty/config" "font-size = 14" "the existing line is kept on its own line"
expect_file "$HOME_DIR/.config/ghostty/config" 'keybind = "ctrl+shift+r=reload_config"' "the keybind is appended on a new line"
expect_file "$HOME_DIR/.zshrc" 'ZSH_THEME="powerlevel10k/powerlevel10k"' "the theme is set in .zshrc"

# 3. A skill with no pi agent folder: the dry run and the install both succeed, and the skill creates its folder.
[[ ! -e "$PI_DIR" ]] || { echo "FAIL: the test starts with a pi agent folder" >&2; exit 1; }
run_setup "skill dry run with no pi agent folder exits 0" 0 install grill-me --dry-run
run_setup "skill install with no pi agent folder exits 0" 0 install grill-me
[[ -f "$SKILLS_DIR/grill-me/SKILL.md" ]] || { echo "FAIL: grill-me was not copied" >&2; exit 1; }
[[ ! -e "$PI_DIR" ]] || { echo "FAIL: a skill install created the pi agent folder" >&2; exit 1; }
echo "ok: skill installed into its own folder; the pi agent folder was not created"

# 4. Extension, prompt adoption, and the pinned package. The prompt is an identical copy from an earlier installer.
mkdir -p "$PI_DIR/prompts"
cp "$ROOT/pi-extensions/prompts/commit.md" "$PI_DIR/prompts/commit.md"
run_setup "extension, identical prompt, and pi-web-access install" 0 install latest-model commit-prompt mini-agents
[[ -f "$PI_DIR/extensions/latest-model/index.ts" || -d "$PI_DIR/extensions/latest-model" ]] || { echo "FAIL: latest-model was not copied" >&2; exit 1; }
echo "ok: latest-model copied"
expect_file "$PI_DIR/prompts/.fresh-start-state" "$(printf 'commit.md\t%s' "$(shasum -a 256 "$ROOT/pi-extensions/prompts/commit.md" | awk '{print $1}')")" "the identical prompt is adopted with a state record"
expect_log "pi install npm:pi-web-access@0.48.0" "the pinned package is installed through pi"

# 5. Re-run: everything is current, but an old auto-mode extension is still present and must be removed.
mkdir -p "$PI_DIR/extensions/auto-mode"
printf 'export default {};\n' > "$PI_DIR/extensions/auto-mode/index.ts"
run_setup "re-run with auto-mode present exits 0" 0 install latest-model grill-me commit-prompt mini-agents
expect_text "up to date" "current items report up to date"
expect_text "auto-mode" "auto-mode is reported"
[[ ! -e "$PI_DIR/extensions/auto-mode" ]] || { echo "FAIL: auto-mode was not removed" >&2; exit 1; }
echo "ok: auto-mode removed although everything else is current"
expect_text "already set up" "pi-web-access is already set up (pi list shows it)"
installs="$(grep -c '^pi install ' "$LOG" || true)"
[[ "$installs" == 1 ]] || { echo "FAIL: pi install ran $installs times, expected once" >&2; exit 1; }
echo "ok: pi-web-access was not reinstalled"

# 6. Update reports up to date, and the summary uses update wording.
run_setup "update exits 0" 0 update
expect_text "Up to date" "update summary uses its own wording"

# 6b. Forced overwrite with a failing copy preserves the old item (atomic update).
cp -R "$PI_DIR/extensions/latest-model" "$WORK/latest-model-backup"
export CP_MODE=fail
run_setup "forced overwrite with failing copy exits 1" 1 install latest-model --force
expect_text "copy failed" "copy failure is reported"
[[ -f "$PI_DIR/extensions/latest-model/index.ts" ]] || { echo "FAIL: old latest-model was removed after copy failure" >&2; exit 1; }
diff -r "$WORK/latest-model-backup" "$PI_DIR/extensions/latest-model" >/dev/null 2>&1 || { echo "FAIL: old latest-model was modified after copy failure" >&2; exit 1; }
for leftover in "$PI_DIR"/{.staging,extensions}/.latest-model.{tmp,old}.*; do
    if [[ -e "$leftover" || -L "$leftover" ]]; then
        echo "FAIL: temporary path was not cleaned up: $leftover" >&2
        exit 1
    fi
done
unset CP_MODE
echo "ok: failed copy preserved the old item and cleaned up temporary paths"

# 6c. Junk files: a Finder .DS_Store or a Python cache in an installed copy is not a local change.
touch "$SKILLS_DIR/grill-me/.DS_Store"
mkdir -p "$SKILLS_DIR/grill-me/__pycache__"
touch "$SKILLS_DIR/grill-me/__pycache__/x.cpython-312.pyc"
run_setup "list with junk in an installed skill exits 0" 0 list pi-skills
expect_row grill-me "up to date" "junk in an installed copy is not a local change"

# 6d. A third-party pi package that a catalog item replaced (RETIRED_PI_PACKAGES: pi-vibe-acp, replaced by
# mistral-vibe) is removed once the replacement is installed, with or without an @ref, from git or npm.
OLD_GIT="git:github.com/huaxel/pi-vibe-acp@0123abc"
OLD_NPM="npm:@juanbenjumea/pi-vibe-acp@0.3.1"
printf '%s\n%s\n' "$OLD_GIT" "$OLD_NPM" >> "$STATE/pi-packages"
pi_removes() { grep -c '^pi remove ' "$LOG" || true; }
expect_pi_removes() {
    [[ "$(pi_removes)" == "$1" ]] || { echo "FAIL: $2: pi remove ran $(pi_removes) times, expected $1" >&2; cat "$OUT" >&2; exit 1; }
    echo "ok: $2"
}
# Neither installed nor planned: the old package stays.
run_setup "pi run without mistral-vibe exits 0" 0 install latest-model
expect_pi_removes 0 "pi-vibe-acp stays while mistral-vibe is neither installed nor planned"
# A dry run says what it would remove and changes nothing.
run_setup "mistral-vibe dry run exits 0" 0 install mistral-vibe --dry-run
expect_row pi-vibe-acp "would remove" "the dry run says it would remove pi-vibe-acp"
expect_pi_removes 0 "the dry run removes nothing"
VIBE_SOURCE="git:github.com/Mohammed-Ashour/pi-mistral-vibe@v0.1.0"
if grep -Fxq "$VIBE_SOURCE" "$STATE/pi-packages"; then echo "FAIL: the dry run installed mistral-vibe" >&2; exit 1; fi
# Installed in this run, but the removal fails: a warning, not a failed run.
PI_REMOVE_MODE=fail run_setup "mistral-vibe with a failing pi remove exits 0" 0 install mistral-vibe
expect_row mistral-vibe "installed" "mistral-vibe installs"
expect_log "pi install $VIBE_SOURCE" "mistral-vibe installs from its pinned git source"
[[ ! -e "$PI_DIR/extensions/mistral-vibe" ]] || { echo "FAIL: mistral-vibe was copied into the extensions folder" >&2; exit 1; }
expect_text "pi remove $OLD_GIT failed" "a failed pi remove is a warning"
expect_file "$STATE/pi-packages" "$OLD_GIT" "the old package is still listed after a failed removal"
# Installed, but not in this run's plan: an old package the user put back stays.
run_setup "run with mistral-vibe installed but not planned exits 0" 0 install latest-model
expect_row latest-model "up to date" "everything else is up to date"
expect_pi_removes 2 "pi-vibe-acp stays while mistral-vibe is installed but not in the plan"
# Planned again and up to date (the re-run case): both sources are removed.
run_setup "re-run with mistral-vibe installed exits 0" 0 install latest-model mistral-vibe
expect_row mistral-vibe "already set up" "mistral-vibe is already set up"
expect_row pi-vibe-acp "removed" "pi-vibe-acp is removed when the plan has an installed mistral-vibe"
expect_log "pi remove $OLD_GIT" "the git: source with its ref is removed"
expect_log "pi remove $OLD_NPM" "the npm: source with its version is removed"
expect_text "Next: run /reload in pi" "a removal asks for /reload"
expect_file "$STATE/pi-packages" "npm:pi-web-access@0.48.0" "other pi packages stay"
if grep -q "pi-vibe-acp" "$STATE/pi-packages"; then echo "FAIL: pi-vibe-acp is still listed" >&2; exit 1; fi
# Installed in this run: removed in the same run.
forget_line() { grep -Fxv -- "$1" "$2" > "$2.tmp" || true; mv "$2.tmp" "$2"; }
forget_line "$VIBE_SOURCE" "$STATE/pi-packages"
echo "git:github.com/huaxel/pi-vibe-acp" >> "$STATE/pi-packages"
run_setup "mistral-vibe install with pi-vibe-acp present exits 0" 0 install mistral-vibe
expect_row mistral-vibe "installed" "mistral-vibe installs again"
expect_row pi-vibe-acp "removed" "pi-vibe-acp is removed in the run that installs mistral-vibe"
expect_pi_removes 5 "pi remove ran once per old source and attempt"

# 6e. The folder that earlier versions of this repository copied (RETIRED_COPIES) goes once the package is in.
# old_copy DIR NAME: such a copy, with the state line its install recorded.
old_copy() {
    rm -rf "${1:?}/$2"
    mkdir -p "$1/$2/core"
    printf 'old copy\n' > "$1/$2/index.ts"
    printf 'old engine\n' > "$1/$2/core/index.ts"
    if [[ -f "$1/.fresh-start-state" ]]; then
        awk -F '\t' -v key="$2" '$1 != key' "$1/.fresh-start-state" > "$1/.state.tmp"
        mv "$1/.state.tmp" "$1/.fresh-start-state"
    fi
    printf '%s\t%s\n' "$2" "$(cd "$ROOT" && /bin/bash -c 'source lib/pi-items.sh; hash_item "$1"' _ "$1/$2")" >> "$1/.fresh-start-state"
}
expect_copy() { [[ -f "$1/index.ts" ]] || { echo "FAIL: $2: $1 is gone" >&2; cat "$OUT" >&2; exit 1; }; echo "ok: $2"; }
expect_no_copy() {
    [[ ! -e "$1/$2" ]] || { echo "FAIL: $3: $1/$2 is still there" >&2; cat "$OUT" >&2; exit 1; }
    if grep -q "^$2	" "$1/.fresh-start-state"; then echo "FAIL: $3: the state line is still there" >&2; exit 1; fi
    echo "ok: $3"
}
OLD_EXT="$PI_DIR/extensions"
old_copy "$OLD_EXT" mistral-vibe
forget_line "$VIBE_SOURCE" "$STATE/pi-packages"
PI_INSTALL_MODE=fail run_setup "mistral-vibe with a failing pi install exits 1" 1 install mistral-vibe
expect_copy "$OLD_EXT/mistral-vibe" "a failed pi install keeps the old copy"
run_setup "mistral-vibe over an old copy exits 0" 0 install mistral-vibe
expect_row mistral-vibe "removed" "the old copy's removal has a row"
expect_no_copy "$OLD_EXT" mistral-vibe "the old copy and its state line are removed after the install"
grep -q '^latest-model	' "$OLD_EXT/.fresh-start-state" || { echo "FAIL: another item's state line went too" >&2; exit 1; }
expect_text "Next: run /reload in pi" "the migration asks for /reload"
# The package was installed by hand next to the old copy: the copy still goes.
old_copy "$OLD_EXT" mistral-vibe
run_setup "installed mistral-vibe next to an old copy exits 0" 0 install mistral-vibe
expect_row mistral-vibe "already set up" "the package is already set up"
expect_no_copy "$OLD_EXT" mistral-vibe "the old copy next to an installed package is removed"
# An edited copy, or one without a state line, is kept, and the package that would clash with it is not installed.
old_copy "$OLD_EXT" mistral-vibe
echo 'my edit' >> "$OLD_EXT/mistral-vibe/index.ts"
run_setup "installed mistral-vibe next to an edited copy exits 0" 0 install mistral-vibe
expect_text "has local changes, so it was kept" "an edited copy next to the package gets a warning"
expect_copy "$OLD_EXT/mistral-vibe" "an edited copy next to the package is kept"
forget_line "$VIBE_SOURCE" "$STATE/pi-packages"
installs_before="$(grep -c '^pi install ' "$LOG")"
run_setup "mistral-vibe over an edited copy exits 0" 0 install mistral-vibe
expect_row mistral-vibe "local changes, kept" "an edited copy is kept without --force"
expect_copy "$OLD_EXT/mistral-vibe" "the edited copy is still there"
[[ "$(grep -c '^pi install ' "$LOG")" == "$installs_before" ]] || { echo "FAIL: the package was installed next to an edited copy" >&2; exit 1; }
echo "ok: the package is not installed next to an edited copy"
run_setup "list with an edited copy exits 0" 0 list pi-extensions
expect_row mistral-vibe "local changes" "list shows the edited copy"
run_setup "mistral-vibe over an edited copy with --force exits 0" 0 install mistral-vibe --force
expect_row mistral-vibe "installed" "--force installs the package"
expect_no_copy "$OLD_EXT" mistral-vibe "--force removes the edited copy"

# 7a. Junk in the repository is never copied. The sandbox repository's fixture extension gets junk first.
SETUP="$REPO/setup"
mkdir -p "$FIXTURES/fixture-ext/__pycache__" "$FIXTURES/fixture-ext/node_modules/left-behind" "$FIXTURES/fixture-ext/lib/__pycache__"
touch "$FIXTURES/fixture-ext/.DS_Store" "$FIXTURES/fixture-ext/__pycache__/a.pyc" "$FIXTURES/fixture-ext/node_modules/left-behind/index.js"
printf 'export const x = 1;\n' > "$FIXTURES/fixture-ext/lib/util.ts"
touch "$FIXTURES/fixture-ext/lib/__pycache__/b.pyc" "$FIXTURES/fixture-ext/lib/stray.pyc"
run_setup "fixture extension with junk in the repository installs" 0 install fixture-ext
[[ -f "$PI_DIR/extensions/fixture-ext/index.ts" && -f "$PI_DIR/extensions/fixture-ext/lib/util.ts" ]] || { echo "FAIL: fixture-ext was not copied" >&2; exit 1; }
junk="$(cd "$PI_DIR/extensions/fixture-ext" && find . \( -name .DS_Store -o -name __pycache__ -o -name left-behind -o -name '*.pyc' \) -print)"
[[ -z "$junk" ]] || { echo "FAIL: junk was copied into the installed extension:" >&2; echo "$junk" >&2; exit 1; }
echo "ok: junk in the repository was not copied"
run_setup "fixture extension re-run exits 0" 0 install fixture-ext
expect_row fixture-ext "up to date" "junk in the repository does not change the hash"

# 7b. npm dependencies: installed in the staged copy with `npm ci --omit=dev` (a lockfile ships), never in
# the repository; node_modules does not count in the hash; a failed npm run keeps the installed copy.
expect_log "npm ci --omit=dev --no-audit --no-fund --ignore-scripts (in .fixture-ext.tmp." "npm ci ran in the staged copy"
[[ -f "$PI_DIR/extensions/fixture-ext/node_modules/fixture-dep/index.js" ]] || { echo "FAIL: dependencies were not installed" >&2; exit 1; }
[[ ! -e "$FIXTURES/fixture-ext/node_modules/fixture-dep" ]] || { echo "FAIL: npm ran in the repository" >&2; exit 1; }
echo "ok: dependencies installed into the copy, not the repository"
ci_runs="$(grep -c '^npm ci ' "$LOG" || true)"
[[ "$ci_runs" == 1 ]] || { echo "FAIL: npm ci ran $ci_runs times, expected once (the re-run was up to date)" >&2; exit 1; }
echo "ok: an up-to-date copy does not run npm again"
export NPM_MODE=fail
run_setup "forced reinstall with a failing npm exits 1" 1 install fixture-ext --force
expect_text "npm ci failed" "the npm failure is reported"
[[ -f "$PI_DIR/extensions/fixture-ext/node_modules/fixture-dep/index.js" ]] || { echo "FAIL: the installed copy changed after npm failed" >&2; exit 1; }
[[ -z "$(ls -A "$PI_DIR/.staging" 2>/dev/null)" ]] || { echo "FAIL: staged copies were left behind" >&2; ls -A "$PI_DIR/.staging" >&2; exit 1; }
echo "ok: a failed npm run kept the installed copy and cleaned up"
unset NPM_MODE
# Without npm, an item with dependencies fails and the installed copy stays.
NONPM="$WORK/shims-without-npm"
mkdir -p "$NONPM"
for shim in "$SHIMS"/*; do [[ "${shim##*/}" == npm ]] || /bin/cp "$shim" "$NONPM/"; done
OUT="$WORK/out-nonpm.txt"
code=0
PATH="$NONPM:/usr/bin:/bin:/usr/sbin:/sbin" "$SETUP" install fixture-ext --force > "$OUT" 2>&1 || code=$?
[[ "$code" == 1 ]] || { echo "FAIL: install without npm exited $code, expected 1" >&2; cat "$OUT" >&2; exit 1; }
expect_text "npm is missing" "a missing npm is reported"
[[ -f "$PI_DIR/extensions/fixture-ext/node_modules/fixture-dep/index.js" ]] || { echo "FAIL: the installed copy changed although npm was missing" >&2; exit 1; }
echo "ok: a missing npm kept the installed copy"
# A TERM (as from Ctrl-C) while npm runs removes the staged copy and its node_modules; the installed copy stays.
rm -f "$STATE/npm-hanging"
set -m
NPM_MODE=hang "$SETUP" install fixture-ext --force > "$WORK/out-term.txt" 2>&1 &
setup_pid=$!
set +m
for _ in $(seq 1 100); do [[ -e "$STATE/npm-hanging" ]] && break; sleep 0.1; done
[[ -e "$STATE/npm-hanging" ]] || { echo "FAIL: npm never started" >&2; cat "$WORK/out-term.txt" >&2; exit 1; }
kill -TERM -- "-$setup_pid"
code=0
wait "$setup_pid" || code=$?
[[ "$code" == 143 ]] || { echo "FAIL: an interrupted run exited $code, expected 143" >&2; cat "$WORK/out-term.txt" >&2; exit 1; }
[[ -z "$(ls -A "$PI_DIR/.staging" 2>/dev/null)" ]] || { echo "FAIL: an interrupted run left staged copies:" >&2; ls -A "$PI_DIR/.staging" >&2; exit 1; }
[[ -f "$PI_DIR/extensions/fixture-ext/node_modules/fixture-dep/index.js" ]] || { echo "FAIL: an interrupted run changed the installed copy" >&2; exit 1; }
echo "ok: an interrupted npm run left no staged copy and kept the installed one"
rm "$FIXTURES/fixture-ext/package-lock.json"
run_setup "without a lockfile the update runs npm install" 0 install fixture-ext
expect_row fixture-ext "updated" "the repository change is an update"
expect_log "npm install --omit=dev --no-audit --no-fund --ignore-scripts --no-package-lock (in .fixture-ext.tmp." "npm install runs without writing a lockfile"
run_setup "re-run after npm install exits 0" 0 list pi-extensions
expect_row fixture-ext "up to date" "installed dependencies do not look like local changes"

# 7c. A pi package from a pinned git ref installs through pi, and pi list then shows it as set up.
run_setup "git: pi package installs" 0 install fixture-git-pkg
expect_log "pi install git:github.com/example/pi-fixture@v1.0.0" "the git: source is passed to pi install"
run_setup "git: pi package re-run exits 0" 0 install fixture-git-pkg
expect_row fixture-git-pkg "already set up" "pi list shows the git: package"

# 7d. A Pi Roam plugin. pi_roam_apply_count prints how many times pi-roam apply ran.
pi_roam_apply_count() { grep -c '^pi-roam apply' "$LOG" || true; }
expect_applies() {
    [[ "$(pi_roam_apply_count)" == "$1" ]] || { echo "FAIL: $2: pi-roam apply ran $(pi_roam_apply_count) times, expected $1" >&2; cat "$OUT" >&2; exit 1; }
    echo "ok: $2"
}
ROAM_TARGET="$ROAM_DIR/roam-fixture"
# Not installed (no PI_ROAM_BIN, no pi-roam on PATH, no app): the plugin is copied without the pi agent
# folder or pi, and a hint replaces apply.
OUT="$WORK/out-roam-1.txt"
PATH="$NOPI:/usr/bin:/bin:/usr/sbin:/sbin" PI_CODING_AGENT_DIR="$WORK/no-pi-agent" \
    "$SETUP" install roam-fixture > "$OUT" 2>&1 || { echo "FAIL: roam plugin install exited non-zero" >&2; cat "$OUT" >&2; exit 1; }
echo "ok: Pi Roam plugin installs with no pi agent folder and no pi"
[[ -f "$ROAM_TARGET/roam/plugin.json" && -f "$ROAM_TARGET/package.json" ]] || { echo "FAIL: the plugin was not copied to $ROAM_TARGET" >&2; exit 1; }
[[ ! -e "$WORK/no-pi-agent" ]] || { echo "FAIL: a Roam plugin install created the pi agent folder" >&2; exit 1; }
[[ "$(stat -f %Lp "$ROAM_DIR")" == 700 ]] || { echo "FAIL: $ROAM_DIR is not mode 0700" >&2; ls -ld "$ROAM_DIR" >&2; exit 1; }
echo "ok: the plugins folder was created with mode 0700"
grep -q "^roam-fixture	" "$ROAM_DIR/.fresh-start-state" || { echo "FAIL: no state line for roam-fixture" >&2; exit 1; }
echo "ok: the plugin's hash is recorded"
expect_text "Pi Roam is not installed" "a missing Pi Roam gives a hint"
expect_applies 0 "no apply without Pi Roam"
[[ -z "$(grep '^npm .*roam-fixture' "$LOG" || true)" ]] || { echo "FAIL: npm ran for a plugin without dependencies" >&2; exit 1; }
echo "ok: no npm run for a plugin without dependencies"
export PI_ROAM_BIN="$SHIMS/fake-pi-roam"
# A Roam-only run leaves the pi agent folder alone: the pi migrations (such as removing auto-mode) do not run.
mkdir -p "$PI_DIR/extensions/auto-mode"
run_setup "Roam-only run exits 0" 0 install roam-fixture
[[ -d "$PI_DIR/extensions/auto-mode" ]] || { echo "FAIL: a Roam-only run ran the pi migrations" >&2; exit 1; }
echo "ok: a Roam-only run does not run the pi migrations"
rm -rf "$PI_DIR/extensions/auto-mode"
# Up to date, and a Finder .DS_Store in the copy changes nothing: no apply.
touch "$ROAM_TARGET/.DS_Store" "$ROAM_TARGET/roam/.DS_Store"
run_setup "Roam plugin re-run exits 0" 0 install roam-fixture
expect_row roam-fixture "up to date" "the Roam plugin is up to date despite .DS_Store"
expect_applies 0 "no apply when nothing changed"
# A repository change updates the copy, and each running Pi applies it once; a stopped one is left alone.
printf 'export const fixture = "v2";\n' > "$FIXTURES/roam-fixture/roam/plugin.ts"
PI_ROAM_PIS="default:running work:running old:stopped" run_setup "Roam plugin update exits 0" 0 update
expect_row roam-fixture "updated" "update covers Roam plugins"
expect_row pi-roam "Pi work loaded" "a second running Pi applied the change"
expect_applies 2 "one apply per running Pi"
expect_log "pi-roam apply --pi default" "the default Pi is applied by name"
grep -Fq 'v2' "$ROAM_TARGET/roam/plugin.ts" || { echo "FAIL: the plugin copy was not updated" >&2; exit 1; }
# A local edit is kept, and nothing is applied.
printf '// my edit\n' >> "$ROAM_TARGET/roam/plugin.ts"
printf 'export const fixture = "v3";\n' > "$FIXTURES/roam-fixture/roam/plugin.ts"
run_setup "Roam plugin with a local edit exits 0" 0 install roam-fixture
expect_row roam-fixture "local changes, kept" "a local edit in the Roam plugin is kept"
grep -Fq 'my edit' "$ROAM_TARGET/roam/plugin.ts" || { echo "FAIL: the local edit was replaced" >&2; exit 1; }
expect_applies 2 "no apply for a kept plugin"
# --force replaces it; no Pi is running, so a hint replaces apply.
PI_ROAM_PIS="default:stopped" run_setup "forced Roam plugin with Pi Roam stopped exits 0" 0 install roam-fixture --force
expect_row roam-fixture "overwritten" "--force replaces the edited Roam plugin"
expect_text "Pi Roam is not running" "a stopped Pi Roam gives a hint"
expect_applies 2 "no apply while Pi Roam is stopped"
# A Pi that is starting gets a warning that names it, not an apply.
printf 'export const fixture = "v4";\n' > "$FIXTURES/roam-fixture/roam/plugin.ts"
PI_ROAM_PIS="default:starting" run_setup "Roam plugin with a starting Pi exits 0" 0 install roam-fixture
expect_text "Pi Roam is not ready: default (starting)" "a starting Pi is named in the warning"
expect_applies 2 "no apply while a Pi is starting"
# An older CLI without `list`: the default Pi's status decides, and "not running" exits 1 as in the real CLI.
printf 'export const fixture = "v5";\n' > "$FIXTURES/roam-fixture/roam/plugin.ts"
PI_ROAM_LIST=fail PI_ROAM_PIS="default:stopped" run_setup "Roam plugin, no list, stopped Pi exits 0" 0 install roam-fixture
expect_text "Pi Roam is not running" "without list, a stopped default Pi gives a hint"
printf 'export const fixture = "v6";\n' > "$FIXTURES/roam-fixture/roam/plugin.ts"
PI_ROAM_LIST=fail run_setup "Roam plugin, no list, running Pi exits 0" 0 install roam-fixture
expect_applies 3 "without list, the running default Pi is applied"
# A PI_ROAM_BIN that is not an executable file is named as such.
printf 'export const fixture = "v7";\n' > "$FIXTURES/roam-fixture/roam/plugin.ts"
PI_ROAM_BIN="$WORK/no-pi-roam" run_setup "Roam plugin with a bad PI_ROAM_BIN exits 0" 0 install roam-fixture
expect_text "PI_ROAM_BIN=$WORK/no-pi-roam is not an executable file" "a bad PI_ROAM_BIN is reported as such"
# The CLI inside the app (no PI_ROAM_BIN, no pi-roam on PATH): node and pi-roam.js under a path with spaces.
FAKE_APP="$WORK/Fake Apps/Pi Roam.app"
FAKE_RUNTIME="$FAKE_APP/Contents/Resources/runtime"
mkdir -p "$FAKE_RUNTIME/node/bin" "$FAKE_RUNTIME/pi-roam/node_modules/@earendil-works/pi-roam/dist"
touch "$FAKE_RUNTIME/pi-roam/node_modules/@earendil-works/pi-roam/dist/pi-roam.js"
cat > "$FAKE_RUNTIME/node/bin/node" <<'SHIM'
#!/bin/bash
# The app's node: the first argument must be the whole pi-roam.js path, spaces and all.
[[ -f "$1" && "$1" == */dist/pi-roam.js ]] || { echo "app node got a broken script path: $1" >&2; exit 97; }
echo "pi-roam-app ${1##*/}" >> "$SHIM_LOG"
shift
exec "$SHIM_DIR/fake-pi-roam" "$@"
SHIM
chmod +x "$FAKE_RUNTIME/node/bin/node"
printf 'export const fixture = "v8";\n' > "$FIXTURES/roam-fixture/roam/plugin.ts"
PI_ROAM_BIN="" PI_ROAM_APP="$FAKE_APP" run_setup "Roam plugin through the app's CLI exits 0" 0 install roam-fixture
expect_log "pi-roam-app pi-roam.js" "the app's node ran pi-roam.js from a path with spaces"
expect_applies 4 "the app's CLI applied the change"
# A Roam plugin with npm dependencies and no lockfile: npm install runs in the staged copy, with --ignore-scripts.
run_setup "Roam plugin with npm dependencies installs" 0 install roam-deps
expect_log "npm install --omit=dev --no-audit --no-fund --ignore-scripts --no-package-lock (in .roam-deps.tmp." "npm install ran for the Roam plugin"
[[ -f "$ROAM_DIR/roam-deps/node_modules/fixture-dep/index.js" ]] || { echo "FAIL: the Roam plugin's dependencies were not installed" >&2; exit 1; }
echo "ok: the Roam plugin's dependencies are in its copy"
run_setup "Roam plugin with npm dependencies re-run exits 0" 0 list pi-roam-plugins
expect_row roam-deps "up to date" "the Roam plugin's node_modules is not a local change"
# An existing plugins folder keeps its mode.
chmod 755 "$ROAM_DIR"
printf 'export const fixture = "v9";\n' > "$FIXTURES/roam-fixture/roam/plugin.ts"
run_setup "Roam plugin update into an existing folder exits 0" 0 install roam-fixture
[[ "$(stat -f %Lp "$ROAM_DIR")" == 755 ]] || { echo "FAIL: an existing plugins folder changed mode" >&2; exit 1; }
echo "ok: an existing plugins folder keeps its mode"
chmod 700 "$ROAM_DIR"
unset PI_ROAM_BIN
SETUP="$ROOT/setup"

# 7d2. A Pi Roam plugin source that a catalog item replaced (RETIRED_ROAM_SOURCES: mistral-vibe-models,
# replaced by mistral-vibe-roam) is removed from each running Pi once the replacement is installed. Its
# folder stays on disk with a hint. roam-fixture runs above did not touch it: the fixture catalog has no
# mistral-vibe-roam, so the replacement is neither installed nor planned there.
export PI_ROAM_BIN="$SHIMS/fake-pi-roam"
OLD_ROAM="$HOME_DIR/.local/share/pi-roam-sources/mistral-vibe-models"
mkdir -p "$OLD_ROAM/roam"
printf 'old plugin\n' > "$OLD_ROAM/roam/plugin.ts"
printf 'dir:%s local.mistral-vibe-models\ndir:/elsewhere/rex-theme local.rex-theme\n' "$OLD_ROAM" > "$STATE/roam-sources"
roam_removes() { grep -c '^pi-roam plugin remove ' "$LOG" || true; }
expect_roam_removes() {
    [[ "$(roam_removes)" == "$1" ]] || { echo "FAIL: $2: pi-roam plugin remove ran $(roam_removes) times, expected $1" >&2; cat "$OUT" >&2; exit 1; }
    echo "ok: $2"
}
SETUP="$REPO/setup"
run_setup "Roam fixture run without mistral-vibe-roam exits 0" 0 install roam-fixture
SETUP="$ROOT/setup"
expect_roam_removes 0 "mistral-vibe-models stays while mistral-vibe-roam is neither installed nor planned"
if grep -q '^pi-roam plugin sources' "$LOG"; then echo "FAIL: plugin sources were read without a replacement" >&2; exit 1; fi
echo "ok: no plugin sources are read without a replacement"
run_setup "mistral-vibe-roam dry run exits 0" 0 install mistral-vibe-roam --dry-run
expect_row mistral-vibe-models "would remove" "the dry run says it would remove mistral-vibe-models"
expect_roam_removes 0 "the Roam dry run removes nothing"
if grep -q '^pi-roam plugin install' "$LOG"; then echo "FAIL: the dry run installed mistral-vibe-roam" >&2; exit 1; fi
# Pi Roam is stopped: only a running Pi installs a source, so the item is skipped and the old source stays.
PI_ROAM_PIS="default:stopped" run_setup "mistral-vibe-roam with Pi Roam stopped exits 0" 0 install mistral-vibe-roam
expect_row mistral-vibe-roam "skipped" "mistral-vibe-roam is skipped while Pi Roam is stopped"
expect_text "Pi Roam is not running: default (stopped); start it; then run: ./setup install mistral-vibe-roam" "a stopped Pi Roam gets a hint"
expect_roam_removes 0 "nothing is removed while Pi Roam is stopped"
PI_ROAM_BIN="" run_setup "mistral-vibe-roam without Pi Roam exits 0" 0 install mistral-vibe-roam
expect_row mistral-vibe-roam "skipped" "mistral-vibe-roam is skipped without Pi Roam"
expect_text "Pi Roam is not installed" "a missing Pi Roam is named"
if grep -q '^pi-roam plugin install' "$LOG"; then echo "FAIL: plugin install ran without a running Pi" >&2; exit 1; fi
echo "ok: no plugin install without a running Pi"
# Installed in this run, but the old source's removal fails: a warning, not a failed run.
PI_ROAM_REMOVE=fail run_setup "mistral-vibe-roam with a failing plugin remove exits 0" 0 install mistral-vibe-roam
expect_row mistral-vibe-roam "installed" "mistral-vibe-roam installs"
expect_log "pi-roam plugin install $VIBE_SOURCE --yes --pi default" "mistral-vibe-roam installs from its pinned git source"
expect_text "aborts runs in progress" "the run says that Pi Roam reloads"
[[ ! -e "$ROAM_DIR/mistral-vibe-roam" ]] || { echo "FAIL: mistral-vibe-roam was copied into the plugins folder" >&2; exit 1; }
expect_text "pi-roam plugin remove dir:$OLD_ROAM --pi default failed" "a failed plugin remove is a warning"
grep -Fq "mistral-vibe-models" "$STATE/roam-sources" || { echo "FAIL: the source went although its removal failed" >&2; exit 1; }
# Already installed and nothing else changes: removed from the running Pi; the folder stays with a hint.
applies_before="$(pi_roam_apply_count)"
PI_ROAM_PIS="default:running old:stopped" run_setup "re-run with mistral-vibe-roam installed exits 0" 0 install mistral-vibe-roam
expect_row mistral-vibe-roam "already set up" "mistral-vibe-roam is already set up"
expect_row mistral-vibe-models "removed" "mistral-vibe-models is removed next to an installed mistral-vibe-roam"
expect_log "pi-roam plugin remove dir:$OLD_ROAM --pi default" "the source is removed by its listed name"
expect_text "Its folder is still on disk: ~/.local/share/pi-roam-sources/mistral-vibe-models" "the folder hint names the path"
expect_text "Pi Roam is not running for: old (stopped)" "a stopped second Pi is named in the hint"
[[ -f "$OLD_ROAM/roam/plugin.ts" ]] || { echo "FAIL: the old source folder was deleted" >&2; exit 1; }
echo "ok: the old source folder stays on disk"
expect_file "$STATE/roam-sources" "dir:/elsewhere/rex-theme local.rex-theme" "other plugin sources stay"
expect_applies "$applies_before" "a removal needs no pi-roam apply"
# Installed in this run: removed in the same run. This source is matched by its plugin name alone.
forget_line "$VIBE_SOURCE local.mistralvibe" "$STATE/roam-sources"
echo "dir:/elsewhere/renamed-vibe local.mistral-vibe-models" >> "$STATE/roam-sources"
run_setup "mistral-vibe-roam install with the old source present exits 0" 0 install mistral-vibe-roam
expect_row mistral-vibe-roam "installed" "mistral-vibe-roam installs again"
expect_log "pi-roam plugin remove dir:/elsewhere/renamed-vibe --pi default" "a source is matched by its plugin name"
expect_roam_removes 3 "plugin remove ran once per attempt"
# A source that provides other plugins too is kept with a warning: removing it would remove them as well.
echo 'dir:/elsewhere/bundle local.mistral-vibe-models","local.bundle-other' >> "$STATE/roam-sources"
run_setup "mistral-vibe-roam with a shared old source exits 0" 0 install mistral-vibe-roam
expect_text "provides local.mistral-vibe-models next to other plugins" "a shared source gets a warning"
expect_roam_removes 3 "a shared source is not removed"
expect_file "$STATE/roam-sources" 'dir:/elsewhere/bundle local.mistral-vibe-models","local.bundle-other' "the shared source stays"

# 7d3. The Mistral Vibe plugin source: its pin, several Pis, and the folder earlier versions copied.
VIBE_LINE="$VIBE_SOURCE local.mistralvibe"
VIBE_KEY="${VIBE_SOURCE%@*}"
echo "dir:/elsewhere/rex-theme local.rex-theme" > "$STATE/roam-sources"
expect_no_source() {
    if grep -Fq "$VIBE_KEY@" "$1"; then echo "FAIL: $2: the source is listed" >&2; cat "$OUT" >&2; exit 1; fi
    echo "ok: $2"
}
# Another ref is an update: the source is removed and installed again, because Pi Roam does not move a pin.
echo "$VIBE_KEY@v0.0.9 local.mistralvibe" >> "$STATE/roam-sources"
run_setup "list with another ref exits 0" 0 list pi-roam-plugins
expect_row mistral-vibe-roam "update available" "another ref is an available update"
PI_ROAM_INSTALL_FAIL="default@v0.1.0" run_setup "a failing Roam source update exits 1" 1 update mistral-vibe-roam
expect_text "simulated install failure" "the failure shows pi-roam's output"
expect_file "$STATE/roam-sources" "$VIBE_KEY@v0.0.9 local.mistralvibe" "a failed update puts the old ref back"
run_setup "Roam source update exits 0" 0 update
expect_row mistral-vibe-roam "updated" "update moves the pin"
expect_file "$STATE/roam-sources" "$VIBE_LINE" "the source is listed at the pin"
run_setup "list at the pin exits 0" 0 list pi-roam-plugins
expect_row mistral-vibe-roam "✓" "the pinned source is installed"
# A second running Pi without the source gets it; the first one is left alone, and a stopped one is named.
installs_before="$(grep -c '^pi-roam plugin install' "$LOG")"
PI_ROAM_PIS="default:running work:running old:stopped" PI_ROAM_INSTALL=noisy \
    run_setup "Roam source on a second Pi exits 0" 0 install mistral-vibe-roam
expect_file "$STATE/roam-sources-work" "$VIBE_LINE" "the second running Pi has the source"
[[ "$(grep -c '^pi-roam plugin install' "$LOG")" == $((installs_before + 1)) ]] || { echo "FAIL: the source was installed again on the first Pi" >&2; exit 1; }
expect_text "Not installed on: old (stopped)" "a stopped Pi is named"
expect_text "pi-roam reported problems" "an unrelated plugin failure is a warning, not a failed item"
# An old copy claims the plugin's name until Pi Roam has applied its removal, so it is moved away and applied first.
roam_copy_setup() {
    old_copy "$ROAM_DIR" mistral-vibe-roam
    echo "dir:/elsewhere/rex-theme local.rex-theme" > "$STATE/roam-sources"
    rm -f "$STATE/roam-sources-work"
    ls "$ROAM_DIR" > "$STATE/roam-applied-default"
    /bin/cp "$STATE/roam-applied-default" "$STATE/roam-applied-work"
}
expect_staging_empty() {
    [[ -z "$(ls -A "$(dirname "$ROAM_DIR")/.staging" 2>/dev/null)" ]] || { echo "FAIL: $1: the staging folder is not empty" >&2; exit 1; }
    echo "ok: $1"
}
roam_copy_setup
PI_ROAM_PIS="default:stopped" run_setup "Roam source over an old copy, stopped, exits 0" 0 install mistral-vibe-roam
expect_copy "$ROAM_DIR/mistral-vibe-roam" "a stopped Pi Roam keeps the old copy"
PI_ROAM_PIS="default:running work:running" PI_ROAM_INSTALL_FAIL=work \
    run_setup "Roam source over an old copy, one Pi failing, exits 1" 1 install mistral-vibe-roam
expect_row mistral-vibe-roam "plugin install failed" "the failed install is reported"
expect_copy "$ROAM_DIR/mistral-vibe-roam" "a failed install puts the old copy back"
grep -q '^mistral-vibe-roam	' "$ROAM_DIR/.fresh-start-state" || { echo "FAIL: the old copy lost its state line" >&2; exit 1; }
expect_no_source "$STATE/roam-sources" "a failed install takes the source off the Pi that had it"
grep -qx mistral-vibe-roam "$STATE/roam-applied-default" || { echo "FAIL: the old copy was not applied again" >&2; exit 1; }
expect_staging_empty "a failed install leaves nothing staged"
PI_ROAM_PIS="default:running work:running" run_setup "Roam source over an old copy exits 0" 0 install mistral-vibe-roam
expect_row mistral-vibe-roam "installed" "the source replaces the old copy"
expect_no_copy "$ROAM_DIR" mistral-vibe-roam "the old Roam copy and its state line are removed"
expect_file "$STATE/roam-sources" "$VIBE_LINE" "the default Pi has the source"
expect_file "$STATE/roam-sources-work" "$VIBE_LINE" "the second Pi has the source"
expect_staging_empty "a finished install leaves nothing staged"
# The source is there already and so is an old copy: the copy goes, and Pi Roam applies that.
old_copy "$ROAM_DIR" mistral-vibe-roam
applies_before="$(pi_roam_apply_count)"
run_setup "installed Roam source next to an old copy exits 0" 0 install mistral-vibe-roam
expect_no_copy "$ROAM_DIR" mistral-vibe-roam "an old copy next to the installed source is removed"
expect_applies $((applies_before + 1)) "removing the old copy is applied"
# An edited copy stays without --force, and Pi Roam is not touched.
roam_copy_setup
echo 'my edit' >> "$ROAM_DIR/mistral-vibe-roam/index.ts"
applies_before="$(pi_roam_apply_count)"
run_setup "Roam source over an edited copy exits 0" 0 install mistral-vibe-roam
expect_row mistral-vibe-roam "local changes, kept" "an edited Roam copy is kept without --force"
expect_copy "$ROAM_DIR/mistral-vibe-roam" "the edited Roam copy is still there"
expect_no_source "$STATE/roam-sources" "the source is not installed next to an edited copy"
expect_applies "$applies_before" "a kept copy needs no apply"
run_setup "Roam source over an edited copy with --force exits 0" 0 install mistral-vibe-roam --force
expect_no_copy "$ROAM_DIR" mistral-vibe-roam "--force removes the edited Roam copy"
expect_file "$STATE/roam-sources" "$VIBE_LINE" "--force installs the source"
unset PI_ROAM_BIN

# 7e. An install made before the junk rule: its state line hashes the checkout's junk too, and the junk
# was copied. legacy_hash is the hash function of that installer (main before the junk rule), kept here
# verbatim so the check does not depend on the code under test.
legacy_hash() {
    (
        cd "$1" || exit 1
        entries="$(find . \( -type f -o -type l \) -print | LC_ALL=C sort)"
        files=()
        while IFS= read -r entry; do
            if [[ -n "$entry" && ! -L "$entry" ]]; then files+=("$entry"); fi
        done <<< "$entries"
        digests=()
        while IFS= read -r digest; do digests+=("$digest"); done < <(shasum -a 256 "${files[@]}" | awk '{print $1}')
        k=0
        while IFS= read -r entry; do
            [[ -n "$entry" ]] || continue
            if [[ -L "$entry" ]]; then
                printf '%s\tlink:%s\n' "$entry" "$(readlink "$entry")"
            else
                if [[ -x "$entry" ]]; then executable=x; else executable=-; fi
                printf '%s\t%s\t%s\n' "$entry" "$executable" "${digests[k]}"
                k=$((k + 1))
            fi
        done <<< "$entries"
    ) | shasum -a 256 | awk '{print $1}'
}
SETUP="$REPO/setup"
printf 'junk\n' > "$FIXTURES/fixture-skill/.DS_Store"
mkdir -p "$FIXTURES/fixture-skill/__pycache__"
printf 'bytecode\n' > "$FIXTURES/fixture-skill/__pycache__/m.cpython-312.pyc"
/bin/cp -R "$FIXTURES/fixture-skill" "$SKILLS_DIR/fixture-skill"
printf 'fixture-skill\t%s\n' "$(legacy_hash "$FIXTURES/fixture-skill")" >> "$SKILLS_DIR/.fresh-start-state"
run_setup "old install with junk: list exits 0" 0 list pi-skills
expect_row fixture-skill "up to date" "an old install with junk is up to date"
printf '\nMore text.\n' >> "$FIXTURES/fixture-skill/SKILL.md"
# An edited old install is still a local change.
cp "$SKILLS_DIR/fixture-skill/SKILL.md" "$WORK/fixture-skill.md"
printf '\nMy edit.\n' >> "$SKILLS_DIR/fixture-skill/SKILL.md"
run_setup "edited old install: list exits 0" 0 list pi-skills
expect_row fixture-skill "local changes" "an edited old install with junk is kept"
/bin/cp "$WORK/fixture-skill.md" "$SKILLS_DIR/fixture-skill/SKILL.md"
run_setup "old install with junk: list after a repository change exits 0" 0 list pi-skills
expect_row fixture-skill "update available" "an unedited old install with junk takes updates"
run_setup "old install with junk: update exits 0" 0 update
expect_row fixture-skill "updated" "update replaces the unedited old install"
expect_file "$SKILLS_DIR/.fresh-start-state" "$(printf 'fixture-skill\t%s' "$(cd "$REPO" && /bin/bash -c 'source lib/pi-items.sh; hash_item scripts/fixtures/installer/fixture-skill')")" "the state line now has the new hash"
[[ ! -e "$SKILLS_DIR/fixture-skill/.DS_Store" && ! -e "$SKILLS_DIR/fixture-skill/__pycache__" ]] || { echo "FAIL: the old junk is still in the copy" >&2; exit 1; }
echo "ok: the update left the junk out"
SETUP="$ROOT/setup"

# 7. Nothing was run that can change the machine outside the temporary folders.
unexpected="$(grep -vE '^(curl |git clone |pi (list|install |--version$)|npm prefix -g$|gh auth status|cp |npm install -g |npm (ci|install) --omit=dev |pi remove |pi-roam (status|list --json|apply --pi [a-z]+|plugin sources --json --pi [a-z]+|plugin remove [^ ]+ --pi [a-z]+|plugin install [^ ]+ --yes --pi [a-z]+)$|pi-roam-app pi-roam.js$)' "$LOG" || true)"
[[ -z "$unexpected" ]] || { echo "FAIL: unexpected commands ran:" >&2; echo "$unexpected" >&2; exit 1; }
echo "ok: only the expected shims were called"

echo "Installer real run passed in temporary folders."
