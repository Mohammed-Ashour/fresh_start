#!/bin/bash
#
# scripts/check-picker.sh - scripted key test for the ./setup picker (lib/installer-ui.sh ui_pick).
# Feeds keystrokes (arrow keys as escape sequences, Space, numbers, the / filter) through stdin with a fixed
# 80 x 24 terminal, then checks the marked items, the screen text, and that no rendered line is wider than
# 79 columns. No terminal or network needed. When python3 is there, a last test drives the picker in a
# pseudo-terminal to check key timing and that the terminal is put back after a plan and after Ctrl-C.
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
UI_REV=""
UI_RESET=""

failures=0
fail() {
    echo "FAIL: $*" >&2
    failures=$((failures + 1))
}

# Fixture: three categories. Core has 2 items, Editor 3, and Pi skills 29 (it scrolls at 24 rows). It is
# written to a file so the terminal tests below can load the same items in a child shell.
cat > "$WORK/fixture.sh" <<'FIXTURE'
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
add_item() { # GROUP_INDEX NAME STATE [DETAIL]
    PICK_ITEM_GROUP+=("$1")
    PICK_ITEM_VALUE+=("$2")
    PICK_ITEM_LABEL+=("$2")
    PICK_ITEM_DETAIL+=("${4:-fixture $2}")
    PICK_ITEM_STATE+=("$3")
}
add_group "Core" core "Shell, git, base tools" "1/2 installed"
add_item 0 zsh installed
add_item 0 git "not installed"
add_group "Editor" editor "Zed and its settings" "not installed"
add_item 1 zed "not installed"
add_item 1 zed-settings "not installed"
add_item 1 ghostty "not installed" "GPU terminal emulator"
add_group "Pi skills" pi-skills "Reusable skills for pi" "9/29 installed · 2 updates"
for n in $(seq -w 1 29); do add_item 2 "skill-$n" "up to date"; done
FIXTURE
# shellcheck source=/dev/null
source "$WORK/fixture.sh"
ALL_SKILLS="$(for n in $(seq -w 1 29); do printf 'skill-%s ' "$n"; done)"
ALL_SKILLS="${ALL_SKILLS% }"
# Keys as the terminal sends them.
UP='\033[A'
DOWN='\033[B'
RIGHT='\033[C'
LEFT='\033[D'
HOME_KEY='\033[H'
END_KEY='\033[F'
PGDN='\033[6~'
TAB='\t'
ESC='\033'
BS='\177'
# The built-in filter only, whatever is on PATH; the fzf test below sets its own.
export FRESH_START_PICKER=builtin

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

# Every screen line fits the terminal width. The middle dot, the cursor and the arrows are one column each, so
# they are swapped for one ASCII byte before counting (awk counts bytes under LC_ALL=C).
expect_fits() {
    local max=$((TEST_COLS - 1)) longest esc
    esc="$(printf '\033')"
    longest="$(printf '%s\n' "$OUT" | sed "s/$esc\\[[0-9;]*[A-Za-z]//g; s/·/x/g; s/▸/x/g; s/↑/x/g; s/↓/x/g; s/→/x/g; s/←/x/g" | LC_ALL=C awk '{ if (length($0) > m) m = length($0) } END { print m + 0 }')"
    [[ "$longest" -le "$max" ]] || fail "$1: a line is $longest columns wide, the limit is $max"
}

# ── number keys (kept from the line-based picker: a number then Enter) ──────────

# 1. A group number marks the whole group; Enter plans.
keys "1\n\n"
expect_rc "group number then Enter" 0
expect_result "group number then Enter" "zsh git"
expect_text "groups screen lists every category" "  2  [ ]  Editor"
expect_text "the cursor row has the marker" "▸ 1  [x]  Core"
expect_text "the key line names the keys" "↑↓ move  Space tick  → open  / filter  a all  n none  Enter plan  q quit"

# 2. A second number clears the group again; q quits without a plan.
keys "1\n1\nq"
expect_rc "toggle twice then quit" 1
expect_result "toggle twice then quit" ""

# 3. o<n> opens a group; a number toggles one item; b goes back; Enter plans.
keys "o2\n2\nb\n"
expect_rc "open editor, pick one item" 0
expect_result "open editor, pick one item" "zed-settings"
expect_text "group screen shows its title" "Fresh macOS setup > Editor"
expect_text "group screen item row" "  1  [ ]  zed"
expect_text "the number moves the cursor to its item" "▸ 2  [x]  zed-settings"
expect_text "group marks a partial group" "▸ 2  [~]  Editor"
expect_fits "group screen"

# 4. a inside a group ticks the group; Enter goes back; Enter plans.
keys "o3\na\n\n"
expect_rc "select all of a group, then back and plan" 0
expect_result "select all of a group" "$ALL_SKILLS"
expect_text "selected group shows [x]" "▸ 3  [x]  Pi skills"
expect_fits "groups screen with a full group"

# 5. A number and Space apply too, so "1 2" toggles two items.
keys "o3\n1 2\nb\n"
expect_result "two numbers separated by Space" "skill-01 skill-02"

# 6. Backspace edits the number being typed; Esc cancels it.
keys "12${BS}\n\n"
expect_result "backspace edits the number" "zsh git"
expect_text "the number being typed is shown" "Number: 12_"
# Esc drops the 2, so Space ticks the group under the cursor (Core), not group 2.
keys "2${ESC} \n"
expect_rc "Esc cancels the number" 0
expect_result "Esc cancels the number" "zsh git"
# Only Enter and Space apply a number: Down drops the 1 and moves, then Space ticks Editor.
keys "1${DOWN} \n"
expect_result "another key drops the number" "zed zed-settings ghostty"

# 7. Unknown keys are reported; a number out of range too.
keys "z9\nq"
expect_rc "unknown keys then quit" 1
expect_text "unknown key is named" "Unknown key: z"
expect_text "out of range group is named" "No group 9."
keys "o2\n7\nq"
expect_text "out of range item is named" "No item 7 in this group."

# 8. q quits from the group screen as well.
keys "o1\nq"
expect_rc "quit from a group screen" 1

# ── arrow keys ───────────────────────────────────────────────────────────────

# 9. Down moves, Space ticks the group under the cursor, Enter plans. Up stops at the top.
keys "${DOWN}${DOWN} \n"
expect_result "down, down, Space, Enter" "$ALL_SKILLS"
keys "${UP} \n"
expect_result "up at the top stays on the first group" "zsh git"
keys "jjk \n"
expect_result "j and k move like the arrows" "zed zed-settings ghostty"

# 10. Right opens the group under the cursor; Space ticks one item; Left goes back.
keys "${DOWN}${RIGHT}${DOWN} ${LEFT}\n"
expect_rc "right, down, Space, left, Enter" 0
expect_result "right, down, Space, left, Enter" "zed-settings"
expect_text "the opened group has the cursor on its item" "▸ 2  [x]  zed-settings"

# 11. l opens, Esc goes back; h goes back too.
keys "jl ${ESC}\n"
expect_result "l opens, Esc goes back" "zed"
keys "jljj h\n"
expect_result "h goes back" "ghostty"

# 12. Enter with nothing ticked opens the group under the cursor.
keys "j\n q"
expect_rc "Enter opens a group when nothing is ticked" 1
expect_text "Enter opened the group" "Fresh macOS setup > Editor"

# 13. a ticks everything and n clears it, on the groups screen.
keys "a\n"
expect_result "a ticks every item" "zsh git zed zed-settings ghostty $ALL_SKILLS"
keys "an\nq"
expect_rc "a, n, then Enter opens a group, q quits" 1
expect_result "n clears everything" ""

# 14. Long groups scroll to keep the cursor in view; End, Home and Page Down move through them.
keys "o3\n29\nb\n"
expect_result "item 29 by number" "skill-29"
expect_text "a long group shows its range" "Fresh macOS setup > Pi skills (1-17 of 29)"
expect_text "the list scrolled to item 29" "Fresh macOS setup > Pi skills (13-29 of 29)"
expect_text "item 29 is on screen" "▸29  [x]  skill-29"
expect_fits "scrolled group screen"
keys "jj${RIGHT}${END_KEY} ${HOME_KEY} ${PGDN} ${LEFT}\n"
expect_result "End, Home, Page Down" "skill-01 skill-18 skill-29"

# ── filter ───────────────────────────────────────────────────────────────────

# 15. / filters every item by name; Down and Tab tick a match; Enter leaves; Enter plans.
keys "/skill-2${DOWN}${TAB}\n\n"
expect_rc "filter by name" 0
expect_result "filter by name" "skill-21"
expect_text "filter screen title" "Fresh macOS setup > Filter"
expect_text "filter shows the match count" "/skill-2_    10 of 34 items"
expect_text "filter lists the match with its category" "▸    [ ]  skill-20"
expect_fits "filter screen"

# 16. The filter matches category and description, ignoring case; Backspace edits; Esc leaves.
keys "/EDITORx${BS}${DOWN}${DOWN}${TAB}${ESC}\n"
expect_result "filter by category, backspace, Esc" "ghostty"
keys "/terminal${TAB}\n\n"
expect_result "filter by description" "ghostty"
keys "/nothing-here${TAB}\n\nq"
expect_text "an empty filter says so" "/nothing-here_    no item matches"
expect_result "Tab on no match ticks nothing" ""

# 16b. Space is filter text: a phrase matches, and typing it ticks nothing until Tab.
keys "/GPU terminal\n\nq"
expect_rc "Space in the filter ticks nothing" 1
expect_text "Space is typed into the filter" "/GPU terminal_    1 of 34 items"
keys "/GPU terminal${TAB}\n\n"
expect_result "a phrase with a space matches" "ghostty"

# 17. Letters are filter text, not commands, while filtering; a, n and q work again after Enter.
keys "/qan\nq"
expect_rc "q inside the filter is text" 1
expect_text "q, a, n typed into the filter" "/qan_"

# 18. Leaving the filter returns to the screen it was opened from.
keys "o2\n/ghost${TAB}${ESC}${LEFT}\n"
expect_result "filter from a group screen" "ghostty"

# ── fzf ──────────────────────────────────────────────────────────────────────

# 19. With fzf on PATH, f ticks what fzf returns; FRESH_START_PICKER=builtin hides it.
mkdir -p "$WORK/bin"
cat > "$WORK/bin/fzf" <<'FZF'
#!/bin/bash
cat > /dev/null
printf 'ghostty\tEditor\tGPU terminal emulator\tnot installed\n'
FZF
chmod +x "$WORK/bin/fzf"
SAVED_PATH=$PATH
PATH="$WORK/bin:$PATH"
FRESH_START_PICKER=""
keys "f\n"
expect_result "fzf ticks its choice" "ghostty"
expect_text "the key line offers fzf" "f fzf"
FRESH_START_PICKER=builtin
keys "fq"
expect_text "builtin hides fzf" "Unknown key: f"
PATH=$SAVED_PATH

# ── narrow terminals ─────────────────────────────────────────────────────────

# 20. Rows are clipped and never wider than the terminal.
TEST_COLS=50
keys "o3\na\nb\n"
expect_fits "groups screen at 50 columns"
expect_rc "narrow terminal still plans" 0
keys "/skill\n\n"
expect_fits "filter screen at 50 columns"
TEST_COLS=30
TEST_ROWS=8
keys "o3\n${END_KEY}b/e${ESC}q"
expect_fits "every screen at 30 x 8"
TEST_COLS=80
TEST_ROWS=24

# ── a real terminal ──────────────────────────────────────────────────────────

# 21. In a pseudo-terminal: arrows and a lone Esc from real key timing, the terminal put back after the
# picker returns, and after Ctrl-C. Needs python3 for the pty module; skipped without it.
if command -v python3 >/dev/null 2>&1 && python3 -I -c 'import pty' >/dev/null 2>&1; then
    cat > "$WORK/driver.sh" <<DRIVER
source "$PWD/lib/installer-ui.sh"
source "$WORK/fixture.sh"
export FRESH_START_PICKER=builtin
ui_pick
rc=\$?
echo "RESULT=[\${PICK_RESULT[*]+\${PICK_RESULT[*]}}] RC=\$rc"
DRIVER
    # pty_run KEYS...: runs the driver in an 80 x 24 pty, then prints the terminal mode it left behind.
    # Each KEY is DELAY:TEXT, TEXT with backslash escapes, sent after DELAY seconds.
    pty_run() {
        python3 -I - "$WORK/driver.sh" "$@" <<'PY'
import fcntl, os, pty, select, struct, sys, termios, time
driver, steps = sys.argv[1], sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execv('/bin/bash', ['/bin/bash', '-c',
        '/bin/bash "$0"; echo "EXIT=$?"; stty -a | tr " " "\\n" | grep -E "^-?(icanon|echo)$" | tr "\\n" " "; echo',
        driver])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
out = b''
def drain(seconds):
    global out
    end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                return False
            if not data:
                return False
            out += data
    return True
drain(0.8)
for step in steps:
    delay, text = step.split(':', 1)
    drain(float(delay))
    os.write(fd, text.encode().decode('unicode_escape').encode('latin-1'))
drain(3)
sys.stdout.write(out.decode('utf-8', 'replace'))
PY
    }
    OUT="$(pty_run '0.3:\x1b[B' '0.3: ' '0.3:\x1b[C' '0.3:\x1b' '0.6:\r')"
    expect_text "pty: arrows, Space, lone Esc, Enter" "RESULT=[zed zed-settings ghostty] RC=0"
    expect_text "pty: echo and line mode are back after a plan" "icanon echo"
    expect_text "pty: the cursor is shown again" $'\033[?25h'
    OUT="$(pty_run '0.3:\x1b[B' '0.3: ' '0.3:\x03')"
    expect_text "pty: Ctrl-C exits 130" "EXIT=130"
    expect_text "pty: echo and line mode are back after Ctrl-C" "icanon echo"
    case "$OUT" in *"RESULT="*) fail "pty: Ctrl-C still returned a result" ;; esac
else
    echo "skip: python3 with pty not found; terminal tests not run"
fi

if [[ $failures -gt 0 ]]; then
    echo "$failures picker check(s) failed" >&2
    exit 1
fi
echo "ok: picker key tests passed"
