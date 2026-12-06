#!/bin/bash
#
# scripts/check-picker.sh - scripted key test for the ./setup picker (lib/installer-ui.sh ui_pick).
# Feeds keystroke lines through stdin with a fixed 80 x 24 terminal, then checks the marked items,
# the screen text, and that no rendered line is wider than 79 columns. No terminal or network needed.
#
# Usage: scripts/check-picker.sh

set -euo pipefail

cd "$(dirname "$0")/.."

WORK="$(mktemp -d "${TMPDIR:-/tmp}/check-picker.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# shellcheck source=lib/installer-ui.sh
source lib/installer-ui.sh
# Fixed size and no colors, so the captured screens are plain text. Defined after the source, which would
# otherwise replace pick_size with the terminal-reading version.
TEST_ROWS=24
TEST_COLS=80
pick_size() {
    PICK_ROWS=$TEST_ROWS
    PICK_COLS=$TEST_COLS
}
UI_BOLD=""
UI_DIM=""
UI_GREEN=""
UI_YELLOW=""
UI_RED=""
UI_RESET=""

failures=0
fail() {
    echo "FAIL: $*" >&2
    failures=$((failures + 1))
}

# Fixture: three categories. Core has 2 items, Editor 3, and Pi skills 29 (two pages at 24 rows).
PICK_TITLE="Fresh macOS setup"
PICK_GROUP_LABELS=()
PICK_GROUP_KEYS=()
PICK_GROUP_DETAILS=()
PICK_GROUP_STATUS=()
PICK_ITEM_GROUP=()
PICK_ITEM_VALUE=()
PICK_ITEM_LABEL=()
PICK_ITEM_DETAIL=()
PICK_ITEM_STATE=()
add_group() {
    PICK_GROUP_LABELS+=("$1")
    PICK_GROUP_KEYS+=("$2")
    PICK_GROUP_DETAILS+=("$3")
    PICK_GROUP_STATUS+=("$4")
}
add_item() { # GROUP_INDEX NAME STATE
    PICK_ITEM_GROUP+=("$1")
    PICK_ITEM_VALUE+=("$2")
    PICK_ITEM_LABEL+=("$2")
    PICK_ITEM_DETAIL+=("fixture $2")
    PICK_ITEM_STATE+=("$3")
}
add_group "Core" core "Shell, git, base tools" "1/2 installed"
add_item 0 zsh installed
add_item 0 git "not installed"
add_group "Editor" editor "Zed and its settings" "not installed"
add_item 1 zed "not installed"
add_item 1 zed-settings "not installed"
add_item 1 ghostty "not installed"
add_group "Pi skills" pi-skills "Reusable skills for pi" "9/29 installed · 2 updates"
for n in $(seq -w 1 29); do add_item 2 "skill-$n" "up to date"; done

# keys INPUT: runs ui_pick on INPUT (printf %b escapes). Sets RC, OUT (the screens) and RESULT.
keys() {
    printf '%b' "$1" > "$WORK/input"
    RESULT=""
    ui_pick > "$WORK/out" < "$WORK/input" && RC=0 || RC=$?
    OUT="$(cat "$WORK/out")"
    RESULT="${PICK_RESULT[*]+${PICK_RESULT[*]}}"
}

expect_result() {
    [[ "$RESULT" == "$2" ]] || fail "$1: marked [$RESULT], expected [$2]"
}

expect_rc() {
    [[ "$RC" == "$2" ]] || fail "$1: exit $RC, expected $2"
}

expect_text() {
    case "$OUT" in
        *"$2"*) ;;
        *) fail "$1: screen does not show \"$2\"" ;;
    esac
}

# Every screen line fits the terminal width. The middle dot is one column, so it is swapped for one ASCII byte
# before counting (awk counts bytes under LC_ALL=C).
expect_fits() {
    local max=$((TEST_COLS - 1)) longest esc
    esc="$(printf '\033')"
    longest="$(printf '%s\n' "$OUT" | sed "s/$esc\\[[0-9;]*[A-Za-z]//g; s/·/x/g" | LC_ALL=C awk '{ if (length($0) > m) m = length($0) } END { print m + 0 }')"
    [[ "$longest" -le "$max" ]] || fail "$1: a line is $longest columns wide, the limit is $max"
}

# 1. A group number marks the whole group; Enter plans.
keys "1\n\n"
expect_rc "group number then Enter" 0
expect_result "group number then Enter" "zsh git"
expect_text "groups screen lists every category" "  2  [ ]  Editor"
expect_text "groups screen shows the status column" "9/29 installed · 2 updates"
expect_text "group count column" "3 items"
expect_text "key line names o<n>" "o<n> open group"

# 2. A second number clears the group again; Enter with nothing marked asks for a selection.
keys "1\n1\n\nq\n"
expect_rc "toggle twice then quit" 1
expect_text "nothing marked is refused" "Select at least one item."

# 3. o<n> opens a group; a number toggles one item; b goes back; Enter plans.
keys "o2\n2\nb\n\n"
expect_rc "open editor, pick one item" 0
expect_result "open editor, pick one item" "zed-settings"
expect_text "group screen shows its title" "Fresh macOS setup > Editor"
expect_text "group screen item row" "  2  [ ]  zed-settings"
expect_text "group marks a partial group" "  2  [~]  Editor"
expect_fits "group screen"

# 4. Group-level a and n inside a group; Enter goes back to the groups screen; a and n on the groups screen.
keys "o3\na\n\n\n"
expect_rc "select all of a group, then back and plan" 0
expect_result "select all of a group" "skill-01 skill-02 skill-03 skill-04 skill-05 skill-06 skill-07 skill-08 skill-09 skill-10 skill-11 skill-12 skill-13 skill-14 skill-15 skill-16 skill-17 skill-18 skill-19 skill-20 skill-21 skill-22 skill-23 skill-24 skill-25 skill-26 skill-27 skill-28 skill-29"
expect_text "selected group shows [x]" "  3  [x]  Pi skills"
expect_fits "groups screen with a full group"

keys "a\nn\n\nq\n"
expect_rc "all then none then Enter then quit" 1
expect_text "none clears everything" "Select at least one item."

# 5. Paging: a 29-item group takes two pages at 24 rows; item 29 is on page 2.
keys "o3\n>\n29\n<\nb\n\n"
expect_rc "page to item 29, back, plan" 0
expect_result "page to item 29" "skill-29"
expect_text "group title shows the page" "(page 2/2)"
expect_text "paged group shows the page keys" "< > page"
expect_fits "paged group screen"

# 6. A category key toggles its group, the same as its number.
keys "editor\n\n"
expect_result "category key toggles the group" "zed zed-settings ghostty"

# 7. Unknown keys are reported; a number out of range too.
keys "zz\n9\nq\n"
expect_rc "unknown keys then quit" 1
expect_text "unknown key is named" "Unknown selection: zz"
expect_text "out of range group is named" "No group 9."

# 8. q quits from the group screen as well.
keys "o1\nq\n"
expect_rc "quit from a group screen" 1

# 9. Narrow terminal: rows are clipped and never wider than the terminal.
TEST_COLS=50
keys "o3\na\nb\n\n"
expect_fits "groups screen at 50 columns"
expect_rc "narrow terminal still plans" 0
TEST_COLS=80

if [[ $failures -gt 0 ]]; then
    echo "$failures picker check(s) failed" >&2
    exit 1
fi
echo "ok: picker key tests passed"
