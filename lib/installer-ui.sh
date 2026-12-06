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

# Width of the name column in ui_row and the picker. ./setup sets it from the longest catalog name.
UI_NAME_WIDTH=22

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
    local name_format="%-${UI_NAME_WIDTH}s"
    # shellcheck disable=SC2059  # the format is built from a number, not from user text
    printf "  %s%s%s $name_format %s%-22s%s %s%s%s\n" \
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

# pick_size: sets PICK_ROWS and PICK_COLS from the terminal, falling back to 24 x 80 when there is none.
pick_size() {
    local size rows cols
    size="$( { stty size </dev/tty; } 2>/dev/null || true)"
    rows=${size%% *}
    cols=${size##* }
    [[ "$rows" =~ ^[0-9]+$ && $rows -gt 0 ]] || rows=24
    [[ "$cols" =~ ^[0-9]+$ && $cols -gt 0 ]] || cols=80
    PICK_ROWS=$rows
    PICK_COLS=$cols
}

# pick_clip TEXT WIDTH: prints TEXT cut to WIDTH characters, ending in "..." when it is cut.
pick_clip() {
    local text="$1" width="$2"
    [[ $width -lt 0 ]] && width=0
    if [[ ${#text} -le $width ]]; then
        printf '%s' "$text"
    elif [[ $width -le 3 ]]; then
        printf '%s' "${text:0:width}"
    else
        printf '%s...' "${text:0:width - 3}"
    fi
}

# ui_pick: a flat, paged checklist. Category header rows and item rows share one numbering. A number
# toggles its row: a header toggles every item in its category, an item toggles itself. A category key
# typed by name does the same as its header number. Keys: a all, n none, < > page, Enter plan, q quit.
#
# Inputs (set by the caller):
#   PICK_TITLE                                   heading text
#   PICK_GROUP_LABELS, PICK_GROUP_KEYS, PICK_GROUP_DETAILS   one entry per category
#   PICK_ITEM_GROUP                              category index of each item; items of a category are adjacent
#   PICK_ITEM_VALUE, PICK_ITEM_LABEL, PICK_ITEM_DETAIL, PICK_ITEM_STATE   one entry per item
# Output: PICK_RESULT holds the PICK_ITEM_VALUE of every marked item. Returns 1 when the user quits.
ui_pick() {
    local ngroups=${#PICK_GROUP_LABELS[@]} nitems=${#PICK_ITEM_VALUE[@]}
    local -a row_kind row_index tokens
    local g i r idx token input error="" page=0 nrows name_width state_width desc_width
    local page_size page_count start end total selected value number count_marked lower key box detail
    local help="# or name toggles · a all · n none · < > page · Enter plan · q quit"

    PICK_MARKS=()
    for ((i = 0; i < nitems; i++)); do PICK_MARKS[i]=0; done
    PICK_RESULT=()

    # Flat row list: every category header, followed by its items.
    nrows=0
    for ((g = 0; g < ngroups; g++)); do
        row_kind[nrows]=G
        row_index[nrows]=$g
        nrows=$((nrows + 1))
        for ((i = 0; i < nitems; i++)); do
            if [[ "${PICK_ITEM_GROUP[i]}" == "$g" ]]; then
                row_kind[nrows]=I
                row_index[nrows]=$i
                nrows=$((nrows + 1))
            fi
        done
    done

    name_width=16
    for ((i = 0; i < nitems; i++)); do
        [[ ${#PICK_ITEM_LABEL[i]} -gt $name_width ]] && name_width=${#PICK_ITEM_LABEL[i]}
    done
    [[ $name_width -gt 28 ]] && name_width=28
    state_width=16

    while true; do
        pick_size
        # Fixed lines: title, help, blank, blank, selected count, error, prompt. Leave one spare line.
        page_size=$((PICK_ROWS - 8))
        [[ $page_size -lt 5 ]] && page_size=5
        page_count=$(((nrows + page_size - 1) / page_size))
        [[ $page -ge $page_count ]] && page=$((page_count - 1))
        [[ $page -lt 0 ]] && page=0

        printf '\033[2J\033[H%s%s%s' "$UI_BOLD" "$PICK_TITLE" "$UI_RESET"
        [[ $page_count -gt 1 ]] && printf ' %s(page %d/%d)%s' "$UI_DIM" "$((page + 1))" "$page_count" "$UI_RESET"
        printf '\n%s%s%s\n\n' "$UI_DIM" "$(pick_clip "$help" $((PICK_COLS - 1)))" "$UI_RESET"

        start=$((page * page_size))
        end=$((start + page_size))
        [[ $end -gt $nrows ]] && end=$nrows
        for ((r = start; r < end; r++)); do
            idx=${row_index[r]}
            number=$((r + 1))
            if [[ "${row_kind[r]}" == G ]]; then
                total=0
                selected=0
                for ((i = 0; i < nitems; i++)); do
                    if [[ "${PICK_ITEM_GROUP[i]}" == "$idx" ]]; then
                        total=$((total + 1))
                        [[ "${PICK_MARKS[i]}" == 1 ]] && selected=$((selected + 1))
                    fi
                done
                box="[ ]"
                [[ $selected -gt 0 && $selected -lt $total ]] && box="[-]"
                [[ $selected -gt 0 && $selected -eq $total ]] && box="[x]"
                detail="${PICK_GROUP_DETAILS[idx]}"
                desc_width=$((PICK_COLS - 1 - 9 - name_width - 1))
                [[ $desc_width -lt 0 ]] && desc_width=0
                printf '%4d %s %s%-*s%s %s%s%s\n' "$number" "$box" "$UI_BOLD" "$name_width" "${PICK_GROUP_LABELS[idx]}" "$UI_RESET" \
                    "$UI_DIM" "$(pick_clip "$detail" "$desc_width")" "$UI_RESET"
            else
                box="[ ]"
                [[ "${PICK_MARKS[idx]}" == 1 ]] && box="${UI_GREEN}[x]${UI_RESET}"
                desc_width=$((PICK_COLS - 1 - 9 - name_width - 1 - 1 - state_width))
                [[ $desc_width -lt 0 ]] && desc_width=0
                detail="$(pick_clip "${PICK_ITEM_DETAIL[idx]}" "$desc_width")"
                printf '%4d %s %-*s %s%-*s%s %s\n' "$number" "$box" "$name_width" "${PICK_ITEM_LABEL[idx]}" \
                    "$UI_DIM" "$desc_width" "$detail" "$UI_RESET" "$(pick_clip "${PICK_ITEM_STATE[idx]}" "$state_width")"
            fi
        done

        count_marked=0
        for ((i = 0; i < nitems; i++)); do [[ "${PICK_MARKS[i]}" == 1 ]] && count_marked=$((count_marked + 1)); done
        printf '\n%sSelected: %d item(s)%s\n' "$UI_DIM" "$count_marked" "$UI_RESET"
        printf '%s%s%s\n' "$UI_RED" "$error" "$UI_RESET"
        printf '> '

        read -r input || return 1
        error=""
        input="${input//,/ }"
        if [[ -z "${input// /}" ]]; then
            PICK_RESULT=()
            for ((i = 0; i < nitems; i++)); do
                [[ "${PICK_MARKS[i]}" == 1 ]] && PICK_RESULT+=("${PICK_ITEM_VALUE[i]}")
            done
            if [[ ${#PICK_RESULT[@]} -eq 0 ]]; then
                error="Select at least one item."
                continue
            fi
            return 0
        fi

        read -r -a tokens <<< "$input"
        for token in ${tokens[@]+"${tokens[@]}"}; do
            lower="$(printf '%s' "$token" | tr '[:upper:]' '[:lower:]')"
            case "$token" in
                q|Q) return 1 ;;
                a|A|all)
                    for ((i = 0; i < nitems; i++)); do PICK_MARKS[i]=1; done
                    ;;
                n|N|none)
                    for ((i = 0; i < nitems; i++)); do PICK_MARKS[i]=0; done
                    ;;
                '>'|next)
                    [[ $page -lt $((page_count - 1)) ]] && page=$((page + 1))
                    ;;
                '<'|prev)
                    [[ $page -gt 0 ]] && page=$((page - 1))
                    ;;
                *)
                    if [[ "$token" =~ ^[0-9]+$ ]]; then
                        number=$((10#$token))
                        if [[ $number -lt 1 || $number -gt $nrows ]]; then
                            error="No row $number."
                            break
                        fi
                        idx=${row_index[number - 1]}
                        if [[ "${row_kind[number - 1]}" == G ]]; then
                            pick_toggle_group "$idx"
                        else
                            if [[ "${PICK_MARKS[idx]}" == 1 ]]; then PICK_MARKS[idx]=0; else PICK_MARKS[idx]=1; fi
                        fi
                    else
                        g=-1
                        for ((i = 0; i < ngroups; i++)); do
                            key="${PICK_GROUP_KEYS[i]}"
                            if [[ "$key" == "$lower" ]]; then g=$i; break; fi
                        done
                        if [[ $g -lt 0 ]]; then
                            error="Unknown selection: $token"
                            break
                        fi
                        pick_toggle_group "$g"
                    fi
                    ;;
            esac
        done
    done
}

# pick_toggle_group GROUP: marks every item of the category, or clears them when all are marked.
pick_toggle_group() {
    local group=$1 i total=0 selected=0 value
    for ((i = 0; i < ${#PICK_ITEM_VALUE[@]}; i++)); do
        if [[ "${PICK_ITEM_GROUP[i]}" == "$group" ]]; then
            total=$((total + 1))
            [[ "${PICK_MARKS[i]}" == 1 ]] && selected=$((selected + 1))
        fi
    done
    if [[ $selected -eq $total ]]; then value=0; else value=1; fi
    for ((i = 0; i < ${#PICK_ITEM_VALUE[@]}; i++)); do
        [[ "${PICK_ITEM_GROUP[i]}" == "$group" ]] && PICK_MARKS[i]=$value
    done
}
