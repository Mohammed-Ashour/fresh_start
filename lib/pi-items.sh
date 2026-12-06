#!/bin/bash
#
# lib/pi-items.sh - copy pi extensions, pi skills, and pi prompt templates from this repo, and install
# the pinned pi package. One implementation serves all three copy kinds.
#
# State: each target folder keeps .fresh-start-state with "name<TAB>hash" lines, where the hash covers
# the file or folder as installed. A target that still matches its recorded hash is an unedited copy
# and can be updated; one that differs from it has local edits and is kept unless --force is given.
# The format and hash are unchanged from the earlier per-folder installers, so existing installs
# keep their state.

RETIRED_DONE=false
# Extensions that were replaced. An installed copy is removed so it does not load next to its replacement.
RETIRED_EXTENSIONS="auto-mode"

pi_dir() {
    echo "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
}

skills_dir() {
    echo "${PI_SKILLS_DIR:-$HOME/.agents/skills}"
}

pi_target_dir() {
    case "$1" in
        pi-extension) echo "$(pi_dir)/extensions" ;;
        pi-prompt) echo "$(pi_dir)/prompts" ;;
        pi-skill) skills_dir ;;
    esac
}

pi_state_file() {
    echo "$(pi_target_dir "$1")/.fresh-start-state"
}

pi_source_path() {
    echo "$ROOT/${C_SOURCE[$1]}"
}

hash_stream() {
    if command -v shasum >/dev/null 2>&1; then shasum -a 256 | awk '{print $1}'
    else sha256sum | awk '{print $1}'
    fi
}

# Hash file contents, relative paths, symlink targets, and executable bits.
hash_item() {
    local path="$1"
    if [[ -L "$path" ]]; then
        printf 'link:%s\n' "$(readlink "$path")" | hash_stream
    elif [[ -f "$path" ]]; then
        hash_stream < "$path"
    else
        (
            cd "$path" || exit 1
            find . \( -type f -o -type l \) -print | LC_ALL=C sort | while IFS= read -r entry; do
                if [[ -L "$entry" ]]; then
                    printf '%s\tlink:%s\n' "$entry" "$(readlink "$entry")"
                else
                    [[ -x "$entry" ]] && executable=x || executable=-
                    printf '%s\t%s\t' "$entry" "$executable"
                    hash_stream < "$entry"
                fi
            done
        ) | hash_stream
    fi
}

# state_get FILE NAME and state_remove FILE NAME read and edit the state file.
state_get() {
    [[ -f "$1" ]] || return 0
    awk -F '\t' -v key="$2" '$1 == key { print $2; exit }' "$1"
}

state_remove() {
    local file="$1" key="$2" temporary="$1.$$.tmp"
    [[ -f "$file" ]] || return 0
    awk -F '\t' -v key="$key" '$1 != key' "$file" > "$temporary" && mv "$temporary" "$file"
}

# pi_record INDEX: records the repository hash of an item as the installed state.
pi_record() {
    local i=$1 file name temporary
    file="$(pi_state_file "${C_KIND[i]}")"
    name="$(basename "${C_SOURCE[i]}")"
    temporary="$file.$$.tmp"
    mkdir -p "$(dirname "$file")"
    {
        [[ -f "$file" ]] && awk -F '\t' -v key="$name" '$1 != key' "$file"
        printf '%s\t%s\n' "$name" "$(hash_item "$(pi_source_path "$i")")"
    } > "$temporary" && mv "$temporary" "$file"
}

# pi_state INDEX: prints new | current | update | changed.
pi_state() {
    local i=$1 kind name target source_hash target_hash previous
    kind="${C_KIND[i]}"
    name="$(basename "${C_SOURCE[i]}")"
    target="$(pi_target_dir "$kind")/$name"
    if [[ ! -e "$target" && ! -L "$target" ]]; then
        echo new
        return 0
    fi
    source_hash="$(hash_item "$(pi_source_path "$i")")"
    target_hash="$(hash_item "$target")"
    if [[ "$source_hash" == "$target_hash" ]]; then
        echo current
        return 0
    fi
    previous="$(state_get "$(pi_state_file "$kind")" "$name")"
    if [[ -n "$previous" && "$target_hash" == "$previous" ]]; then
        echo update
    else
        echo changed
    fi
}

# Replaced extensions. An old copy would keep loading next to its replacement.
retire_extensions() {
    local name path
    [[ "$RETIRED_DONE" == true ]] && return 0
    RETIRED_DONE=true
    for name in $RETIRED_EXTENSIONS; do
        path="$(pi_dir)/extensions/$name"
        [[ -e "$path" ]] || continue
        if [[ "$DRY_RUN" == true ]]; then
            ui_row "-" "$UI_YELLOW" "$name" "would remove" "retired; replaced by latest-model and mini-agents routing"
        else
            rm -rf "${path:?}"
            ui_row "-" "$UI_YELLOW" "$name" "removed" "retired; replaced by latest-model and mini-agents routing"
        fi
    done
}

# permission-gate used to be permission-gate.ts plus permissions.json in the extensions folder. Keep the
# user's mode in the new config location and move the old files out of the folder Pi loads, so two gates
# never run at once.
migrate_permission_gate() {
    local extensions legacy="" legacy_config backup temporary
    extensions="$(pi_dir)/extensions"
    legacy="$extensions/permission-gate.ts"
    legacy_config="$extensions/permissions.json"
    backup="$(pi_dir)/backups/permission-gate-$(date +%Y%m%d%H%M%S)"
    [[ -e "$legacy" || -e "$legacy_config" ]] || return 0
    if [[ "$DRY_RUN" == true ]]; then
        ui_row "↻" "$UI_GREEN" "legacy gate" "would move to backups" "old permission-gate.ts / permissions.json"
        return 0
    fi
    mkdir -p "$backup"
    if [[ -f "$legacy_config" && ! -e "$(pi_dir)/permissions.json" ]] && command -v node >/dev/null 2>&1; then
        node -e '
            const fs = require("fs");
            const old = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
            const mode = old.mode === "fullAuto" ? "safeMode" : old.mode;
            fs.writeFileSync(process.argv[2], JSON.stringify(mode ? { mode } : {}, null, 2) + "\n");
        ' "$legacy_config" "$(pi_dir)/permissions.json" || true
    fi
    [[ -e "$legacy" ]] && mv "$legacy" "$backup/"
    [[ -e "$legacy_config" ]] && mv "$legacy_config" "$backup/"
    state_remove "$extensions/.fresh-start-state" "permission-gate.ts"
    state_remove "$extensions/.fresh-start-state" "permissions.json"
    ui_row "↻" "$UI_GREEN" "legacy gate" "moved to backups" "${backup/#$HOME/~}"
}

# An extension that became a folder (context-usage.ts -> context-usage/) must not load twice.
migrate_file_to_folder() {
    local i=$1 name target_dir backup
    name="$(basename "${C_SOURCE[i]}")"
    target_dir="$(pi_target_dir "${C_KIND[i]}")"
    [[ -d "$(pi_source_path "$i")" && -f "$target_dir/$name.ts" ]] || return 0
    if [[ "$DRY_RUN" == true ]]; then
        ui_row "↻" "$UI_GREEN" "${C_NAME[i]}.ts" "would move to backups" "replaced by ${C_NAME[i]}/"
        return 0
    fi
    backup="$(pi_dir)/backups"
    mkdir -p "$backup"
    mv "$target_dir/$name.ts" "$backup/$name.ts.$(date +%Y%m%d%H%M%S)"
    state_remove "$target_dir/.fresh-start-state" "$name.ts"
    ui_row "↻" "$UI_GREEN" "${C_NAME[i]}.ts" "moved to backups" "replaced by ${C_NAME[i]}/"
}

# pi_run INDEX ACTION: ACTION is install | update | overwrite | current | keep.
pi_run() {
    local i=$1 action=$2 kind name target_name target_dir target_path source_path detail verb glyph
    kind="${C_KIND[i]}"
    name="${C_NAME[i]}"
    target_name="$(basename "${C_SOURCE[i]}")"
    target_dir="$(pi_target_dir "$kind")"
    target_path="$target_dir/$target_name"
    source_path="$(pi_source_path "$i")"
    detail="$(catalog_description "$i")"

    if [[ "$action" == current ]]; then
        [[ "$DRY_RUN" == true ]] || pi_record "$i"
        ui_row "✓" "$UI_DIM" "$name" "up to date" "$detail"
        RESULT_ALREADY+=("$name")
        return 0
    fi
    if [[ "$action" == keep ]]; then
        ui_row "!" "$UI_YELLOW" "$name" "local changes, kept" "use --force to replace"
        RESULT_KEPT+=("$name")
        return 0
    fi
    if [[ ! -d "$(pi_dir)" ]]; then
        ui_row "✗" "$UI_RED" "$name" "no pi folder" "$(pi_dir) is missing; install pi first (https://pi.dev)"
        RESULT_FAILED+=("$name")
        return 1
    fi
    if [[ "$kind" == pi-extension ]]; then
        retire_extensions
        [[ "$name" == permission-gate ]] && migrate_permission_gate
        migrate_file_to_folder "$i"
    fi

    case "$action" in
        install) glyph="+"; verb="install"; [[ "$DRY_RUN" == true ]] && verb="would install" || verb="installed" ;;
        update) glyph="↑"; [[ "$DRY_RUN" == true ]] && verb="would update" || verb="updated" ;;
        overwrite) glyph="↻"; [[ "$DRY_RUN" == true ]] && verb="would overwrite" || verb="overwritten" ;;
        *) return 1 ;;
    esac
    if [[ "$DRY_RUN" != true ]]; then
        mkdir -p "$target_dir" || { RESULT_FAILED+=("$name"); return 1; }
        rm -rf "${target_path:?}"
        if ! cp -R "$source_path" "$target_path"; then
            ui_row "✗" "$UI_RED" "$name" "copy failed" "$target_path"
            RESULT_FAILED+=("$name")
            return 1
        fi
        pi_record "$i"
        # shellcheck disable=SC2034  # read by setup for the next-step hint
        PI_CHANGED=true
    fi
    ui_row "$glyph" "$UI_GREEN" "$name" "$verb" "$detail"
    RESULT_CHANGED+=("$name")
}

# pi_package_run INDEX: installs the pinned npm package through pi.
pi_package_run() {
    local i=$1 name="${C_NAME[$1]}" source="${C_SOURCE[$1]}" detail log
    detail="$(catalog_description "$i")"
    if ! command -v pi >/dev/null 2>&1; then
        ui_row "!" "$UI_YELLOW" "$name" "skipped" "pi is not on PATH; then run: pi install $source"
        RESULT_SKIPPED+=("$name")
        return 0
    fi
    if [[ "$DRY_RUN" == true ]]; then
        ui_row "+" "$UI_GREEN" "$name" "would install" "$detail"
        RESULT_CHANGED+=("$name")
        return 0
    fi
    if log="$(pi install "$source" 2>&1)"; then
        ui_row "✓" "$UI_GREEN" "$name" "installed" "$detail"
        RESULT_CHANGED+=("$name")
        # shellcheck disable=SC2034  # read by setup for the next-step hint
        PI_CHANGED=true
    else
        ui_row "✗" "$UI_RED" "$name" "pi install failed" "retry: pi install $source"
        printf '%s\n' "$log" | tail -n 20 | sed 's/^/      /' >&2
        RESULT_FAILED+=("$name")
        return 1
    fi
}

# Warnings for mini-agents, which needs an authenticated GitHub CLI for PR reviews. A dry run only
# checks that gh is installed: `gh auth status` can write state, so it is not called there.
mini_agents_notes() {
    if ! command -v gh >/dev/null 2>&1; then
        ui_warn "mini-agents PR reviews need the GitHub CLI: brew install gh && gh auth login"
    elif [[ "$DRY_RUN" != true ]] && ! gh auth status >/dev/null 2>&1; then
        ui_warn "mini-agents PR reviews need GitHub access: gh auth login"
    fi
}
