#!/bin/bash
#
# lib/pi-items.sh - the copy and package families of lib/kinds.tsv: copy pi extensions, skills, and prompt
# templates from this repo, and install pinned pi packages. One implementation serves every copy kind.
#
# State: each target folder keeps .fresh-start-state with "name<TAB>hash" lines, where the hash covers
# the file or folder as installed. A target that still matches its recorded hash is an unedited copy
# and can be updated; one that differs from it has local edits and is kept unless --force is given.
# A target that matches the repository but has no state line (an install from an earlier script) is
# adopted: its state line is written on the next run. The format and hash are unchanged from the
# earlier per-folder installers, so existing installs keep their state.

RETIRED_DONE=false
# A Pi Roam plugin changed (or would change, in a dry run): roam_apply runs after the plan.
ROAM_CHANGED=false
PI_ROAM_APP="${PI_ROAM_APP:-/Applications/Pi Roam.app}"
PI_ROAM_CMD=()
# Extensions that were replaced. An installed copy is removed so it does not load next to its replacement.
RETIRED_EXTENSIONS="auto-mode"
# Third-party pi packages that a catalog item replaced, one per line: "replacement label source...". A pi
# package that `pi list` shows at one of the sources (with or without an @ref) is removed with `pi remove`
# once the replacement is installed, or in a dry run planned. See retire_pi_packages.
RETIRED_PI_PACKAGES='
mistral-vibe pi-vibe-acp git:github.com/huaxel/pi-vibe-acp npm:@juanbenjumea/pi-vibe-acp
'
# Pi Roam plugin sources that a catalog item replaced, one per line: "replacement folder plugin". A source
# whose folder path ends in /<folder>, or that provides <plugin>, is removed with `pi-roam plugin remove`
# once the replacement is installed, or in a dry run planned. See retire_roam_sources.
RETIRED_ROAM_SOURCES='
mistral-vibe-roam mistral-vibe-models local.mistral-vibe-models
'

# Junk that is never hashed or copied: Finder metadata, Python caches, and installed npm dependencies.
# A Finder .DS_Store in an installed copy is therefore not a local change, and a node_modules folder in
# the checkout is never shipped (the dependency step installs a fresh one in the copy).
JUNK_PATTERNS=(.DS_Store ._.DS_Store __pycache__ .pytest_cache .mypy_cache .ruff_cache node_modules '*.pyc')
# find arguments that match a junk name: -name A -o -name B ...
JUNK_FIND=()
for junk_pattern in "${JUNK_PATTERNS[@]}"; do
    [[ ${#JUNK_FIND[@]} -gt 0 ]] && JUNK_FIND+=(-o)
    JUNK_FIND+=(-name "$junk_pattern")
done
unset junk_pattern

# is_junk NAME: 0 when a file or folder name is junk.
is_junk() {
    local pattern
    for pattern in "${JUNK_PATTERNS[@]}"; do
        # shellcheck disable=SC2254  # the pattern is a glob on purpose
        case "$1" in $pattern) return 0 ;; esac
    done
    return 1
}

pi_dir() {
    echo "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
}

skills_dir() {
    echo "${PI_SKILLS_DIR:-$HOME/.agents/skills}"
}

# The family plugin folder that every Pi (Pi Roam server) on this machine loads.
roam_plugins_dir() {
    echo "${PI_ROAM_PLUGINS_DIR:-$HOME/.config/pi/plugins}"
}

pi_extensions_dir() {
    echo "$(pi_dir)/extensions"
}

pi_prompts_dir() {
    echo "$(pi_dir)/prompts"
}

# pi_target_dir KIND: the folder a copy kind installs into, from the target column of lib/kinds.tsv.
pi_target_dir() {
    local k
    k="$(kind_index "$1")" || return 1
    "${K_TARGET[k]}"
}

# pi_item_name INDEX: the installed file or folder name, and the item's key in .fresh-start-state. The
# name column of lib/kinds.tsv picks the source path's last part or the catalog name.
pi_item_name() {
    local i=$1 k
    k="$(kind_index "${C_KIND[i]}")" || return 1
    if [[ "${K_NAME[k]}" == name ]]; then
        printf '%s' "${C_NAME[i]}"
    else
        printf '%s' "${C_SOURCE[i]##*/}"
    fi
}

# pi_notify INDEX: records what a change to the item asks for after the run (notify column of lib/kinds.tsv).
pi_notify() {
    local k
    k="$(kind_index "${C_KIND[$1]}")" || return 0
    # shellcheck disable=SC2034  # read by setup for the next-step hint
    case "${K_NOTIFY[k]}" in
        pi) PI_CHANGED=true ;;
        roam) ROAM_CHANGED=true ;;
    esac
}

# pi_notifies_pi INDEX: 0 for an item whose change asks for /reload in pi (extensions, prompts, skills,
# packages), which the pi migrations are for. pi_notifies_roam INDEX: 0 for a Pi Roam plugin.
pi_notifies_pi() {
    local k
    k="$(kind_index "${C_KIND[$1]}")" || return 1
    [[ "${K_NOTIFY[k]}" == pi ]]
}

pi_notifies_roam() {
    local k
    k="$(kind_index "${C_KIND[$1]}")" || return 1
    [[ "${K_NOTIFY[k]}" == roam ]]
}

# The item being copied, for pi_staging_cleanup: its staged copy, the old copy moved aside, and the target.
STAGING_TMP=""
STAGING_OLD=""
STAGING_TARGET=""

# pi_staging_cleanup: after an interrupt, removes the staged copy (which can hold a large node_modules)
# and puts the old copy back when the new one is not in place yet.
pi_staging_cleanup() {
    [[ -n "$STAGING_TMP" ]] || return 0
    rm -rf "$STAGING_TMP"
    if [[ -e "$STAGING_OLD" || -L "$STAGING_OLD" ]]; then
        if [[ -e "$STAGING_TARGET" || -L "$STAGING_TARGET" ]]; then
            rm -rf "$STAGING_OLD"
        else
            mv "$STAGING_OLD" "$STAGING_TARGET"
        fi
    fi
    STAGING_TMP=""
}

# kind_has_flag INDEX FLAG: 0 when the flags column of the item's kind has FLAG.
kind_has_flag() {
    local k
    k="$(kind_index "${C_KIND[$1]}")" || return 1
    [[ " ${K_FLAGS[k]} " == *" $2 "* ]]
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

# hash_files FILE...: one sha256 digest per line, in argument order. One process for all the files.
hash_files() {
    if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$@" | awk '{print $1}'
    else sha256sum "$@" | awk '{print $1}'
    fi
}

# Hash file contents, relative paths, symlink targets, and executable bits. Junk is left out, unless
# HASH_WITH_JUNK=true: that is the hash installs made before the junk rule recorded. A folder's regular files are
# hashed in one hash_files run; the result is the same as hashing each file on its own.
hash_item() {
    local path="$1"
    if [[ -L "$path" ]]; then
        printf 'link:%s\n' "$(readlink "$path")" | hash_stream
    elif [[ -f "$path" ]]; then
        hash_stream < "$path"
    else
        (
            cd "$path" || exit 1
            local entries entry digest executable k=0
            local -a files=() digests=()
            if [[ "${HASH_WITH_JUNK:-false}" == true ]]; then
                entries="$(find . \( -type f -o -type l \) -print | LC_ALL=C sort)"
            else
                entries="$(find . \( "${JUNK_FIND[@]}" \) -prune -o \( -type f -o -type l \) -print | LC_ALL=C sort)"
            fi
            while IFS= read -r entry; do
                if [[ -n "$entry" && ! -L "$entry" ]]; then files+=("$entry"); fi
            done <<< "$entries"
            if [[ ${#files[@]} -gt 0 ]]; then
                while IFS= read -r digest; do digests+=("$digest"); done < <(hash_files "${files[@]}")
            fi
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
        ) | hash_stream
    fi
}

# copy_item SOURCE DEST: copies a file, link, or folder to DEST (which must not exist), leaving out junk.
# A folder's top-level junk (such as a large node_modules) is never copied; nested junk is removed after.
copy_item() {
    local source="$1" dest="$2" entry
    local -a entries=()
    if [[ -L "$source" || ! -d "$source" ]]; then
        cp -R "$source" "$dest"
        return
    fi
    mkdir "$dest" || return 1
    for entry in "$source"/* "$source"/.[!.]* "$source"/..?*; do
        [[ -e "$entry" || -L "$entry" ]] || continue
        is_junk "${entry##*/}" && continue
        entries+=("$entry")
    done
    if [[ ${#entries[@]} -gt 0 ]]; then
        cp -R "${entries[@]}" "$dest/" || return 1
    fi
    find "$dest" -mindepth 1 \( "${JUNK_FIND[@]}" \) -prune -exec rm -rf {} + || return 1
}

# npm_dependency_args DIR: sets NPM_ARGS to the npm command that installs the runtime dependencies of
# DIR/package.json: `ci` when a lockfile ships, otherwise `install` without writing one (a new lockfile
# would look like a local change). Dev dependencies are left out, and no install scripts run (no prepare
# build without its dev dependencies, no code run at install): ship built output. Fails when there is
# nothing to install.
NPM_ARGS=()
npm_dependency_args() {
    local dir="$1" json
    NPM_ARGS=()
    [[ -f "$dir/package.json" ]] || return 1
    json="$(tr -d ' \t\r\n' < "$dir/package.json")"
    [[ "$json" == *'"dependencies":{"'* ]] || return 1
    if [[ -f "$dir/package-lock.json" || -f "$dir/npm-shrinkwrap.json" ]]; then
        NPM_ARGS=(ci --omit=dev --no-audit --no-fund --ignore-scripts)
    else
        NPM_ARGS=(install --omit=dev --no-audit --no-fund --ignore-scripts --no-package-lock)
    fi
}

# pi_install_dependencies INDEX DIR: installs the item's npm dependencies into DIR, the staged copy, so a
# failure leaves the installed copy untouched. node_modules is junk, so it never counts in the hash.
pi_install_dependencies() {
    local i=$1 dir="$2" name="${C_NAME[$1]}" log
    npm_dependency_args "$dir" || return 0
    if ! command -v npm >/dev/null 2>&1; then
        ui_row "✗" "$UI_RED" "$name" "npm is missing" "it has npm dependencies; install node first: ./setup install node"
        return 1
    fi
    if ! log="$(cd "$dir" && npm "${NPM_ARGS[@]}" 2>&1)"; then
        ui_row "✗" "$UI_RED" "$name" "npm ${NPM_ARGS[0]} failed" "the installed copy is unchanged"
        printf '%s\n' "$log" | tail -n 20 | sed 's/^/      /' >&2
        return 1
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
    local i=$1 file name temporary hash
    file="$(pi_state_file "${C_KIND[i]}")"
    name="$(pi_item_name "$i")"
    temporary="$file.$$.tmp"
    mkdir -p "$(dirname "$file")" || return 1
    hash="$(hash_item "$(pi_source_path "$i")")" || { rm -f "$temporary"; return 1; }
    {
        [[ -f "$file" ]] && awk -F '\t' -v key="$name" '$1 != key' "$file"
        printf '%s\t%s\n' "$name" "$hash"
    } > "$temporary" || { rm -f "$temporary"; return 1; }
    if ! mv "$temporary" "$file"; then
        rm -f "$temporary"
        return 1
    fi
}

# pi_state INDEX: prints new | current | update | changed.
pi_state() {
    local i=$1 kind name target source_hash target_hash previous
    kind="${C_KIND[i]}"
    name="$(pi_item_name "$i")"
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
    # An install from before the junk rule recorded a hash with the checkout's junk in it (a .DS_Store, a
    # __pycache__), and copied that junk too. Such a copy is unedited when that older hash still matches.
    # Installing or updating it records the new hash, so this fallback fades out.
    elif [[ -n "$previous" && -d "$target" && ! -L "$target" && "$(HASH_WITH_JUNK=true hash_item "$target")" == "$previous" ]]; then
        echo update
    else
        echo changed
    fi
}

# pi_package_state INDEX: prints installed | missing | unknown (pi is not on PATH). `pi list` prints each
# configured package source on its own indented line, such as "  npm:pi-web-access@0.48.0".
pi_package_state() {
    local source="${C_SOURCE[$1]}"
    command -v pi >/dev/null 2>&1 || { echo unknown; return 0; }
    if pi list 2>/dev/null | sed 's/^[[:space:]]*//' | grep -Fxq "$source"; then
        echo installed
    else
        echo missing
    fi
}

# pi_planned INDEX: 0 when the item is in the plan to change something in this run.
pi_planned() {
    local i=$1 k
    for ((k = 0; k < ${#PLAN_IDX[@]}; k++)); do
        if [[ "${PLAN_IDX[k]}" == "$i" ]]; then
            case "${PLAN_ACTION[k]}" in
                absent|ignore) return 1 ;;
                *) return 0 ;;
            esac
        fi
    done
    return 1
}

# pi_cli_ready: 0 when pi is on PATH, or in a dry run when this run would install it first.
pi_cli_ready() {
    local index
    command -v pi >/dev/null 2>&1 && return 0
    [[ "$DRY_RUN" == true ]] && index="$(catalog_index pi)" && pi_planned "$index"
}

# pi_folder_ready: 0 when the pi agent folder exists, or pi is (or would be) installed to use a new one.
pi_folder_ready() {
    [[ -d "$(pi_dir)" ]] || pi_cli_ready
}

# Replaced extensions. An old copy would keep loading next to its replacement.
retire_extensions() {
    local name path
    [[ "$RETIRED_DONE" == true ]] && return 0
    RETIRED_DONE=true
    for name in $RETIRED_EXTENSIONS; do
        path="$(pi_dir)/extensions/$name"
        [[ -e "$path" || -L "$path" ]] || continue
        if [[ "$DRY_RUN" == true ]]; then
            ui_row "-" "$UI_YELLOW" "$name" "would remove" "retired; replaced by latest-model and mini-agents routing"
        else
            rm -rf "${path:?}"
            PI_CHANGED=true
            ui_row "-" "$UI_YELLOW" "$name" "removed" "retired; replaced by latest-model and mini-agents routing"
        fi
    done
}

# permission-gate used to be permission-gate.ts plus permissions.json in the extensions folder. The old
# gate is moved out of the folder Pi loads so two gates never run at once, but only when its replacement
# is installed or in this run's plan; otherwise the old gate keeps working. The user's mode moves to the
# new config location. If that conversion fails, permissions.json stays where it is and a warning says so.
migrate_permission_gate() {
    local extensions legacy legacy_config mode_file backup index move_config=true
    extensions="$(pi_dir)/extensions"
    legacy="$extensions/permission-gate.ts"
    legacy_config="$extensions/permissions.json"
    mode_file="$(pi_dir)/permissions.json"
    backup="$(pi_dir)/backups/permission-gate-$(date +%Y%m%d%H%M%S)"
    [[ -e "$legacy" || -e "$legacy_config" ]] || return 0
    index="$(catalog_index permission-gate)" || return 0
    [[ -d "$extensions/permission-gate" ]] || pi_planned "$index" || return 0
    if [[ "$DRY_RUN" == true ]]; then
        ui_row "↻" "$UI_GREEN" "legacy gate" "would move to backups" "old permission-gate.ts / permissions.json"
        return 0
    fi
    if [[ -f "$legacy_config" && ! -e "$mode_file" ]]; then
        if command -v node >/dev/null 2>&1 && node -e '
            const fs = require("fs");
            const old = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
            const mode = old.mode === "fullAuto" ? "safeMode" : old.mode;
            fs.writeFileSync(process.argv[2], JSON.stringify(mode ? { mode } : {}, null, 2) + "\n");
        ' "$legacy_config" "$mode_file" 2>/dev/null && [[ -f "$mode_file" ]]; then
            :
        else
            move_config=false
            ui_warn "could not convert $legacy_config to $mode_file (node is missing or the file is not valid JSON); the file is left in place"
        fi
    fi
    mkdir -p "$backup"
    if [[ -e "$legacy" ]]; then
        mv "$legacy" "$backup/"
        state_remove "$extensions/.fresh-start-state" "permission-gate.ts"
    fi
    if [[ "$move_config" == true && -e "$legacy_config" ]]; then
        mv "$legacy_config" "$backup/"
        state_remove "$extensions/.fresh-start-state" "permissions.json"
    fi
    PI_CHANGED=true
    ui_row "↻" "$UI_GREEN" "legacy gate" "moved to backups" "${backup/#$HOME/~}"
}

# An extension that became a folder (context-usage.ts -> context-usage/) must not load twice. The .ts is
# moved only when its folder is installed or is part of this run.
migrate_file_to_folder() {
    local i=$1 name target_dir backup
    name="$(pi_item_name "$i")"
    target_dir="$(pi_target_dir "${C_KIND[i]}")"
    [[ -d "$(pi_source_path "$i")" && -f "$target_dir/$name.ts" ]] || return 0
    [[ -d "$target_dir/$name" ]] || pi_planned "$i" || return 0
    if [[ "$DRY_RUN" == true ]]; then
        ui_row "↻" "$UI_GREEN" "${C_NAME[i]}.ts" "would move to backups" "replaced by ${C_NAME[i]}/"
        return 0
    fi
    backup="$(pi_dir)/backups"
    mkdir -p "$backup"
    mv "$target_dir/$name.ts" "$backup/$name.ts.$(date +%Y%m%d%H%M%S)"
    state_remove "$target_dir/.fresh-start-state" "$name.ts"
    PI_CHANGED=true
    ui_row "↻" "$UI_GREEN" "${C_NAME[i]}.ts" "moved to backups" "replaced by ${C_NAME[i]}/"
}

# pi_migrations: the retired-extension and legacy-file migrations. setup runs this once per run, before the
# first pi item, whenever the plan contains a pi item, whatever each item's action is.
pi_migrations() {
    local i
    retire_extensions
    migrate_permission_gate
    for ((i = 0; i < ${#C_NAME[@]}; i++)); do
        [[ "${C_KIND[i]}" == pi-extension ]] && migrate_file_to_folder "$i"
    done
    return 0
}

# replacement_ready NAME: 0 when the catalog item NAME is installed, or in a dry run in this run's plan.
# setup retires what it replaced after the plan ran, so a failed install never removes the old one. Only a
# run whose plan has the replacement retires anything: an old plugin the user put back on purpose stays
# until they install or update the replacement again.
replacement_ready() {
    local i target
    i="$(catalog_index "$1")" || return 1
    pi_planned "$i" || return 1
    [[ "$DRY_RUN" == true ]] && return 0
    case "${C_FAMILY[i]}" in
        copy)
            target="$(pi_target_dir "${C_KIND[i]}")/$(pi_item_name "$i")"
            [[ -e "$target" || -L "$target" ]]
            ;;
        package) [[ "$(pi_package_state "$i")" == installed ]] ;;
        *) system_installed "$i" ;;
    esac
}

# retire_pi_packages: removes the third-party pi packages in RETIRED_PI_PACKAGES whose replacement is ready,
# so two providers for the same models do not load side by side. `pi list` prints one source per indented
# line ("  git:github.com/huaxel/pi-vibe-acp@v1.2.0"); a source matches with or without an @ref. A failed
# `pi remove` is a warning: the old package keeps working next to its replacement.
retire_pi_packages() {
    local line replacement label sources base listing="" listed=false source log
    command -v pi >/dev/null 2>&1 || return 0
    while IFS= read -r line; do
        [[ -n "$line" ]] || continue
        read -r replacement label sources <<< "$line"
        replacement_ready "$replacement" || continue
        if [[ "$listed" == false ]]; then
            listing="$(pi list 2>/dev/null </dev/null | awk 'NF { print $1 }')" || listing=""
            listed=true
        fi
        while IFS= read -r source; do
            [[ -n "$source" ]] || continue
            for base in $sources; do
                [[ "$source" == "$base" || "$source" == "$base@"* ]] || continue
                if [[ "$DRY_RUN" == true ]]; then
                    ui_row "-" "$UI_YELLOW" "$label" "would remove" "replaced by $replacement; pi remove $source"
                elif log="$(pi remove "$source" 2>&1 </dev/null)"; then
                    # shellcheck disable=SC2034  # read by setup for the next-step hint
                    PI_CHANGED=true
                    ui_row "-" "$UI_YELLOW" "$label" "removed" "replaced by $replacement"
                else
                    ui_warn "pi remove $source failed, so $label still loads next to $replacement. Retry: pi remove $source"
                    printf '%s\n' "$log" | tail -n 20 | sed 's/^/      /' >&2
                fi
                break
            done
        done <<< "$listing"
    done <<< "$RETIRED_PI_PACKAGES"
}

# roam_source_entries JSON: prints "source<TAB>path<TAB>plugin,plugin" for each source that
# `pi-roam plugin sources --json` reports, such as {"v":1,"sources":[{"source":"dir:/Users/me/x","label":
# "~/x",...,"running":{"kind":"dir","path":"/Users/me/x"},...,"plugins":["local.x"],...}]}. The path is the
# folder of a dir: source, else the running path when there is one.
roam_source_entries() {
    printf '%s' "$1" | awk '{
        n = split($0, parts, /"source":"/)
        for (k = 2; k <= n; k++) {
            chunk = parts[k]
            source = substr(chunk, 1, index(chunk, "\"") - 1)
            path = ""
            if (substr(source, 1, 4) == "dir:") path = substr(source, 5)
            else if (match(chunk, /"path":"[^"]*"/)) path = substr(chunk, RSTART + 8, RLENGTH - 9)
            plugins = ""
            if (match(chunk, /"plugins":\[[^\]]*\]/)) {
                plugins = substr(chunk, RSTART + 11, RLENGTH - 12)
                gsub(/"/, "", plugins)
            }
            print source "\t" path "\t" plugins
        }
    }'
}

# The folders retire_roam_folder_hint already named in this run.
ROAM_HINTED_FOLDERS=""

# retire_roam_folder_hint PATH: the removed source's folder stays on disk (it may hold the user's own
# changes); says where it is and how big, so the user can delete it.
retire_roam_folder_hint() {
    local path="$1" size shown remove
    [[ -n "$path" && -d "$path" ]] || return 0
    case "$ROAM_HINTED_FOLDERS" in *"|$path|"*) return 0 ;; esac
    ROAM_HINTED_FOLDERS="$ROAM_HINTED_FOLDERS|$path|"
    size="$(du -sh "$path" 2>/dev/null | awk '{ print $1 }')"
    shown="${path/#$HOME/~}"
    # A ~ only expands unquoted, so a path with spaces is shown in full and quoted.
    if [[ "$shown" == *[[:space:]]* ]]; then remove="rm -rf '$path'"; else remove="rm -rf $shown"; fi
    ui_note "      Its folder is still on disk: $shown (${size:-size unknown}). Delete it when you no longer need it: $remove"
}

# retire_roam_pi NAME RULES: removes the sources of the running Pi NAME that match RULES (lines of
# "replacement folder plugin" from RETIRED_ROAM_SOURCES).
retire_roam_pi() {
    local pi_name="$1" rules="$2" json entries source path plugins replacement folder plugin detail log
    if ! json="$("${PI_ROAM_CMD[@]}" plugin sources --json --pi "$pi_name" 2>/dev/null </dev/null)" \
        || [[ "$json" != *'"sources":['* ]]; then
        ui_warn "Could not read the plugin sources of Pi $pi_name (pi-roam plugin sources --json), so replaced plugin sources were not checked."
        return 0
    fi
    entries="$(roam_source_entries "$json")"
    while IFS=$'\t' read -r source path plugins; do
        [[ -n "$source" ]] || continue
        while read -r replacement folder plugin; do
            [[ -n "$replacement" ]] || continue
            # The plugin list decides when Roam reports one; the folder name only when it does not.
            if [[ -n "$plugins" ]]; then
                [[ ",$plugins," == *",$plugin,"* ]] || continue
            else
                [[ "${path%/}" == */"$folder" ]] || continue
            fi
            detail="replaced by $replacement (Pi $pi_name)"
            if [[ "$plugins" == *,* ]]; then
                # Removing the source would also remove the other plugins it provides.
                ui_warn "The Pi Roam source $source (Pi $pi_name) provides $plugin next to other plugins ($plugins), so it was kept. Remove $plugin from it by hand, or it loads next to $replacement."
            elif [[ "$DRY_RUN" == true ]]; then
                ui_row "-" "$UI_YELLOW" "$folder" "would remove" "$detail"
            elif log="$("${PI_ROAM_CMD[@]}" plugin remove "$source" --pi "$pi_name" 2>&1 </dev/null)"; then
                ui_row "-" "$UI_YELLOW" "$folder" "removed" "$detail"
                retire_roam_folder_hint "$path"
            else
                ui_warn "pi-roam plugin remove $source --pi $pi_name failed, so $folder still loads next to $replacement. Remove it on Pi Roam's Plugins page."
                printf '%s\n' "$log" | tail -n 20 | sed 's/^/      /' >&2
            fi
            break
        done <<< "$rules"
    done <<< "$entries"
}

# retire_roam_sources: removes the Pi Roam plugin sources in RETIRED_ROAM_SOURCES whose replacement is
# ready, from every running Pi. Only a running Pi can list and remove its sources; a stopped one gets a
# hint, and the next run checks it again. The source's folder is never deleted. Nothing here fails the run.
retire_roam_sources() {
    local line replacement folder plugin rules="" folders="" code=0 pis name state status waiting=""
    while IFS= read -r line; do
        [[ -n "$line" ]] || continue
        read -r replacement folder plugin <<< "$line"
        replacement_ready "$replacement" || continue
        rules="$rules$replacement $folder $plugin"$'\n'
        folders="${folders:+$folders, }$folder"
    done <<< "$RETIRED_ROAM_SOURCES"
    [[ -n "$rules" ]] || return 0
    # Without a usable pi-roam CLI no source can be registered; roam_apply reports a bad PI_ROAM_BIN.
    pi_roam_command || return 0
    if pis="$(roam_pis)"; then
        while IFS=$'\t' read -r name state; do
            [[ -n "$name" ]] || continue
            if [[ "$state" == running ]]; then
                retire_roam_pi "$name" "$rules"
            else
                waiting="${waiting:+$waiting, }$name ($state)"
            fi
        done <<< "$pis"
    else
        # A CLI without `list`: the default Pi's status decides, as in roam_apply.
        code=0
        status="$("${PI_ROAM_CMD[@]}" status 2>/dev/null </dev/null)" || code=$?
        if [[ $code -eq 0 && "$status" != "not running"* ]]; then
            retire_roam_pi default "$rules"
        else
            waiting="default (not running)"
        fi
    fi
    if [[ -n "$waiting" ]]; then
        ui_note "Pi Roam is not running for: $waiting. The replaced plugin source ($folders) is checked there the next time ./setup installs or updates its replacement."
    fi
}

# pi_run INDEX ACTION: ACTION is install | update | overwrite | current | keep.
pi_run() {
    local i=$1 action=$2 kind name target_name target_dir target_path source_path detail verb dry_verb glyph
    kind="${C_KIND[i]}"
    name="${C_NAME[i]}"
    target_name="$(pi_item_name "$i")"
    target_dir="$(pi_target_dir "$kind")"
    target_path="$target_dir/$target_name"
    source_path="$(pi_source_path "$i")"
    detail="$(catalog_description "$i")"

    if [[ "$action" == current ]]; then
        # Recording the state adopts an identical copy that an earlier installer left without one.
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
    # Skills and Roam plugins live in their own folders and create them. Extensions and prompts need the
    # agent folder, or pi (the pi-dir flag).
    if kind_has_flag "$i" pi-dir && ! pi_folder_ready; then
        ui_row "✗" "$UI_RED" "$name" "no pi folder" "$(pi_dir) is missing; install pi first: ./setup install pi"
        RESULT_FAILED+=("$name")
        return 1
    fi

    case "$action" in
        install) glyph="+"; verb=installed; dry_verb="would install" ;;
        update) glyph="↑"; verb=updated; dry_verb="would update" ;;
        overwrite) glyph="↻"; verb=overwritten; dry_verb="would overwrite" ;;
        *) return 1 ;;
    esac
    if [[ "$DRY_RUN" == true ]]; then
        verb="$dry_verb"
        if npm_dependency_args "$source_path"; then
            printf '      Would run: npm %s (in the new copy of %s)\n' "${NPM_ARGS[*]}" "$target_path"
        fi
    else
        if [[ ! -d "$target_dir" ]]; then
            mkdir -p "$target_dir" || { ui_row "✗" "$UI_RED" "$name" "cannot create folder" "$target_dir"; RESULT_FAILED+=("$name"); return 1; }
            # Pi Roam refuses a plugin folder that others can write to; a new one is private.
            if kind_has_flag "$i" private; then chmod 700 "$target_dir" || { ui_row "✗" "$UI_RED" "$name" "cannot make folder private" "$target_dir"; RESULT_FAILED+=("$name"); return 1; }; fi
        fi
        # Stage temp files in a hidden directory next to the target, outside the discovery root.
        # Verify same filesystem so mv stays an atomic rename, not copy+delete.
        local staging_dir
        staging_dir="$(dirname "$target_dir")/.staging" || { ui_row "✗" "$UI_RED" "$name" "cannot find staging folder" "$target_dir"; RESULT_FAILED+=("$name"); return 1; }
        mkdir -p "$staging_dir" || { ui_row "✗" "$UI_RED" "$name" "cannot create staging folder" "$staging_dir"; RESULT_FAILED+=("$name"); return 1; }
        local target_dev staging_dev
        target_dev=$(stat -f %d "$target_dir" 2>/dev/null || stat -c %d "$target_dir" 2>/dev/null)
        staging_dev=$(stat -f %d "$staging_dir" 2>/dev/null || stat -c %d "$staging_dir" 2>/dev/null)
        if [[ -z "$target_dev" || -z "$staging_dev" ]]; then
            ui_row "✗" "$UI_RED" "$name" "cannot verify filesystem" "stat failed; refusing non-atomic move"
            RESULT_FAILED+=("$name")
            return 1
        fi
        if [[ "$target_dev" != "$staging_dev" ]]; then
            ui_row "✗" "$UI_RED" "$name" "cross-device staging" "$target_dir is on a different volume"
            RESULT_FAILED+=("$name")
            return 1
        fi
        local tmp_path="$staging_dir/.${target_name}.tmp.$$"
        local old_path="$staging_dir/.${target_name}.old.$$"
        rm -rf "$tmp_path" "$old_path"
        STAGING_TMP="$tmp_path" STAGING_OLD="$old_path" STAGING_TARGET="$target_path"
        if ! copy_item "$source_path" "$tmp_path"; then
            rm -rf "$tmp_path"
            ui_row "✗" "$UI_RED" "$name" "copy failed" "$target_path"
            RESULT_FAILED+=("$name")
            return 1
        fi
        if ! pi_install_dependencies "$i" "$tmp_path"; then
            rm -rf "$tmp_path"
            RESULT_FAILED+=("$name")
            return 1
        fi
        # Preserve the old item until the replacement is in place; rename within the same directory is atomic.
        if [[ -e "$target_path" || -L "$target_path" ]]; then
            if ! mv "$target_path" "$old_path"; then
                rm -rf "$tmp_path"
                ui_row "✗" "$UI_RED" "$name" "replace failed" "$target_path"
                RESULT_FAILED+=("$name")
                return 1
            fi
        fi
        if ! mv "$tmp_path" "$target_path"; then
            [[ -e "$old_path" || -L "$old_path" ]] && mv "$old_path" "$target_path"
            rm -rf "$tmp_path"
            ui_row "✗" "$UI_RED" "$name" "replace failed" "$target_path"
            RESULT_FAILED+=("$name")
            return 1
        fi
        if ! pi_record "$i"; then
            rm -rf "$target_path"
            if [[ -e "$old_path" || -L "$old_path" ]]; then
                if ! mv "$old_path" "$target_path"; then
                    ui_warn "could not restore $target_path; previous item remains at $old_path"
                fi
            fi
            rm -f "$tmp_path"
            ui_row "✗" "$UI_RED" "$name" "state record failed" "$target_path"
            RESULT_FAILED+=("$name")
            return 1
        fi
        rm -rf "$old_path"
        STAGING_TMP=""
    fi
    # In a dry run too: setup only prints the /reload hint after a real run, and roam_apply says what it would do.
    pi_notify "$i"
    ui_row "$glyph" "$UI_GREEN" "$name" "$verb" "$detail"
    RESULT_CHANGED+=("$name")
}

# pi_package_run INDEX: installs the pinned npm package through pi. Packages that pi already lists at this
# source are reported as already set up by setup before this runs.
pi_package_run() {
    local i=$1 name="${C_NAME[$1]}" source="${C_SOURCE[$1]}" detail log
    detail="$(catalog_description "$i")"
    if ! pi_cli_ready; then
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
        pi_notify "$i"
    else
        ui_row "✗" "$UI_RED" "$name" "pi install failed" "retry: pi install $source"
        printf '%s\n' "$log" | tail -n 20 | sed 's/^/      /' >&2
        RESULT_FAILED+=("$name")
        return 1
    fi
}

# pi_roam_command: sets PI_ROAM_CMD to the pi-roam CLI. Returns 1 when Pi Roam is not installed, and 2 when
# PI_ROAM_BIN names something that is not an executable file. PI_ROAM_BIN names the CLI outright (tests
# point it at a shim); then pi-roam on PATH; then the CLI inside the app at PI_ROAM_APP, which the app does
# not put on PATH.
pi_roam_command() {
    local runtime="$PI_ROAM_APP/Contents/Resources/runtime"
    local script="$runtime/pi-roam/node_modules/@earendil-works/pi-roam/dist/pi-roam.js"
    PI_ROAM_CMD=()
    if [[ -n "${PI_ROAM_BIN:-}" ]]; then
        [[ -f "$PI_ROAM_BIN" && -x "$PI_ROAM_BIN" ]] || return 2
        PI_ROAM_CMD=("$PI_ROAM_BIN")
    elif command -v pi-roam >/dev/null 2>&1; then
        PI_ROAM_CMD=(pi-roam)
    elif [[ -x "$runtime/node/bin/node" && -f "$script" ]]; then
        PI_ROAM_CMD=("$runtime/node/bin/node" "$script")
    fi
    [[ ${#PI_ROAM_CMD[@]} -gt 0 ]]
}

# roam_pis: prints "name<TAB>state" for each Pi that `pi-roam list --json` reports, such as
# {"v":1,"pis":[{"name":"default","state":"running","port":8799,"dataDir":"..."}]}. Fails when the CLI
# fails or the answer is not that shape.
roam_pis() {
    local listing
    listing="$("${PI_ROAM_CMD[@]}" list --json 2>/dev/null)" || return 1
    [[ "$listing" == *'"pis":['* ]] || return 1
    printf '%s' "$listing" | tr '{' '\n' | awk '
        match($0, /"name":"[^"]*"/) {
            name = substr($0, RSTART + 8, RLENGTH - 9)
            if (match($0, /"state":"[^"]*"/)) print name "\t" substr($0, RSTART + 9, RLENGTH - 10)
        }'
}

# roam_apply_pi NAME: runs `pi-roam apply --pi NAME`, or says it would in a dry run.
roam_apply_pi() {
    local log
    if [[ "$DRY_RUN" == true ]]; then
        ui_row "↻" "$UI_GREEN" "pi-roam" "would apply" "Pi $1 would load the changed plugins"
        return 0
    fi
    if log="$("${PI_ROAM_CMD[@]}" apply --pi "$1" 2>&1)"; then
        ui_row "↻" "$UI_GREEN" "pi-roam" "applied" "Pi $1 loaded the changed plugins"
    else
        ui_warn "pi-roam apply --pi $1 failed. Press Apply on Pi Roam's Plugins page to load the changed plugins."
        printf '%s\n' "$log" | tail -n 20 | sed 's/^/      /' >&2
    fi
}

# roam_apply: after a run that changed a Pi Roam plugin, asks every running Pi to load the changes with one
# `pi-roam apply --pi <name>` each (every Pi loads the plugins folder). A stopped Pi loads them when it
# starts. When Pi Roam is not installed or no Pi is running it says so; that never fails the run. A dry
# run only asks `pi-roam list`, which changes nothing. A CLI without `list` falls back to the default Pi's
# `pi-roam status`.
roam_apply() {
    local code=0 pis name state status running=0 waiting=""
    [[ "$ROAM_CHANGED" == true ]] || return 0
    pi_roam_command || code=$?
    if [[ $code -eq 2 ]]; then
        ui_warn "PI_ROAM_BIN=$PI_ROAM_BIN is not an executable file, so the changed Pi Roam plugins were not applied."
        return 0
    elif [[ $code -ne 0 ]]; then
        ui_note "Pi Roam is not installed. Once it is (brew install --cask pi-roam), it loads the plugins in $(roam_plugins_dir) when it starts."
        return 0
    fi
    if pis="$(roam_pis)"; then
        while IFS=$'\t' read -r name state; do
            [[ -n "$name" ]] || continue
            case "$state" in
                running) running=$((running + 1)); roam_apply_pi "$name" ;;
                stopped) ;;
                *) waiting="${waiting:+$waiting, }$name ($state)" ;;
            esac
        done <<< "$pis"
    else
        # The real CLI prints "not running" and exits 1 for a stopped Pi.
        code=0
        status="$("${PI_ROAM_CMD[@]}" status 2>/dev/null)" || code=$?
        status="${status%%$'\n'*}"
        if [[ "$status" == "not running"* ]]; then
            :
        elif [[ $code -ne 0 ]]; then
            waiting="default (${status:-no answer from pi-roam status})"
        else
            running=1
            roam_apply_pi default
        fi
    fi
    if [[ -n "$waiting" ]]; then
        ui_warn "Pi Roam is not ready: $waiting. Once it runs, load the changed plugins with: pi-roam apply --pi <name>"
    elif [[ $running -eq 0 ]]; then
        ui_note "Pi Roam is not running. It loads the changed plugins when it starts."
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
