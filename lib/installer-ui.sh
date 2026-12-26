#!/bin/bash
#
# lib/installer-ui.sh - terminal output, confirmation, and the zero-dependency arrow-key picker used by ./setup.
# Sourced by ./setup. Defines functions and colors only; nothing runs on load except color setup.

if [[ -t 1 ]]; then
    UI_BOLD=$'\033[1m'
    UI_DIM=$'\033[2m'
    UI_GREEN=$'\033[0;32m'
    UI_YELLOW=$'\033[1;33m'
    UI_RED=$'\033[0;31m'
    UI_REV=$'\033[7m'
    UI_RESET=$'\033[0m'
else
    UI_BOLD=""
    UI_DIM=""
    UI_GREEN=""
    UI_YELLOW=""
    UI_RED=""
    UI_REV=""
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

# pick_clip_v TEXT WIDTH: sets PICK_CLIP to what pick_clip prints, without a subshell (the picker redraws on
# every key, so it avoids forks).
pick_clip_v() {
    local text="$1" width="$2"
    [[ $width -lt 0 ]] && width=0
    if [[ ${#text} -le $width ]]; then
        PICK_CLIP=$text
    elif [[ $width -le 3 ]]; then
        PICK_CLIP=${text:0:width}
    else
        PICK_CLIP="${text:0:width - 3}..."
    fi
}

# Picker: an arrow-key checklist with two screens and a filter. One line per row, never wrapped; a list
# longer than the terminal scrolls to keep the cursor in view.
#   groups  one line per category: cursor, number, [x] [~] [ ], name, description, item count, status.
#           Up/Down (k/j) move; Space ticks the whole group; Right (l) opens it; Enter shows the plan when
#           something is ticked and opens the group when nothing is; a and n tick all or none; q quits.
#   group   one line per item of the open group: cursor, number, [x] [ ], name, description, status.
#           Up/Down move; Space ticks the item; Left (h), Esc, b or Enter go back; a and n tick all or none
#           of the group; q quits.
#   filter  / on either screen: typing (Space included) narrows a flat list of every item whose name,
#           category or description contains the text. Up/Down move, Tab ticks, Backspace edits, Enter or
#           Esc leave.
# A number then Enter (or Space) toggles that group or item; o<n> then Enter opens group n. Any other key
# drops the number. With fzf on PATH, f opens fzf --multi over every item, unless FRESH_START_PICKER=builtin.
#
# Keys are read one at a time (read -rsn1); arrow keys arrive as escape sequences. Bash 3.2 has no
# fractional read timeout, so on a terminal the byte after an Esc is read by dd with a 0.1 s terminal
# timeout: nothing means a lone Esc. The terminal is put back (echo, line mode, cursor, main screen) on
# return, Ctrl-C, TERM, and exit, and while Ctrl-Z has the picker stopped; it is set up again and redrawn
# on resume. Errors written while the picker is up are held back and printed after the terminal is put
# back. Without a terminal (the scripted test) keys come from stdin unchanged.
#
# Inputs (set by the caller):
#   PICK_TITLE                                                     heading text
#   PICK_GROUP_LABELS, PICK_GROUP_KEYS, PICK_GROUP_DETAILS, PICK_GROUP_STATUS   one entry per category
#   PICK_ITEM_GROUP                                                category index of each item; items of a category are adjacent
#   PICK_ITEM_VALUE, PICK_ITEM_LABEL, PICK_ITEM_DETAIL, PICK_ITEM_STATE         one entry per item
# Output: PICK_RESULT holds the PICK_ITEM_VALUE of every marked item. Returns 1 when the user quits.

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

# ── drawing ──────────────────────────────────────────────────────────────────
# A frame is built in PICK_FRAME and written at once: cursor home, each line cleared to its end, and the
# rest of the screen cleared, so a redraw does not flicker.

pick_add() {
    PICK_FRAME="$PICK_FRAME$1"$'\033[K\n'
}

# pick_visible: sets PICK_VIS, the list rows that fit. Six fixed lines (title, keys, blank or filter, blank,
# selected count, message) and a spare.
pick_visible() {
    PICK_VIS=$((PICK_ROWS - 7))
    [[ $PICK_VIS -lt 3 ]] && PICK_VIS=3
    return 0
}

# pick_fit_top TOP CURSOR COUNT: sets PICK_FIT, the first visible row that keeps CURSOR in view.
pick_fit_top() {
    local top=$1 cur=$2 count=$3
    [[ $cur -lt $top ]] && top=$cur
    [[ $cur -ge $((top + PICK_VIS)) ]] && top=$((cur - PICK_VIS + 1))
    [[ $top -gt $((count - PICK_VIS)) ]] && top=$((count - PICK_VIS))
    [[ $top -lt 0 ]] && top=0
    PICK_FIT=$top
}

# pick_title TEXT TOP COUNT: the bold heading, with the visible range when the list scrolls.
pick_title() {
    local text=$1 end
    if [[ $3 -gt $PICK_VIS ]]; then
        end=$(($2 + PICK_VIS))
        [[ $end -gt $3 ]] && end=$3
        text="$text ($(($2 + 1))-$end of $3)"
    fi
    pick_clip_v "$text" $((PICK_COLS - 1))
    pick_add "$UI_BOLD$PICK_CLIP$UI_RESET"
}

# pick_keyline HINT...: the key line. Hints are in priority order; the ones that do not fit are left off.
pick_keyline() {
    local line="" hint max=$((PICK_COLS - 1))
    for hint in "$@"; do
        if [[ -z "$line" ]]; then
            pick_clip_v "$hint" "$max"
            line=$PICK_CLIP
        elif [[ $((${#line} + 2 + ${#hint})) -le $max ]]; then
            line="$line  $hint"
        else
            break
        fi
    done
    pick_add "$UI_DIM$line$UI_RESET"
}

# pick_row CURSOR NUMBER COLOR BOX NAME_WIDTH NAME DETAIL EXTRA EXTRA_WIDTH STATUS: one row that fits the
# terminal. CURSOR 1 draws the ▸ and reverse video. EXTRA (item count, or category in the filter) gets its
# own column when EXTRA_WIDTH is above 0 and the terminal has room. DETAIL takes the room left over; STATUS
# is cut only when the terminal is too narrow for both.
pick_row() {
    local cursor=$1 number=$2 color=$3 box=$4 name_w=$5 name=$6 detail=$7 extra=$8 extra_w=$9 status=${10}
    local avail desc_w mark=" " on="" off="$UI_RESET" num line
    [[ $PICK_COLS -lt 60 ]] && extra_w=0
    # Columns: cursor and number (3), gap, box (3), gap, name, gap, detail, gap, [extra, gap,] status.
    avail=$((PICK_COLS - 1 - 12 - name_w - 2))
    [[ $extra_w -gt 0 ]] && avail=$((avail - extra_w - 2))
    if [[ $avail -lt 0 ]]; then
        name_w=$((name_w + avail))
        avail=0
        [[ $name_w -lt 1 ]] && name_w=1
    fi
    if [[ ${#status} -gt $avail ]]; then
        pick_clip_v "$status" "$avail"
        status=$PICK_CLIP
    fi
    desc_w=$((avail - ${#status}))
    [[ $desc_w -lt 0 ]] && desc_w=0
    if [[ $cursor == 1 ]]; then
        mark="▸"
        on="$UI_REV"
        off="$UI_RESET$UI_REV"
    fi
    num="  "
    [[ -n "$number" ]] && printf -v num '%2d' "$number"
    pick_clip_v "$name" "$name_w"
    name=$PICK_CLIP
    pick_clip_v "$detail" "$desc_w"
    printf -v line '%s%s%s  %s%s%s  %-*s  %s%-*s%s  ' "$on" "$mark" "$num" "$color" "$box" "$off" \
        "$name_w" "$name" "$UI_DIM" "$desc_w" "$PICK_CLIP" "$off"
    if [[ $extra_w -gt 0 ]]; then
        pick_clip_v "$extra" "$extra_w"
        printf -v line '%s%-*s  ' "$line" "$extra_w" "$PICK_CLIP"
    fi
    pick_add "$line$status$UI_RESET"
}

# pick_footer: a blank line, the selected count (and the number being typed), and the message line.
pick_footer() {
    local i marked=0 text
    for ((i = 0; i < PICK_NITEMS; i++)); do [[ "${PICK_MARKS[i]}" == 1 ]] && marked=$((marked + 1)); done
    text="Selected: $marked item(s)"
    [[ -n "$PICK_PENDING" ]] && text="$text    Number: ${PICK_PENDING}_ (Enter applies, Esc cancels)"
    pick_clip_v "$text" $((PICK_COLS - 1))
    pick_add ""
    pick_add "$UI_DIM$PICK_CLIP$UI_RESET"
    pick_clip_v "$PICK_MSG" $((PICK_COLS - 1))
    pick_add "$UI_RED$PICK_CLIP$UI_RESET"
}

pick_draw_groups() {
    local g count end cur unit
    pick_fit_top "$PICK_TOP_G" "$PICK_CUR_G" "$PICK_NGROUPS"
    PICK_TOP_G=$PICK_FIT
    pick_title "$PICK_TITLE" "$PICK_TOP_G" "$PICK_NGROUPS"
    pick_keyline "↑↓ move" "Space tick" "→ open" "/ filter" "a all" "n none" "Enter plan" "q quit" \
        ${PICK_FZF:+"f fzf"} "1-$PICK_NGROUPS+Enter toggle" "o<n> open"
    pick_add ""
    end=$((PICK_TOP_G + PICK_VIS))
    [[ $end -gt $PICK_NGROUPS ]] && end=$PICK_NGROUPS
    for ((g = PICK_TOP_G; g < end; g++)); do
        count=${PICK_GROUP_COUNT[g]}
        pick_box "${PICK_GROUP_FIRST[g]}" "$count"
        cur=0
        [[ $g -eq $PICK_CUR_G ]] && cur=1
        unit=items
        [[ $count == 1 ]] && unit=item
        pick_row "$cur" $((g + 1)) "$PICK_BOX_COLOR" "$PICK_BOX" "$PICK_NAME_W" "${PICK_GROUP_LABELS[g]}" \
            "${PICK_GROUP_DETAILS[g]}" "$count $unit" 8 "${PICK_GROUP_STATUS[g]}"
    done
}

pick_draw_group() {
    local g=$PICK_OPEN first count end r i cur
    first=${PICK_GROUP_FIRST[g]}
    count=${PICK_GROUP_COUNT[g]}
    pick_fit_top "$PICK_TOP_I" "$PICK_CUR_I" "$count"
    PICK_TOP_I=$PICK_FIT
    pick_title "$PICK_TITLE > ${PICK_GROUP_LABELS[g]}" "$PICK_TOP_I" "$count"
    pick_keyline "↑↓ move" "Space tick" "← back" "/ filter" "a all" "n none" "q quit" ${PICK_FZF:+"f fzf"} \
        "1-$count+Enter toggle"
    pick_add ""
    end=$((PICK_TOP_I + PICK_VIS))
    [[ $end -gt $count ]] && end=$count
    for ((r = PICK_TOP_I; r < end; r++)); do
        i=$((first + r))
        pick_box "$i" 1
        cur=0
        [[ $r -eq $PICK_CUR_I ]] && cur=1
        pick_row "$cur" $((r + 1)) "$PICK_BOX_COLOR" "$PICK_BOX" "$PICK_ITEM_NAME_W" "${PICK_ITEM_LABEL[i]}" \
            "${PICK_ITEM_DETAIL[i]}" "" 0 "${PICK_ITEM_STATE[i]}"
    done
}

pick_draw_filter() {
    local nmatch=${#PICK_MATCH[@]} end r i cur text cat_w
    pick_fit_top "$PICK_TOP_F" "$PICK_CUR_F" "$nmatch"
    PICK_TOP_F=$PICK_FIT
    pick_title "$PICK_TITLE > Filter" "$PICK_TOP_F" "$nmatch"
    pick_keyline "type to filter" "↑↓ move" "Tab tick" "Backspace edit" "Enter or Esc done"
    text="/$PICK_QUERY"
    if [[ $nmatch -eq 0 ]]; then
        text="${text}_    no item matches"
    else
        text="${text}_    $nmatch of $PICK_NITEMS items"
    fi
    pick_clip_v "$text" $((PICK_COLS - 1))
    pick_add "$PICK_CLIP"
    cat_w=$PICK_NAME_W
    [[ $cat_w -gt 15 ]] && cat_w=15
    end=$((PICK_TOP_F + PICK_VIS))
    [[ $end -gt $nmatch ]] && end=$nmatch
    for ((r = PICK_TOP_F; r < end; r++)); do
        i=${PICK_MATCH[r]}
        pick_box "$i" 1
        cur=0
        [[ $r -eq $PICK_CUR_F ]] && cur=1
        pick_row "$cur" "" "$PICK_BOX_COLOR" "$PICK_BOX" "$PICK_ITEM_NAME_W" "${PICK_ITEM_LABEL[i]}" \
            "${PICK_ITEM_DETAIL[i]}" "${PICK_GROUP_LABELS[${PICK_ITEM_GROUP[i]}]}" "$cat_w" "${PICK_ITEM_STATE[i]}"
    done
}

pick_draw() {
    PICK_DRAWING=1
    PICK_FRAME=$'\033[H'
    pick_visible
    case "$PICK_VIEW" in
        groups) pick_draw_groups ;;
        group) pick_draw_group ;;
        filter) pick_draw_filter ;;
    esac
    pick_footer
    printf '%s\033[J' "$PICK_FRAME"
    PICK_DRAWING=0
}

# ── keys ─────────────────────────────────────────────────────────────────────

# pick_read_byte: reads the byte after an Esc into PICK_BYTE. Returns 1 when none comes: a lone Esc.
pick_read_byte() {
    local b
    PICK_BYTE=""
    if [[ "$PICK_TTY" == 1 ]]; then
        # dd, not read: bash's read resets the terminal to wait for a byte, and bash 3.2 has no read -t 0.1.
        b="$(stty min 0 time 1 2>/dev/null; dd bs=1 count=1 2>/dev/null; stty min 1 time 0 2>/dev/null; printf x)"
        b=${b%x}
    else
        IFS= read -rsn1 -d '' b || return 1
    fi
    [[ -n "$b" ]] || return 1
    PICK_BYTE=$b
}

# pick_read_escape: after an Esc, sets PICK_KEY to an arrow or paging key, or ESC. A byte that does not
# start a sequence is kept for the next pick_read_key.
pick_read_escape() {
    local c seq=""
    PICK_KEY=ESC
    pick_read_byte || return 0
    if [[ "$PICK_BYTE" != "[" && "$PICK_BYTE" != "O" ]]; then
        PICK_PUSHBACK=$PICK_BYTE
        return 0
    fi
    # The rest of a CSI or SS3 sequence is already on its way: digits and ; then one final byte.
    while IFS= read -rsn1 -d '' -t 1 c; do
        seq="$seq$c"
        case "$c" in [0-9\;]) ;; *) break ;; esac
        [[ ${#seq} -gt 8 ]] && break
    done
    case "$seq" in
        A) PICK_KEY=UP ;;
        B) PICK_KEY=DOWN ;;
        C) PICK_KEY=RIGHT ;;
        D) PICK_KEY=LEFT ;;
        H|1~|7~) PICK_KEY=HOME ;;
        F|4~|8~) PICK_KEY=END ;;
        5~) PICK_KEY=PGUP ;;
        6~) PICK_KEY=PGDN ;;
        *) PICK_KEY="" ;;
    esac
}

# pick_read_key: sets PICK_KEY to UP DOWN LEFT RIGHT HOME END PGUP PGDN ESC ENTER SPACE TAB BS or the
# character typed. Returns 1 at the end of input, 2 when a terminal sends nothing for a second.
pick_read_key() {
    local c="" start rc
    PICK_KEY=""
    if [[ -n "$PICK_PUSHBACK" ]]; then
        c=$PICK_PUSHBACK
        PICK_PUSHBACK=""
    elif [[ "$PICK_TTY" == 1 ]]; then
        # Bash 3.2's read returns 1 both on its timeout and at the end of input (a terminal that hung up
        # while SIGHUP is ignored). A timeout takes a second; an end of input returns at once, so three
        # empty reads in a row that took no time mean the terminal is gone.
        # A read that a trapped signal (a resize) cut short returns above 128 in newer bash: not a hang-up.
        start=$SECONDS
        IFS= read -rsn1 -d '' -t 1 c
        rc=$?
        if [[ $rc -ne 0 && -z "$c" ]]; then
            if [[ $rc -le 128 && $SECONDS == "$start" ]]; then
                PICK_EOF=$((PICK_EOF + 1))
                [[ $PICK_EOF -ge 3 ]] && return 1
            else
                PICK_EOF=0
            fi
            return 2
        fi
        PICK_EOF=0
    else
        IFS= read -rsn1 -d '' c || return 1
    fi
    case "$c" in
        $'\n' | $'\r') PICK_KEY=ENTER ;;
        ' ') PICK_KEY=SPACE ;;
        $'\t') PICK_KEY=TAB ;;
        $'\177' | $'\010') PICK_KEY=BS ;;
        $'\033') pick_read_escape ;;
        *) PICK_KEY=$c ;;
    esac
    return 0
}

# pick_move CURSOR_VAR DELTA COUNT: moves a cursor by DELTA rows, within 0 and COUNT - 1.
pick_move() {
    local cur=$((${!1} + $2))
    [[ $cur -ge $3 ]] && cur=$(($3 - 1))
    [[ $cur -lt 0 ]] && cur=0
    eval "$1=$cur"
}

# pick_move_key CURSOR_VAR COUNT: handles the movement keys. Returns 1 for any other key.
pick_move_key() {
    case "$PICK_KEY" in
        UP) pick_move "$1" -1 "$2" ;;
        DOWN) pick_move "$1" 1 "$2" ;;
        PGUP) pick_move "$1" $((-PICK_VIS)) "$2" ;;
        PGDN) pick_move "$1" "$PICK_VIS" "$2" ;;
        HOME) eval "$1=0" ;;
        END) pick_move "$1" "$2" "$2" ;;
        *) return 1 ;;
    esac
}

pick_open() {
    PICK_OPEN=$1
    PICK_VIEW=group
    PICK_CUR_I=0
    PICK_TOP_I=0
}

pick_toggle_item() {
    if [[ "${PICK_MARKS[$1]}" == 1 ]]; then PICK_MARKS[$1]=0; else PICK_MARKS[$1]=1; fi
}

# pick_commit: applies the number typed (PICK_PENDING): toggles that group or item, or opens group n after o.
pick_commit() {
    local p=$PICK_PENDING open=0 n first count
    PICK_PENDING=""
    if [[ "$p" == o* ]]; then
        open=1
        p=${p#o}
    fi
    [[ -n "$p" ]] || return 0
    n=$((10#$p))
    if [[ "$PICK_VIEW" == groups ]]; then
        if [[ $n -lt 1 || $n -gt $PICK_NGROUPS ]]; then
            PICK_MSG="No group $p."
            return 0
        fi
        PICK_CUR_G=$((n - 1))
        if [[ $open == 1 ]]; then
            pick_open "$PICK_CUR_G"
        else
            pick_toggle_range "${PICK_GROUP_FIRST[PICK_CUR_G]}" "${PICK_GROUP_COUNT[PICK_CUR_G]}"
        fi
    else
        first=${PICK_GROUP_FIRST[PICK_OPEN]}
        count=${PICK_GROUP_COUNT[PICK_OPEN]}
        if [[ $open == 1 || $n -lt 1 || $n -gt $count ]]; then
            PICK_MSG="No item $p in this group."
            return 0
        fi
        PICK_CUR_I=$((n - 1))
        pick_toggle_item $((first + n - 1))
    fi
}

# pick_number_key: a key while a number is being typed. Enter or Space applies the number, Esc drops it.
# Any other key but a digit or Backspace drops it too and returns 1, so the key still does its own job.
pick_number_key() {
    case "$PICK_KEY" in
        [0-9]) [[ ${#PICK_PENDING} -lt 4 ]] && PICK_PENDING="$PICK_PENDING$PICK_KEY" ;;
        BS) PICK_PENDING=${PICK_PENDING%?} ;;
        ESC) PICK_PENDING="" ;;
        ENTER | SPACE) pick_commit ;;
        *) PICK_PENDING=""; return 1 ;;
    esac
    return 0
}

pick_unknown_key() {
    case "$PICK_KEY" in
        "" | ESC | LEFT | RIGHT | ENTER | SPACE | TAB | BS) ;;
        [[:print:]]) PICK_MSG="Unknown key: $PICK_KEY" ;;
    esac
}

pick_key_groups() {
    local first=${PICK_GROUP_FIRST[PICK_CUR_G]} count=${PICK_GROUP_COUNT[PICK_CUR_G]}
    pick_move_key PICK_CUR_G "$PICK_NGROUPS" && return 0
    case "$PICK_KEY" in
        k) pick_move PICK_CUR_G -1 "$PICK_NGROUPS" ;;
        j) pick_move PICK_CUR_G 1 "$PICK_NGROUPS" ;;
        SPACE) pick_toggle_range "$first" "$count" ;;
        RIGHT | l) pick_open "$PICK_CUR_G" ;;
        ENTER) if pick_collect; then PICK_NEXT=plan; else pick_open "$PICK_CUR_G"; fi ;;
        /) pick_filter_start ;;
        a | A) pick_set_range 0 "$PICK_NITEMS" 1 ;;
        n | N) pick_set_range 0 "$PICK_NITEMS" 0 ;;
        q | Q | $'\004') PICK_NEXT=quit ;;
        o | O) PICK_PENDING=o ;;
        [0-9]) PICK_PENDING=$PICK_KEY ;;
        f | F) if [[ -n "$PICK_FZF" ]]; then pick_fzf; else pick_unknown_key; fi ;;
        *) pick_unknown_key ;;
    esac
}

pick_key_group() {
    local first=${PICK_GROUP_FIRST[PICK_OPEN]} count=${PICK_GROUP_COUNT[PICK_OPEN]}
    pick_move_key PICK_CUR_I "$count" && return 0
    case "$PICK_KEY" in
        k) pick_move PICK_CUR_I -1 "$count" ;;
        j) pick_move PICK_CUR_I 1 "$count" ;;
        SPACE) pick_toggle_item $((first + PICK_CUR_I)) ;;
        LEFT | h | ESC | b | B | ENTER) PICK_VIEW=groups ;;
        /) pick_filter_start ;;
        a | A) pick_set_range "$first" "$count" 1 ;;
        n | N) pick_set_range "$first" "$count" 0 ;;
        q | Q | $'\004') PICK_NEXT=quit ;;
        [0-9]) PICK_PENDING=$PICK_KEY ;;
        f | F) if [[ -n "$PICK_FZF" ]]; then pick_fzf; else pick_unknown_key; fi ;;
        *) pick_unknown_key ;;
    esac
}

pick_filter_start() {
    PICK_FROM=$PICK_VIEW
    PICK_VIEW=filter
    PICK_QUERY=""
    PICK_CUR_F=0
    PICK_TOP_F=0
    pick_filter_match
}

# pick_filter_match: PICK_MATCH lists the items whose name, category or description contains PICK_QUERY,
# ignoring case.
pick_filter_match() {
    local i restore=false
    PICK_MATCH=()
    if ! shopt -q nocasematch; then
        restore=true
        shopt -s nocasematch
    fi
    for ((i = 0; i < PICK_NITEMS; i++)); do
        [[ "${PICK_ITEM_HAY[i]}" == *"$PICK_QUERY"* ]] && PICK_MATCH+=("$i")
    done
    [[ "$restore" == true ]] && shopt -u nocasematch
    PICK_CUR_F=0
    PICK_TOP_F=0
}

pick_key_filter() {
    local n=${#PICK_MATCH[@]}
    pick_move_key PICK_CUR_F "$n" && return 0
    case "$PICK_KEY" in
        ENTER | ESC) PICK_VIEW=$PICK_FROM ;;
        BS) PICK_QUERY=${PICK_QUERY%?}; pick_filter_match ;;
        $'\025') PICK_QUERY=""; pick_filter_match ;;
        TAB) [[ $n -gt 0 ]] && pick_toggle_item "${PICK_MATCH[PICK_CUR_F]}" ;;
        SPACE) PICK_QUERY="$PICK_QUERY "; pick_filter_match ;;
        LEFT | RIGHT | "") ;;
        [[:print:]]) PICK_QUERY="$PICK_QUERY$PICK_KEY"; pick_filter_match ;;
    esac
    return 0
}

# pick_fzf: fzf --multi over every item; the items chosen there are ticked.
pick_fzf() {
    local i out name errfd=2
    local -a lines=()
    # fzf draws on stderr: give it the real one, not the file that holds errors back.
    [[ -n "$PICK_ERR_FILE" ]] && errfd=9
    for ((i = 0; i < PICK_NITEMS; i++)); do
        lines+=("${PICK_ITEM_LABEL[i]}"$'\t'"${PICK_GROUP_LABELS[${PICK_ITEM_GROUP[i]}]}"$'\t'"${PICK_ITEM_DETAIL[i]}"$'\t'"${PICK_ITEM_STATE[i]}")
    done
    out="$(printf '%s\n' "${lines[@]}" | fzf --multi --delimiter=$'\t' --prompt='filter> ' \
        --header='Tab ticks, Enter applies, Esc cancels' 2>&"$errfd")" || out=""
    # fzf leaves its own alternate screen and shows the cursor; take the picker's screen back.
    [[ "$PICK_TTY" == 1 ]] && printf '\033[?1049h\033[?25l\033[2J'
    while IFS=$'\t' read -r name _; do
        [[ -n "$name" ]] || continue
        for ((i = 0; i < PICK_NITEMS; i++)); do
            [[ "${PICK_ITEM_LABEL[i]}" == "$name" ]] && PICK_MARKS[i]=1
        done
    done <<< "$out"
}

# ── terminal ─────────────────────────────────────────────────────────────────

# pick_tty_enter: turns off echo and line mode and switches to a cleared alternate screen, cursor hidden.
pick_tty_enter() {
    stty -echo -icanon min 1 time 0 2>/dev/null
    printf '\033[?1049h\033[?25l\033[2J'
}

# pick_tty_leave: puts back the terminal settings pick_tty_start saved, the cursor and the main screen.
pick_tty_leave() {
    stty "$PICK_STTY" 2>/dev/null || stty sane 2>/dev/null
    printf '\033[?25h\033[?1049l'
}

# pick_tty_drain: drops keys typed before the picker was up (while "Checking N items…" ran), so an early
# Enter does not open a group nobody saw. Needs line mode off; min 0 time 0 makes each read return at once.
pick_tty_drain() {
    local n tries=0
    stty -icanon min 0 time 0 2>/dev/null || return 0
    while [[ $tries -lt 16 ]]; do
        n="$(dd bs=4096 count=1 2>/dev/null | wc -c)"
        [[ ${n// /} -gt 0 ]] || break
        tries=$((tries + 1))
    done
}

# pick_tty_start: on a terminal, saves its settings and traps, holds stderr back in a file, and enters the
# picker's screen. Without one (the scripted test) it changes nothing.
pick_tty_start() {
    PICK_TTY=0
    [[ -t 0 && -t 1 ]] || return 0
    PICK_SAVED_TRAPS="$(trap -p INT QUIT TERM EXIT WINCH TSTP CONT)"
    PICK_STTY="$(stty -g 2>/dev/null)"
    PICK_TTY=1
    trap 'pick_tty_end; exit 130' INT
    # Ctrl-\ is still a signal key, and QUIT's default kills the shell without running the EXIT trap.
    trap 'pick_tty_end; exit 131' QUIT
    trap 'pick_tty_end; exit 143' TERM
    trap 'pick_tty_end' EXIT
    trap 'PICK_WINCH=1' WINCH
    trap 'pick_tty_suspend' TSTP
    trap 'pick_tty_continue' CONT
    # An error message written on the alternate screen would vanish with it: keep it for pick_tty_end.
    PICK_ERR_FILE="$(mktemp "${TMPDIR:-/tmp}/fresh-start-picker.XXXXXX" 2>/dev/null)" || PICK_ERR_FILE=""
    [[ -n "$PICK_ERR_FILE" ]] && exec 9>&2 2>"$PICK_ERR_FILE"
    pick_tty_drain
    pick_tty_enter
}

# pick_tty_suspend (TSTP, Ctrl-Z): puts the terminal back, then stops. The INT, TERM and EXIT traps stay.
# Bash 3.2 runs this trap a second time on resume, before the CONT trap, and never returns from the first
# call's kill: PICK_STOPPING keeps the second call from stopping again, and the CONT trap clears it.
pick_tty_suspend() {
    [[ "$PICK_TTY" == 1 && "$PICK_STOPPING" != 1 ]] || return 0
    PICK_STOPPING=1
    pick_tty_leave
    kill -STOP $$
}

# pick_tty_continue (CONT, after fg): sets the picker's screen up again and redraws it.
pick_tty_continue() {
    PICK_STOPPING=0
    [[ "$PICK_TTY" == 1 ]] || return 0
    pick_tty_enter
    if [[ "$PICK_DRAWING" == 1 ]]; then
        # Stopped in the middle of a frame: that frame is still written in full once the trap returns.
        return 0
    fi
    pick_size
    pick_draw
}

# pick_tty_end: puts the terminal back as pick_tty_start found it, the caller's traps, and stderr, then
# prints any error held back while the picker was up.
pick_tty_end() {
    [[ "$PICK_TTY" == 1 ]] || return 0
    PICK_TTY=0
    pick_tty_leave
    trap - INT QUIT TERM EXIT WINCH TSTP CONT
    eval "$PICK_SAVED_TRAPS"
    if [[ -n "$PICK_ERR_FILE" ]]; then
        exec 2>&9 9>&-
        cat "$PICK_ERR_FILE" >&2 2>/dev/null
        rm -f "$PICK_ERR_FILE"
        PICK_ERR_FILE=""
    fi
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

# pick_loop: reads keys and redraws until the user plans (returns 0) or quits (returns 1).
pick_loop() {
    local status rows cols
    pick_size
    pick_draw
    while true; do
        pick_read_key
        status=$?
        [[ $status -eq 1 ]] && return 1
        if [[ $status -eq 2 ]]; then
            # No key for a second: redraw only when the terminal was resized.
            rows=$PICK_ROWS
            cols=$PICK_COLS
            pick_size
            if [[ "$PICK_WINCH" == 1 || $rows != "$PICK_ROWS" || $cols != "$PICK_COLS" ]]; then
                PICK_WINCH=0
                pick_draw
            fi
            continue
        fi
        PICK_NEXT=""
        PICK_MSG=""
        if [[ -n "$PICK_PENDING" ]] && pick_number_key; then
            :
        else
            case "$PICK_VIEW" in
                groups) pick_key_groups ;;
                group) pick_key_group ;;
                filter) pick_key_filter ;;
            esac
        fi
        case "$PICK_NEXT" in
            quit) return 1 ;;
            plan) return 0 ;;
        esac
        pick_size
        pick_draw
    done
}

ui_pick() {
    local g i status
    PICK_NGROUPS=${#PICK_GROUP_LABELS[@]}
    PICK_NITEMS=${#PICK_ITEM_VALUE[@]}
    PICK_MARKS=()
    for ((i = 0; i < PICK_NITEMS; i++)); do PICK_MARKS[i]=0; done
    PICK_RESULT=()
    PICK_OPEN=0
    PICK_VIEW=groups
    PICK_FROM=groups
    PICK_CUR_G=0
    PICK_CUR_I=0
    PICK_CUR_F=0
    PICK_TOP_G=0
    PICK_TOP_I=0
    PICK_TOP_F=0
    PICK_VIS=3
    PICK_PENDING=""
    PICK_PUSHBACK=""
    PICK_MSG=""
    PICK_NEXT=""
    PICK_QUERY=""
    PICK_MATCH=()
    PICK_WINCH=0
    PICK_TTY=0
    PICK_EOF=0
    PICK_DRAWING=0
    PICK_STOPPING=0
    PICK_ERR_FILE=""
    PICK_FZF=""
    if [[ "${FRESH_START_PICKER:-}" != builtin ]] && command -v fzf >/dev/null 2>&1; then PICK_FZF=1; fi

    # Items of a category are adjacent: each category has a first item index and a count.
    PICK_GROUP_FIRST=()
    PICK_GROUP_COUNT=()
    for ((g = 0; g < PICK_NGROUPS; g++)); do
        PICK_GROUP_FIRST[g]=0
        PICK_GROUP_COUNT[g]=0
    done
    PICK_ITEM_HAY=()
    for ((i = 0; i < PICK_NITEMS; i++)); do
        g=${PICK_ITEM_GROUP[i]}
        [[ ${PICK_GROUP_COUNT[g]} -eq 0 ]] && PICK_GROUP_FIRST[g]=$i
        PICK_GROUP_COUNT[g]=$((PICK_GROUP_COUNT[g] + 1))
        # The filter's search text: name, category key and label, description.
        PICK_ITEM_HAY[i]="${PICK_ITEM_LABEL[i]}"$'\t'"${PICK_GROUP_KEYS[g]}"$'\t'"${PICK_GROUP_LABELS[g]}"$'\t'"${PICK_ITEM_DETAIL[i]}"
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

    pick_tty_start
    pick_loop
    status=$?
    pick_tty_end
    return $status
}
