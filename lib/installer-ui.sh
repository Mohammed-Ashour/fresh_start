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

# Picker: two screens, one line per row, never wrapped.
#   groups  one line per category: number, [x] [~] [ ], name, description, item count, status.
#           A number toggles the whole group; o<n> opens group n; a and n select all or none; Enter shows
#           the plan; q quits.
#   group   one line per item of the open group: number, [x] [ ], name, description, status. A number
#           toggles that item; a and n select all or none of the group; b or Enter goes back; q quits.
#           The group pages (< >) only when it does not fit the terminal.
#
# Inputs (set by the caller):
#   PICK_TITLE                                                     heading text
#   PICK_GROUP_LABELS, PICK_GROUP_KEYS, PICK_GROUP_DETAILS, PICK_GROUP_STATUS   one entry per category
#   PICK_ITEM_GROUP                                                category index of each item; items of a category are adjacent
#   PICK_ITEM_VALUE, PICK_ITEM_LABEL, PICK_ITEM_DETAIL, PICK_ITEM_STATE         one entry per item
# Output: PICK_RESULT holds the PICK_ITEM_VALUE of every marked item. Returns 1 when the user quits.

# pick_page_size: sets PICK_PAGE_SIZE, the item rows that fit under the group heading (7 fixed lines and a spare).
pick_page_size() {
    PICK_PAGE_SIZE=$((PICK_ROWS - 8))
    [[ $PICK_PAGE_SIZE -lt 5 ]] && PICK_PAGE_SIZE=5
}

# pick_box FIRST COUNT: sets PICK_BOX to [x] when all COUNT items from FIRST are marked, [~] when some are, else [ ].
pick_box() {
    local i first=$1 count=$2 marked=0
    for ((i = first; i < first + count; i++)); do
        [[ "${PICK_MARKS[i]}" == 1 ]] && marked=$((marked + 1))
    done
    PICK_BOX="[ ]"
    PICK_BOX_COLOR=""
    if [[ $count -gt 0 && $marked -eq $count ]]; then
        PICK_BOX="[x]"
        PICK_BOX_COLOR="$UI_GREEN"
    elif [[ $marked -gt 0 ]]; then
        PICK_BOX="[~]"
    fi
}

# pick_set_range FIRST COUNT VALUE: marks (1) or clears (0) COUNT items from FIRST.
pick_set_range() {
    local i
    for ((i = $1; i < $1 + $2; i++)); do PICK_MARKS[i]=$3; done
}

# pick_toggle_range FIRST COUNT: clears the range when all of it is marked, otherwise marks all of it.
pick_toggle_range() {
    pick_box "$1" "$2"
    if [[ "$PICK_BOX" == "[x]" ]]; then pick_set_range "$1" "$2" 0; else pick_set_range "$1" "$2" 1; fi
}

# pick_line NUMBER COLOR BOX NAME_WIDTH NAME DETAIL COUNT STATUS: one row that fits the terminal. COUNT
# gets its own column when not empty. DETAIL takes the room left over; STATUS is cut only when the
# terminal is too narrow for both.
pick_line() {
    local number=$1 color=$2 box=$3 name_w=$4 name=$5 detail=$6 count=$7 status=$8
    local rest avail desc_w
    # Columns: number (3), gap, box (3), gap, name, gap, detail, gap, [count (8), gap,] status.
    rest=$((PICK_COLS - 1 - 12 - name_w))
    [[ -n "$count" ]] && rest=$((rest - 10))
    avail=$((rest - 2))
    [[ ${#status} -gt $avail ]] && status="$(pick_clip "$status" "$avail")"
    desc_w=$((avail - ${#status}))
    [[ $desc_w -lt 0 ]] && desc_w=0
    printf '%3d  %s%s%s  %-*s  %s%-*s%s  ' "$number" "$color" "$box" "$UI_RESET" \
        "$name_w" "$(pick_clip "$name" "$name_w")" "$UI_DIM" "$desc_w" "$(pick_clip "$detail" "$desc_w")" "$UI_RESET"
    [[ -n "$count" ]] && printf '%-8s  ' "$count"
    printf '%s\n' "$status"
}

# pick_footer ERROR: the selected count, the error line, and the prompt.
pick_footer() {
    local i marked=0
    for ((i = 0; i < PICK_NITEMS; i++)); do [[ "${PICK_MARKS[i]}" == 1 ]] && marked=$((marked + 1)); done
    printf '\n%sSelected: %d item(s)%s\n' "$UI_DIM" "$marked" "$UI_RESET"
    printf '%s%s%s\n' "$UI_RED" "$1" "$UI_RESET"
    printf '> '
}

# pick_show_groups ERROR: the groups screen. Every category fits on one line each.
pick_show_groups() {
    local g count text
    printf '\033[2J\033[H%s%s%s\n' "$UI_BOLD" "$(pick_clip "$PICK_TITLE" $((PICK_COLS - 1)))" "$UI_RESET"
    text="1-$PICK_NGROUPS toggle group, o<n> open group, a all, n none, Enter plan, q quit"
    printf '%s%s%s\n\n' "$UI_DIM" "$(pick_clip "$text" $((PICK_COLS - 1)))" "$UI_RESET"
    for ((g = 0; g < PICK_NGROUPS; g++)); do
        count=${PICK_GROUP_COUNT[g]}
        pick_box "${PICK_GROUP_FIRST[g]}" "$count"
        pick_line $((g + 1)) "$PICK_BOX_COLOR" "$PICK_BOX" "$PICK_NAME_W" "${PICK_GROUP_LABELS[g]}" \
            "${PICK_GROUP_DETAILS[g]}" "$count item$([[ $count == 1 ]] || printf s)" "${PICK_GROUP_STATUS[g]}"
    done
    pick_footer "$1"
}

# pick_show_group ERROR: the open group's items. Pages only when the items do not fit.
pick_show_group() {
    local g=$PICK_OPEN first count pages start end r i title text
    first=${PICK_GROUP_FIRST[g]}
    count=${PICK_GROUP_COUNT[g]}
    pick_page_size
    pages=$(((count + PICK_PAGE_SIZE - 1) / PICK_PAGE_SIZE))
    [[ $pages -lt 1 ]] && pages=1
    [[ $PICK_PAGE -ge $pages ]] && PICK_PAGE=$((pages - 1))
    [[ $PICK_PAGE -lt 0 ]] && PICK_PAGE=0

    title="$PICK_TITLE > ${PICK_GROUP_LABELS[g]}"
    text="1-$count toggle item, a all, n none, b or Enter back, q quit"
    if [[ $pages -gt 1 ]]; then
        title="$title (page $((PICK_PAGE + 1))/$pages)"
        text="$text, < > page"
    fi
    printf '\033[2J\033[H%s%s%s\n' "$UI_BOLD" "$(pick_clip "$title" $((PICK_COLS - 1)))" "$UI_RESET"
    printf '%s%s%s\n\n' "$UI_DIM" "$(pick_clip "$text" $((PICK_COLS - 1)))" "$UI_RESET"

    start=$((PICK_PAGE * PICK_PAGE_SIZE))
    end=$((start + PICK_PAGE_SIZE))
    [[ $end -gt $count ]] && end=$count
    for ((r = start; r < end; r++)); do
        i=$((first + r))
        pick_box "$i" 1
        pick_line $((r + 1)) "$PICK_BOX_COLOR" "$PICK_BOX" "$PICK_ITEM_NAME_W" "${PICK_ITEM_LABEL[i]}" \
            "${PICK_ITEM_DETAIL[i]}" "" "${PICK_ITEM_STATE[i]}"
    done
    pick_footer "$1"
}

# pick_groups_key TOKEN: one key on the groups screen. Sets PICK_NEXT (quit or view) or PICK_ERROR.
pick_groups_key() {
    local token=$1 lower g i
    lower="$(printf '%s' "$token" | tr '[:upper:]' '[:lower:]')"
    if [[ "$token" =~ ^[0-9]+$ ]]; then
        g=$((10#$token - 1))
        if [[ $g -lt 0 || $g -ge $PICK_NGROUPS ]]; then
            PICK_ERROR="No group $token."
            return 0
        fi
        pick_toggle_range "${PICK_GROUP_FIRST[g]}" "${PICK_GROUP_COUNT[g]}"
    elif [[ "$lower" =~ ^o([0-9]+)$ ]]; then
        g=$((10#${BASH_REMATCH[1]} - 1))
        if [[ $g -lt 0 || $g -ge $PICK_NGROUPS ]]; then
            PICK_ERROR="No group ${BASH_REMATCH[1]}."
            return 0
        fi
        PICK_OPEN=$g
        PICK_PAGE=0
        PICK_NEXT=view
    else
        case "$lower" in
            q|quit) PICK_NEXT=quit ;;
            a|all) pick_set_range 0 "$PICK_NITEMS" 1 ;;
            n|none) pick_set_range 0 "$PICK_NITEMS" 0 ;;
            *)
                # A category key (core, dev-tools, ...) toggles that group, as a number does.
                g=-1
                for ((i = 0; i < PICK_NGROUPS; i++)); do
                    if [[ "${PICK_GROUP_KEYS[i]}" == "$lower" ]]; then g=$i; break; fi
                done
                if [[ $g -lt 0 ]]; then
                    PICK_ERROR="Unknown selection: $token"
                else
                    pick_toggle_range "${PICK_GROUP_FIRST[g]}" "${PICK_GROUP_COUNT[g]}"
                fi
                ;;
        esac
    fi
}

# pick_group_key TOKEN: one key on an open group's screen. Sets PICK_NEXT (quit or view) or PICK_ERROR.
pick_group_key() {
    local token=$1 lower first count pages n
    first=${PICK_GROUP_FIRST[PICK_OPEN]}
    count=${PICK_GROUP_COUNT[PICK_OPEN]}
    lower="$(printf '%s' "$token" | tr '[:upper:]' '[:lower:]')"
    if [[ "$token" =~ ^[0-9]+$ ]]; then
        n=$((10#$token))
        if [[ $n -lt 1 || $n -gt $count ]]; then
            PICK_ERROR="No item $token in this group."
        elif [[ "${PICK_MARKS[first + n - 1]}" == 1 ]]; then
            PICK_MARKS[first + n - 1]=0
        else
            PICK_MARKS[first + n - 1]=1
        fi
        return 0
    fi
    case "$lower" in
        q|quit) PICK_NEXT=quit ;;
        b|back) PICK_OPEN=-1; PICK_NEXT=view ;;
        a|all) pick_set_range "$first" "$count" 1 ;;
        n|none) pick_set_range "$first" "$count" 0 ;;
        '>'|'<')
            pick_page_size
            pages=$(((count + PICK_PAGE_SIZE - 1) / PICK_PAGE_SIZE))
            if [[ "$lower" == '>' && $PICK_PAGE -lt $((pages - 1)) ]]; then PICK_PAGE=$((PICK_PAGE + 1)); fi
            if [[ "$lower" == '<' && $PICK_PAGE -gt 0 ]]; then PICK_PAGE=$((PICK_PAGE - 1)); fi
            ;;
        *) PICK_ERROR="Unknown selection: $token" ;;
    esac
}

# pick_collect: fills PICK_RESULT with the marked items. Returns 1 when none are marked.
pick_collect() {
    local i
    PICK_RESULT=()
    for ((i = 0; i < PICK_NITEMS; i++)); do
        [[ "${PICK_MARKS[i]}" == 1 ]] && PICK_RESULT+=("${PICK_ITEM_VALUE[i]}")
    done
    [[ ${#PICK_RESULT[@]} -gt 0 ]]
}

ui_pick() {
    local g i input error="" token
    local -a tokens
    PICK_NGROUPS=${#PICK_GROUP_LABELS[@]}
    PICK_NITEMS=${#PICK_ITEM_VALUE[@]}
    PICK_MARKS=()
    for ((i = 0; i < PICK_NITEMS; i++)); do PICK_MARKS[i]=0; done
    PICK_RESULT=()
    PICK_OPEN=-1
    PICK_PAGE=0

    # Items of a category are adjacent: each category has a first item index and a count.
    PICK_GROUP_FIRST=()
    PICK_GROUP_COUNT=()
    for ((g = 0; g < PICK_NGROUPS; g++)); do
        PICK_GROUP_FIRST[g]=0
        PICK_GROUP_COUNT[g]=0
    done
    for ((i = 0; i < PICK_NITEMS; i++)); do
        g=${PICK_ITEM_GROUP[i]}
        [[ ${PICK_GROUP_COUNT[g]} -eq 0 ]] && PICK_GROUP_FIRST[g]=$i
        PICK_GROUP_COUNT[g]=$((PICK_GROUP_COUNT[g] + 1))
    done

    # Name columns fit the longest name, within fixed bounds.
    PICK_NAME_W=8
    for ((g = 0; g < PICK_NGROUPS; g++)); do
        [[ ${#PICK_GROUP_LABELS[g]} -gt $PICK_NAME_W ]] && PICK_NAME_W=${#PICK_GROUP_LABELS[g]}
    done
    [[ $PICK_NAME_W -gt 24 ]] && PICK_NAME_W=24
    PICK_ITEM_NAME_W=12
    for ((i = 0; i < PICK_NITEMS; i++)); do
        [[ ${#PICK_ITEM_LABEL[i]} -gt $PICK_ITEM_NAME_W ]] && PICK_ITEM_NAME_W=${#PICK_ITEM_LABEL[i]}
    done
    [[ $PICK_ITEM_NAME_W -gt 28 ]] && PICK_ITEM_NAME_W=28

    while true; do
        pick_size
        if [[ $PICK_OPEN -lt 0 ]]; then pick_show_groups "$error"; else pick_show_group "$error"; fi
        error=""
        read -r input || return 1
        input="${input//,/ }"
        read -r -a tokens <<< "$input"

        if [[ ${#tokens[@]} -eq 0 ]]; then
            # Enter: back from a group, or plan from the groups screen.
            if [[ $PICK_OPEN -ge 0 ]]; then
                PICK_OPEN=-1
                continue
            fi
            if pick_collect; then return 0; fi
            error="Select at least one item."
            continue
        fi

        for token in "${tokens[@]}"; do
            PICK_NEXT=""
            PICK_ERROR=""
            if [[ $PICK_OPEN -lt 0 ]]; then pick_groups_key "$token"; else pick_group_key "$token"; fi
            case "$PICK_NEXT" in
                quit) return 1 ;;
                view) break ;;
            esac
            if [[ -n "$PICK_ERROR" ]]; then
                error="$PICK_ERROR"
                break
            fi
        done
    done
}
