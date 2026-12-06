#!/bin/bash
#
# lib/installer-ui.sh - terminal output, confirmation, and the zero-dependency picker used by ./setup.
# Sourced by ./setup. Defines functions and colors only; nothing runs on load except color setup.

if [[ -t 1 ]]; then
    UI_BOLD=$'\033[1m'
    UI_DIM=$'\033[2m'
    UI_GREEN=$'\033[0;32m'
    UI_YELLOW=$'\033[1;33m'
    UI_RED=$'\033[0;31m'
    UI_RESET=$'\033[0m'
else
    UI_BOLD=""
    UI_DIM=""
    UI_GREEN=""
    UI_YELLOW=""
    UI_RED=""
    UI_RESET=""
fi

ui_heading() {
    printf '\n%s%s%s\n' "$UI_BOLD" "$1" "$UI_RESET"
}

ui_note() {
    printf '%s%s%s\n' "$UI_DIM" "$1" "$UI_RESET"
}

ui_warn() {
    printf '  %s!%s %s\n' "$UI_YELLOW" "$UI_RESET" "$1"
}

ui_error() {
    printf '%s%s%s\n' "$UI_RED" "$1" "$UI_RESET" >&2
}

# ui_row GLYPH COLOR NAME ACTION DETAIL: one aligned status line per item.
ui_row() {
    printf '  %s%s%s %-22s %s%-22s%s %s%s%s\n' \
        "$2" "$1" "$UI_RESET" "$3" "$2" "$4" "$UI_RESET" "$UI_DIM" "$5" "$UI_RESET"
}

# ui_confirm PROMPT [Y|N]: reads a yes/no answer from the terminal. Empty input takes the default.
ui_confirm() {
    local prompt="$1" default="${2:-Y}" answer
    if [[ "$default" == Y ]]; then
        printf "%s [Y/n] " "$prompt"
    else
        printf "%s [y/N] " "$prompt"
    fi
    read -r answer || return 1
    case "$answer" in
        y|Y|yes|YES) return 0 ;;
        "") [[ "$default" == Y ]] ;;
        *) return 1 ;;
    esac
}

# ui_pick: a grouped checklist. Groups fold open and closed; a group number toggles every item in it.
#
# Inputs (set by the caller):
#   PICK_TITLE                      heading text
#   PICK_GROUP_LABELS, PICK_GROUP_DETAILS   one entry per group
#   PICK_ITEM_GROUP                 group index of each item
#   PICK_ITEM_VALUE, PICK_ITEM_LABEL, PICK_ITEM_DETAIL   one entry per item
# Output: PICK_RESULT holds the PICK_ITEM_VALUE of every marked item.
# Returns 1 when the user quits.
#
# Keys: a number toggles the row shown with that number, e<n> folds or opens a group, E folds or opens
# all groups, a marks all, n clears, < and > page, Enter continues, q quits.
ui_pick() {
    local ngroups=${#PICK_GROUP_LABELS[@]} nitems=${#PICK_ITEM_VALUE[@]}
    local -a marks expanded row_kind row_index
    local g i r idx total selected value box fold detail max_detail token input error="" page=0
    local nrows width height page_size page_count start end count_marked any_collapsed number

    for ((g = 0; g < ngroups; g++)); do expanded[g]=0; done
    for ((i = 0; i < nitems; i++)); do marks[i]=0; done
    PICK_RESULT=()

    while true; do
        row_kind=()
        row_index=()
        for ((g = 0; g < ngroups; g++)); do
            row_kind+=(G)
            row_index+=("$g")
            [[ "${expanded[g]}" == 1 ]] || continue
            for ((i = 0; i < nitems; i++)); do
                if [[ "${PICK_ITEM_GROUP[i]}" == "$g" ]]; then
                    row_kind+=(I)
                    row_index+=("$i")
                fi
            done
        done
        nrows=${#row_kind[@]}

        width=${COLUMNS:-100}
        height=${LINES:-24}
        [[ "$width" =~ ^[0-9]+$ ]] || width=100
        [[ "$height" =~ ^[0-9]+$ ]] || height=24
        page_size=$((height - 9))
        [[ $page_size -lt 6 ]] && page_size=6
        page_count=$(((nrows + page_size - 1) / page_size))
        [[ $page -ge $page_count ]] && page=$((page_count - 1))
        [[ $page -lt 0 ]] && page=0

        printf '\033[2J\033[H%s%s%s' "$UI_BOLD" "$PICK_TITLE" "$UI_RESET"
        [[ $page_count -gt 1 ]] && printf ' %s(page %d/%d)%s' "$UI_DIM" "$((page + 1))" "$page_count" "$UI_RESET"
        printf '\n%sA number toggles a row; a group number toggles all its items. e<n> folds or opens a group.%s\n\n' "$UI_DIM" "$UI_RESET"

        start=$((page * page_size))
        end=$((start + page_size))
        [[ $end -gt $nrows ]] && end=$nrows
        for ((r = start; r < end; r++)); do
            idx=${row_index[r]}
            if [[ "${row_kind[r]}" == G ]]; then
                total=0
                selected=0
                for ((i = 0; i < nitems; i++)); do
                    if [[ "${PICK_ITEM_GROUP[i]}" == "$idx" ]]; then
                        total=$((total + 1))
                        [[ "${marks[i]}" == 1 ]] && selected=$((selected + 1))
                    fi
                done
                box="[ ]"
                [[ $selected -gt 0 && $selected -lt $total ]] && box="[-]"
                [[ $selected -gt 0 && $selected -eq $total ]] && box="[x]"
                fold=">"
                [[ "${expanded[idx]}" == 1 ]] && fold="v"
                printf '%4d %s %s %s%-22s%s %s%s%s\n' "$((r + 1))" "$box" "$fold" "$UI_BOLD" "${PICK_GROUP_LABELS[idx]}" "$UI_RESET" "$UI_DIM" "${PICK_GROUP_DETAILS[idx]}" "$UI_RESET"
            else
                box="[ ]"
                [[ "${marks[idx]}" == 1 ]] && box="${UI_GREEN}[x]${UI_RESET}"
                detail="${PICK_ITEM_DETAIL[idx]}"
                max_detail=$((width - 46))
                [[ $max_detail -lt 16 ]] && max_detail=16
                [[ ${#detail} -gt $max_detail ]] && detail="${detail:0:$((max_detail - 3))}..."
                printf '%4d %s     %-22s %s%s%s\n' "$((r + 1))" "$box" "${PICK_ITEM_LABEL[idx]}" "$UI_DIM" "$detail" "$UI_RESET"
            fi
        done

        count_marked=0
        for ((i = 0; i < nitems; i++)); do [[ "${marks[i]}" == 1 ]] && count_marked=$((count_marked + 1)); done
        printf '\n%sSelected %d · numbers toggle · e<n> fold/open · E all · a all · n none'  "$UI_DIM" "$count_marked"
        [[ $page_count -gt 1 ]] && printf ' · < > page'
        printf ' · Enter continue · q quit%s\n' "$UI_RESET"
        [[ -n "$error" ]] && printf '%s%s%s\n' "$UI_RED" "$error" "$UI_RESET"
        printf '> '

        read -r input || return 1
        error=""
        input="${input//,/ }"
        case "$input" in
            q|Q) return 1 ;;
            a|A|all)
                for ((i = 0; i < nitems; i++)); do marks[i]=1; done
                ;;
            n|N|none)
                for ((i = 0; i < nitems; i++)); do marks[i]=0; done
                ;;
            E)
                any_collapsed=0
                for ((g = 0; g < ngroups; g++)); do [[ "${expanded[g]}" == 1 ]] || any_collapsed=1; done
                for ((g = 0; g < ngroups; g++)); do expanded[g]=$any_collapsed; done
                ;;
            '>'|next)
                [[ $page -lt $((page_count - 1)) ]] && page=$((page + 1))
                ;;
            '<'|prev)
                [[ $page -gt 0 ]] && page=$((page - 1))
                ;;
            "")
                PICK_RESULT=()
                for ((i = 0; i < nitems; i++)); do
                    [[ "${marks[i]}" == 1 ]] && PICK_RESULT+=("${PICK_ITEM_VALUE[i]}")
                done
                if [[ ${#PICK_RESULT[@]} -eq 0 ]]; then
                    error="Select at least one item."
                    continue
                fi
                return 0
                ;;
            *)
                for token in $input; do
                    if [[ "$token" =~ ^[eE]([0-9]+)$ ]]; then
                        number=$((10#${BASH_REMATCH[1]}))
                        if [[ $number -lt 1 || $number -gt $nrows ]]; then
                            error="No row $number."
                            break
                        fi
                        idx=${row_index[number - 1]}
                        if [[ "${row_kind[number - 1]}" == I ]]; then idx=${PICK_ITEM_GROUP[idx]}; fi
                        if [[ "${expanded[idx]}" == 1 ]]; then expanded[idx]=0; else expanded[idx]=1; fi
                    elif [[ "$token" =~ ^[0-9]+$ ]]; then
                        number=$((10#$token))
                        if [[ $number -lt 1 || $number -gt $nrows ]]; then
                            error="No row $number."
                            break
                        fi
                        idx=${row_index[number - 1]}
                        if [[ "${row_kind[number - 1]}" == G ]]; then
                            total=0
                            selected=0
                            for ((i = 0; i < nitems; i++)); do
                                if [[ "${PICK_ITEM_GROUP[i]}" == "$idx" ]]; then
                                    total=$((total + 1))
                                    [[ "${marks[i]}" == 1 ]] && selected=$((selected + 1))
                                fi
                            done
                            if [[ $selected -eq $total ]]; then value=0; else value=1; fi
                            for ((i = 0; i < nitems; i++)); do
                                [[ "${PICK_ITEM_GROUP[i]}" == "$idx" ]] && marks[i]=$value
                            done
                        else
                            if [[ "${marks[idx]}" == 1 ]]; then marks[idx]=0; else marks[idx]=1; fi
                        fi
                    else
                        error="Unknown selection: $token"
                        break
                    fi
                done
                ;;
        esac
    done
}
