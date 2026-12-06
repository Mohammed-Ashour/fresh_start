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
    if [[ -x "/opt/homebrew/bin/brew" ]]; then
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

cask_present() {
    local probe="${C_PROBE[$1]}"
    [[ -n "$probe" && -e "$probe" ]] && return 0
    command -v brew >/dev/null 2>&1 && brew list --cask "${C_SOURCE[$1]}" >/dev/null 2>&1
}

# system_installed INDEX: 0 when the item is already set up.
system_installed() {
    local i=$1 name="${C_NAME[$1]}"
    case "${C_KIND[i]}" in
        formula) command -v "${C_PROBE[i]}" >/dev/null 2>&1 ;;
        cask) cask_present "$i" ;;
        config) [[ -f "$(expand_home "${C_PROBE[i]}")" ]] ;;
        special-function) "special_${name//-/_}_installed" "$i" ;;
        *) return 1 ;;
    esac
}

# system_install INDEX: performs the install. Returns non-zero on failure.
system_install() {
    local i=$1 name="${C_NAME[$1]}"
    case "${C_KIND[i]}" in
        formula)
            ensure_brew || return 1
            brew_refresh_once
            run_cmd brew install "${C_SOURCE[i]}"
            ;;
        cask)
            ensure_brew || return 1
            brew_refresh_once
            run_cmd brew install --cask "${C_SOURCE[i]}"
            ;;
        config) copy_config "$i" ;;
        special-function) "special_${name//-/_}_install" "$i" ;;
    esac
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
    local brew_bin shellenv_line
    if command -v brew >/dev/null 2>&1; then
        return 0
    fi
    if [[ "$DRY_RUN" == true ]]; then
        # The dry run prints this command text; nothing expands here.
        # shellcheck disable=SC2016
        printf '      Would run: /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"\n'
    else
        /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" || return 1
    fi
    brew_bin="$(get_homebrew_bin)"
    # shellcheck disable=SC2016
    shellenv_line="eval \"\$($brew_bin shellenv)\""
    append_line_if_missing "$shellenv_line" "$HOME/.zprofile"
    if [[ "$DRY_RUN" == true ]]; then
        printf '      Would run: %s\n' "$shellenv_line"
    else
        eval "$($brew_bin shellenv)"
    fi
}

special_zsh_default_shell_installed() {
    [[ "${SHELL:-}" == /bin/zsh ]]
}

special_zsh_default_shell_install() {
    run_cmd chsh -s /bin/zsh || return 1
    [[ "$DRY_RUN" == true ]] || ui_note "Zsh is your default shell after you open a new terminal."
}

special_oh_my_zsh_installed() {
    [[ -d "$HOME/.oh-my-zsh" ]]
}

special_oh_my_zsh_install() {
    if [[ "$DRY_RUN" == true ]]; then
        # shellcheck disable=SC2016
        printf '      Would run: sh -c "$(curl -fsSL https://raw.githubusercontent.com/ohmyzsh/ohmyzsh/master/tools/install.sh)" "" --unattended\n'
        return 0
    fi
    sh -c "$(curl -fsSL https://raw.githubusercontent.com/ohmyzsh/ohmyzsh/master/tools/install.sh)" "" --unattended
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
            printf '%s\n' 'ZSH_THEME="powerlevel10k/powerlevel10k"' >> "$zshrc"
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
