#!/bin/bash
#
# lib/catalog.sh - load lib/catalog.tsv and resolve item and category names for ./setup.
#
# Columns (tab-separated, "-" means empty): name, category, kind, probe, source, requires, description.
#   kind   a row of lib/kinds.tsv, which says how the kind is checked and installed
#   probe  command (formula), app bundle or file (cask, config); special kinds use their own checks
#   source brew formula or cask token, repo path, or npm: / git: spec
#   requires  space-separated item names installed with this one

# shellcheck disable=SC2034  # the C_* arrays are read by the other lib/ modules
C_NAME=()
C_CATEGORY=()
C_KIND=()
C_PROBE=()
C_SOURCE=()
C_REQUIRES=()
C_DESC=()
# C_FAMILY[i] is the family of item i's kind: machine | copy | package | source.
C_FAMILY=()
SEL=()
# lib/kinds.tsv, one entry per kind.
K_KIND=()
K_FAMILY=()
K_TARGET=()
K_NAME=()
K_FLAGS=()
K_NOTIFY=()

catalog_field() {
    if [[ "$1" == - ]]; then printf ''; else printf '%s' "$1"; fi
}

kinds_load() {
    local kind family target name flags notify
    while IFS=$'\t' read -r kind family target name flags notify; do
        [[ -z "$kind" || "$kind" == \#* ]] && continue
        [[ "$flags" == - ]] && flags=""
        [[ "$notify" == - ]] && notify=""
        K_KIND+=("$kind")
        K_FAMILY+=("$family")
        K_TARGET+=("$target")
        K_NAME+=("$name")
        K_FLAGS+=("$flags")
        K_NOTIFY+=("$notify")
    done < "$KINDS_FILE"
}

# kind_index KIND: prints the kind's index in the K_* arrays, or fails for an unknown kind.
kind_index() {
    local k
    for ((k = 0; k < ${#K_KIND[@]}; k++)); do
        if [[ "${K_KIND[k]}" == "$1" ]]; then
            printf '%s' "$k"
            return 0
        fi
    done
    return 1
}

catalog_load() {
    local name category kind probe source requires description k
    kinds_load
    while IFS=$'\t' read -r name category kind probe source requires description; do
        [[ -z "$name" || "$name" == \#* ]] && continue
        # "-" marks an empty field. Plain assignments avoid a subshell per field.
        [[ "$probe" == - ]] && probe=""
        [[ "$source" == - ]] && source=""
        [[ "$requires" == - ]] && requires=""
        [[ "$description" == - ]] && description=""
        C_NAME+=("$name")
        C_CATEGORY+=("$category")
        C_KIND+=("$kind")
        C_PROBE+=("$probe")
        C_SOURCE+=("$source")
        C_REQUIRES+=("$requires")
        C_DESC+=("$description")
        if ! k="$(kind_index "$kind")"; then
            ui_error "lib/catalog.tsv: $name has unknown kind \"$kind\" (see lib/kinds.tsv)"
            exit 2
        fi
        C_FAMILY+=("${K_FAMILY[k]}")
    done < "$CATALOG_FILE"
}

# expand_home PATH: resolves a leading ~ to $HOME.
expand_home() {
    printf '%s' "${1/#\~/$HOME}"
}

catalog_index() {
    local i
    for ((i = 0; i < ${#C_NAME[@]}; i++)); do
        if [[ "${C_NAME[i]}" == "$1" ]]; then
            printf '%s' "$i"
            return 0
        fi
    done
    return 1
}

# Each category once, in catalog order.
catalog_categories() {
    local i seen=" "
    for ((i = 0; i < ${#C_NAME[@]}; i++)); do
        case "$seen" in
            *" ${C_CATEGORY[i]} "*) ;;
            *)
                seen+="${C_CATEGORY[i]} "
                printf '%s\n' "${C_CATEGORY[i]}"
                ;;
        esac
    done
}

catalog_has_category() {
    local category
    while IFS= read -r category; do
        [[ "$category" == "$1" ]] && return 0
    done < <(catalog_categories)
    return 1
}

catalog_members() {
    local i
    for ((i = 0; i < ${#C_NAME[@]}; i++)); do
        [[ "${C_CATEGORY[i]}" == "$1" ]] && printf '%s\n' "$i"
    done
}

# catalog_is_pi INDEX: 0 for a pi item (every family but machine), which update and the pi migrations cover.
catalog_is_pi() {
    [[ "${C_FAMILY[$1]}" != machine ]]
}

category_label() {
    case "$1" in
        core) printf 'Core' ;;
        dev-tools) printf 'Development tools' ;;
        editor) printf 'Editor' ;;
        productivity) printf 'Productivity' ;;
        kubernetes) printf 'Kubernetes' ;;
        cli-tools) printf 'CLI tools' ;;
        pi-extensions) printf 'Pi extensions' ;;
        pi-skills) printf 'Pi skills' ;;
        pi-roam-plugins) printf 'Pi Roam plugins' ;;
        *) printf '%s' "$1" ;;
    esac
}

# Short description of a category for the picker's groups screen.
category_summary() {
    case "$1" in
        core) printf 'Shell, git, node, pi' ;;
        dev-tools) printf 'Lazygit, tmux, VS Code' ;;
        editor) printf 'Zed and its settings' ;;
        productivity) printf 'Apps for daily work' ;;
        kubernetes) printf 'Docker and cluster tools' ;;
        cli-tools) printf 'Everyday terminal tools' ;;
        pi-extensions) printf 'Commands, guards, prompts' ;;
        pi-skills) printf 'Reusable skills for pi' ;;
        pi-roam-plugins) printf 'Plugins for the Pi Roam app' ;;
        *) printf '' ;;
    esac
}

# Description from the catalog, or for a pi-skill the first sentence of its SKILL.md front matter.
catalog_description() {
    local i=$1 text
    if [[ -n "${C_DESC[i]}" ]]; then
        printf '%s' "${C_DESC[i]}"
        return 0
    fi
    text="$(awk '
        NR == 1 && $0 != "---" { exit }
        NR > 1 && $0 == "---" { exit }
        want { sub(/^[ \t]+/, ""); print; exit }
        /^description:/ {
            sub(/^description:[ \t]*/, "")
            if ($0 == "" || $0 ~ /^[>|][-+]?$/) { want = 1; next }
            print; exit
        }' "$ROOT/${C_SOURCE[i]}/SKILL.md" 2>/dev/null)"
    text="${text#\"}"
    text="${text%\"}"
    text="${text%%. *}"
    text="${text%.}"
    [[ ${#text} -gt 60 ]] && text="${text:0:57}..."
    printf '%s' "$text"
}

edit_distance() {
    local a="$1" b="$2" i j la lb cost del ins sub
    local -a prev cur
    la=${#a}
    lb=${#b}
    for ((j = 0; j <= lb; j++)); do prev[j]=$j; done
    for ((i = 1; i <= la; i++)); do
        cur[0]=$i
        for ((j = 1; j <= lb; j++)); do
            if [[ "${a:i-1:1}" == "${b:j-1:1}" ]]; then cost=0; else cost=1; fi
            del=$((prev[j] + 1))
            ins=$((cur[j - 1] + 1))
            sub=$((prev[j - 1] + cost))
            cur[j]=$del
            [[ $ins -lt ${cur[j]} ]] && cur[j]=$ins
            [[ $sub -lt ${cur[j]} ]] && cur[j]=$sub
        done
        prev=("${cur[@]}")
    done
    printf '%s' "${prev[lb]}"
}

# Up to three names that are close to the input (edit distance 3 or less, or containing it).
catalog_suggest() {
    local input="$1" i name names
    names=()
    for ((i = 0; i < ${#C_NAME[@]}; i++)); do names+=("${C_NAME[i]}"); done
    while IFS= read -r category; do names+=("$category"); done < <(catalog_categories)
    for name in "${names[@]}"; do
        if [[ "$name" == *"$input"* || "$(edit_distance "$input" "$name")" -le 3 ]]; then
            printf '%s %s\n' "$(edit_distance "$input" "$name")" "$name"
        fi
    done | sort -n | awk '!seen[$2]++' | head -n 3 | awk '{ printf "%s%s", (NR > 1 ? ", " : ""), $2 }'
}

# catalog_mark INDEX: selects an item and, recursively, what it requires (see the note on installed items).
catalog_mark() {
    local i=$1 req r
    local satisfied=""
    [[ "${SEL[i]:-0}" == 1 ]] && return 0
    SEL[i]=1
    # shellcheck disable=SC2086  # requires is a space-separated list of names
    for req in ${C_REQUIRES[i]}; do
        r="$(catalog_index "$req")" || continue
        [[ "${SEL[r]:-0}" == 1 ]] && continue
        # A machine item that is already set up does not bring its requirements: pi installed through
        # nvm needs neither the node formula nor Homebrew. Checked once, and only when a requirement is
        # not selected yet. Pi items always bring theirs.
        if [[ -z "$satisfied" ]]; then
            satisfied=no
            if ! catalog_is_pi "$i" && system_installed "$i"; then satisfied=yes; fi
        fi
        [[ "$satisfied" == yes ]] && return 0
        catalog_mark "$r"
    done
}

# catalog_select TOKEN...: each token is an item, a category, or "all". Marks SEL for the result,
# including required items. Unknown tokens print suggestions and return 2.
catalog_select() {
    local token i status=0 suggestion
    SEL=()
    for token in "$@"; do
        if [[ "$token" == all ]]; then
            for ((i = 0; i < ${#C_NAME[@]}; i++)); do catalog_mark "$i"; done
        elif catalog_has_category "$token"; then
            while IFS= read -r i; do catalog_mark "$i"; done < <(catalog_members "$token")
        elif i="$(catalog_index "$token")"; then
            catalog_mark "$i"
        else
            suggestion="$(catalog_suggest "$token")"
            if [[ -n "$suggestion" ]]; then
                ui_error "Unknown item or category: $token. Did you mean: $suggestion?"
            else
                ui_error "Unknown item or category: $token. Run ./setup list to see them all."
            fi
            status=2
        fi
    done
    return $status
}

# Indexes of the selected items, in catalog order.
catalog_selected() {
    local i
    for ((i = 0; i < ${#C_NAME[@]}; i++)); do
        [[ "${SEL[i]:-0}" == 1 ]] && printf '%s\n' "$i"
    done
}
