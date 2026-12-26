#!/bin/bash
#
# lib/system-items.sh - install and check the machine items in lib/catalog.tsv
# (formula, cask, config, special-function). Pi items live in lib/pi-items.sh.
#
# Every mutating command goes through run_cmd or a DRY_RUN guard, so a dry run changes nothing.

BREW_REFRESHED=false

# run_cmd COMMAND...: runs the command, or prints it when DRY_RUN is true.
run_cmd() {
    if [[ "$DRY_RUN" == true ]]; then
        printf '      Would run:'
        printf ' %q' "$@"
        printf '\n'
    else
        "$@"
    fi
}

# append_line_if_missing LINE FILE: appends LINE to FILE unless the exact line is already there.
append_line_if_missing() {
    local line="$1" file="$2"
    if [[ -f "$file" ]] && grep -Fqx "$line" "$file"; then
        return 0
    fi
    if [[ "$DRY_RUN" == true ]]; then
        printf '      Would append to %s: %s\n' "$file" "$line"
    else
        mkdir -p "$(dirname "$file")"
        touch "$file"
        # A file that ends without a newline would join its last line with this one.
        if [[ -s "$file" && -n "$(tail -c 1 "$file")" ]]; then printf '\n' >> "$file"; fi
        printf '%s\n' "$line" >> "$file"
    fi
}

get_macos_arch() {
    if /usr/bin/arch | grep -q "arm64"; then
        echo "arm64"
    else
        echo "intel"
    fi
}

get_homebrew_bin() {
    # HOMEBREW_PREFIX (exported by brew shellenv) names the prefix outright.
    if [[ -n "${HOMEBREW_PREFIX:-}" ]]; then
        echo "$HOMEBREW_PREFIX/bin/brew"
    elif [[ -x "/opt/homebrew/bin/brew" ]]; then
        echo "/opt/homebrew/bin/brew"
    elif [[ -x "/usr/local/bin/brew" ]]; then
        echo "/usr/local/bin/brew"
    elif [[ "$(get_macos_arch)" == "arm64" ]]; then
        echo "/opt/homebrew/bin/brew"
    else
        echo "/usr/local/bin/brew"
    fi
}

get_homebrew_prefix() {
    dirname "$(dirname "$(get_homebrew_bin)")"
}

# Brew-backed installs need Homebrew. A dry run only prints the commands, so it never fails here.
ensure_brew() {
    command -v brew >/dev/null 2>&1 && return 0
    [[ "$DRY_RUN" == true ]] && return 0
    ui_warn "Homebrew is missing. Install the homebrew item first: ./setup install homebrew"
    return 1
}

# brew update once per run, before the first brew install.
brew_refresh_once() {
    [[ "$BREW_REFRESHED" == true ]] && return 0
    BREW_REFRESHED=true
    if [[ "$DRY_RUN" == true ]]; then
        run_cmd brew update
        return 0
    fi
    command -v brew >/dev/null 2>&1 || return 0
    brew update || ui_warn "brew update failed; continuing with the installed metadata"
}

# formula_present COMMAND: 0 when COMMAND is on PATH outside the macOS system folders. /usr/bin/git (a
# Command Line Tools stub that opens an install dialog) and /bin/zsh ship with macOS, so they do not
# count as the formula being installed.
formula_present() {
    local path
    while IFS= read -r path; do
        case "$path" in
            /usr/bin/*|/bin/*|/usr/sbin/*|/sbin/*) ;;
            *) return 0 ;;
        esac
    done < <(type -ap "$1" 2>/dev/null)
    return 1
}

cask_present() {
    local probe="${C_PROBE[$1]}"
    [[ -n "$probe" && -e "$probe" ]] && return 0
    command -v brew >/dev/null 2>&1 && brew list --cask "${C_SOURCE[$1]}" >/dev/null 2>&1
}

# system_installed INDEX: 0 when the item is already set up. Each machine kind in lib/kinds.tsv has a
# kind_<kind>_installed INDEX and a kind_<kind>_install INDEX function (dashes become underscores).
system_installed() {
    local kind="${C_KIND[$1]}"
    "kind_${kind//-/_}_installed" "$1"
}

# system_outdated INDEX: 0 when an installed item is not at its pinned version. A kind may define
# kind_<kind>_outdated; without one, installed means up to date.
system_outdated() {
    local kind="${C_KIND[$1]}"
    declare -F "kind_${kind//-/_}_outdated" >/dev/null || return 1
    "kind_${kind//-/_}_outdated" "$1"
}

# system_install INDEX: performs the install. Returns non-zero on failure.
system_install() {
    local kind="${C_KIND[$1]}"
    "kind_${kind//-/_}_install" "$1"
}

# A probe that is a path (such as /bin/zsh, which macOS ships and the login shell uses) only has to exist.
kind_formula_installed() {
    local probe="${C_PROBE[$1]}"
    if [[ "$probe" == /* ]]; then [[ -x "$probe" ]]; else formula_present "$probe"; fi
}
kind_formula_install() {
    ensure_brew || return 1
    brew_refresh_once
    run_cmd brew install "${C_SOURCE[$1]}"
}

kind_cask_installed() { cask_present "$1"; }
kind_cask_install() {
    ensure_brew || return 1
    brew_refresh_once
    run_cmd brew install --cask "${C_SOURCE[$1]}"
}

kind_config_installed() { [[ -f "$(expand_home "${C_PROBE[$1]}")" ]]; }
kind_config_install() { copy_config "$1"; }

# A special-function item has its own special_<name>_installed and special_<name>_install functions below.
kind_special_function_installed() {
    local name="${C_NAME[$1]}"
    "special_${name//-/_}_installed" "$1"
}
kind_special_function_install() {
    local name="${C_NAME[$1]}"
    "special_${name//-/_}_install" "$1"
}
# A special item with a pinned version may define special_<name>_outdated.
kind_special_function_outdated() {
    local name="${C_NAME[$1]}"
    declare -F "special_${name//-/_}_outdated" >/dev/null || return 1
    "special_${name//-/_}_outdated" "$1"
}

copy_config() {
    local i=$1 source="$ROOT/${C_SOURCE[$1]}" target
    target="$(expand_home "${C_PROBE[i]}")"
    if [[ "$DRY_RUN" == true ]]; then
        printf '      Would copy %s to %s\n' "${C_SOURCE[i]}" "$target"
        return 0
    fi
    mkdir -p "$(dirname "$target")" && cp "$source" "$target"
}

# ── special-function items: each has a _installed check and an _install action ──

special_homebrew_installed() {
    command -v brew >/dev/null 2>&1
}

special_homebrew_install() {
    local brew_bin shellenv_line script
    command -v brew >/dev/null 2>&1 && return 0
    brew_bin="$(get_homebrew_bin)"
    # shellcheck disable=SC2016
    shellenv_line="eval \"\$($brew_bin shellenv)\""
    if [[ "$DRY_RUN" == true ]]; then
        # shellcheck disable=SC2016
        printf '      Would run: script="$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" and /bin/bash -c "$script"\n'
        printf '      Would append to %s after brew exists: %s\n' "$HOME/.zprofile" "$shellenv_line"
        return 0
    fi
    # The script is downloaded first, so a failed download never runs a partial script.
    script="$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" || return 1
    /bin/bash -c "$script" || return 1
    if [[ ! -x "$brew_bin" ]]; then
        ui_warn "Homebrew was not found at $brew_bin after its installer ran"
        return 1
    fi
    append_line_if_missing "$shellenv_line" "$HOME/.zprofile"
    eval "$("$brew_bin" shellenv)"
}

special_zsh_default_shell_installed() {
    [[ "${SHELL:-}" == /bin/zsh ]]
}

special_zsh_default_shell_install() {
    run_cmd chsh -s /bin/zsh || return 1
    [[ "$DRY_RUN" == true ]] || ui_note "Zsh is your default shell after you open a new terminal."
}

special_oh_my_zsh_installed() {
    [[ -f "$HOME/.oh-my-zsh/oh-my-zsh.sh" ]]
}

special_oh_my_zsh_install() {
    local script
    if [[ "$DRY_RUN" == true ]]; then
        # shellcheck disable=SC2016
        printf '      Would run: script="$(curl -fsSL https://raw.githubusercontent.com/ohmyzsh/ohmyzsh/master/tools/install.sh)" and sh -c "$script" "" --unattended\n'
        return 0
    fi
    script="$(curl -fsSL https://raw.githubusercontent.com/ohmyzsh/ohmyzsh/master/tools/install.sh)" || return 1
    sh -c "$script" "" --unattended || return 1
    if ! special_oh_my_zsh_installed; then
        ui_warn "Oh My Zsh was not found at ~/.oh-my-zsh after its installer ran"
        return 1
    fi
}

p10k_dir() {
    echo "${ZSH_CUSTOM:-$HOME/.oh-my-zsh/custom}/themes/powerlevel10k"
}

special_powerlevel10k_installed() {
    [[ -d "$(p10k_dir)" && -f "$HOME/.p10k.zsh" ]] && grep -Fq "powerlevel10k/powerlevel10k" "$HOME/.zshrc" 2>/dev/null
}

special_powerlevel10k_install() {
    local i=$1 dir zshrc="$HOME/.zshrc" source
    source="$ROOT/${C_SOURCE[i]}"
    dir="$(p10k_dir)"
    # The themes folder lives inside Oh My Zsh, so it is created only once Oh My Zsh is confirmed.
    if [[ "$DRY_RUN" != true ]] && ! special_oh_my_zsh_installed; then
        ui_warn "Oh My Zsh is missing: ./setup install oh-my-zsh"
        return 1
    fi
    if [[ ! -d "$dir" ]]; then
        if [[ "$DRY_RUN" == true ]]; then
            printf '      Would run: git clone --depth=1 https://github.com/romkatv/powerlevel10k.git %s\n' "$dir"
        else
            mkdir -p "$(dirname "$dir")" && git clone --depth=1 https://github.com/romkatv/powerlevel10k.git "$dir" || return 1
        fi
    fi
    if [[ ! -f "$HOME/.p10k.zsh" ]]; then
        if [[ "$DRY_RUN" == true ]]; then
            printf '      Would copy %s to %s\n' "$source" "$HOME/.p10k.zsh"
        else
            cp "$source" "$HOME/.p10k.zsh" || return 1
        fi
    fi
    if [[ "$DRY_RUN" == true ]]; then
        printf '      Would set ZSH_THEME=powerlevel10k/powerlevel10k in %s\n' "$zshrc"
    else
        touch "$zshrc"
        if grep -Eq '^[[:space:]]*ZSH_THEME=' "$zshrc"; then
            sed -i '' 's|^[[:space:]]*ZSH_THEME=.*$|ZSH_THEME="powerlevel10k/powerlevel10k"|' "$zshrc"
        else
            append_line_if_missing 'ZSH_THEME="powerlevel10k/powerlevel10k"' "$zshrc"
        fi
    fi
    append_line_if_missing '[[ ! -f ~/.p10k.zsh ]] || source ~/.p10k.zsh' "$zshrc"
}

special_fzf_installed() {
    command -v fzf >/dev/null 2>&1
}

special_fzf_install() {
    ensure_brew || return 1
    brew_refresh_once
    run_cmd brew install fzf || return 1
    run_cmd "$(get_homebrew_prefix)/opt/fzf/install" --all --no-bash --no-fish
}

# The pi CLI is an npm global package. Its pinned spec is the catalog source, such as
# npm:@earendil-works/pi-coding-agent@1.11.0. npm comes with the node item. The pi used is the first on
# PATH; when there are several, a warning names it once per run.

pi_version() {
    pi --version 2>/dev/null | head -n 1
}

# pi_binaries_warning: warns when several pi commands are on PATH, naming the one ./setup checks. setup
# calls it once per run, in the main shell (item states run in subshells).
pi_binaries_warning() {
    local path all="" first="" others=""
    while IFS= read -r path; do
        case " $all " in *" $path "*) continue ;; esac
        all="$all $path"
        if [[ -z "$first" ]]; then first="$path"; else others="${others:+$others, }$path"; fi
    done < <(type -ap pi 2>/dev/null)
    [[ -n "$others" ]] || return 0
    ui_warn "Several pi commands are on PATH. ./setup uses the first, $first ($(pi_version)); also found: $others"
}

special_pi_installed() {
    command -v pi >/dev/null 2>&1
}

# Installed, but `pi --version` is not the pinned version. An unreadable version counts as up to date.
special_pi_outdated() {
    local version pin="${C_SOURCE[$1]##*@}"
    version="$(pi_version)"
    [[ -n "$version" && "$version" != "$pin" ]]
}

special_pi_install() {
    local i=$1 package="${C_SOURCE[$1]#npm:}" pin="${C_SOURCE[$1]##*@}" version
    if [[ "$DRY_RUN" != true ]] && ! command -v npm >/dev/null 2>&1; then
        ui_warn "npm is missing. Install node first: ./setup install node"
        return 1
    fi
    run_cmd npm install -g --no-audit --no-fund "$package" || return 1
    [[ "$DRY_RUN" == true ]] && return 0
    if ! command -v pi >/dev/null 2>&1; then
        ui_warn "pi is not on PATH after npm install -g; add npm's global bin folder (npm prefix -g) to PATH"
        return 1
    fi
    version="$(pi_version)"
    if [[ -n "$version" && "$version" != "$pin" ]]; then
        ui_warn "pi on PATH is still $version ($(command -v pi)); npm installed $pin into $(npm prefix -g 2>/dev/null)/bin, which comes later on PATH"
        return 1
    fi
}

GHOSTTY_KEYBINDS=(
    'keybind = "ctrl+shift+r=reload_config"'
    'keybind = "ctrl+shift+t=reset"'
)

ghostty_config() {
    echo "$HOME/.config/ghostty/config"
}

special_ghostty_keybinds_installed() {
    local line file
    file="$(ghostty_config)"
    [[ -f "$file" ]] || return 1
    for line in "${GHOSTTY_KEYBINDS[@]}"; do
        grep -Fqx "$line" "$file" || return 1
    done
}

special_ghostty_keybinds_install() {
    local line
    for line in "${GHOSTTY_KEYBINDS[@]}"; do
        append_line_if_missing "$line" "$(ghostty_config)"
    done
}
