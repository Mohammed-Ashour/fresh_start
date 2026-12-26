# Installer reference

Everything `./setup` can do, in detail. The [README](../README.md) has the short version.

## Commands and options

```bash
./setup                                  # Pick items in a grouped, interactive checklist
./setup install zed                      # One item, or a whole category
./setup install mini-agents latest-model zed
./setup install pi-extensions            # Every pi extension, both prompt templates, and pi-web-access
./setup install skipper-review           # A skill and the skills it requires
./setup install all                      # Everything (same as ./setup --all)
./setup list [category]                  # Every item with its status
./setup update                           # Update installed pi items whose repository copy (or pinned Pi Roam source) changed
./setup install zed --dry-run            # Preview; change nothing
./setup --help                           # All commands and options
```

| Option | Meaning |
|--------|---------|
| `--dry-run` | Print what would change and change nothing |
| `--force` | Replace pi items that have local edits (otherwise they are kept) |
| `--yes` | Skip the confirmation prompts |
| `--all` | Same as `install all` |

Exit status: `0` success, `1` an item failed, `2` usage error (unknown name or option, or no terminal for the picker).

## Picker and status

Run `./setup` in a terminal. It prints `Checking N items…` with a running count while it works out each item's status, then opens the picker on the groups: one line per category, with its description, item count, and status (for example `9/10 installed · 2 updates`, or `not installed`). The mark in front of a group is `[x]` when all of its items are selected, `[~]` when some are, and `[ ]` when none are. The current row has a `▸` and is shown in reverse video.

| Screen | Keys |
|--------|------|
| Groups | `↑` `↓` (or `k` `j`) move. Space ticks or unticks the whole group. `→`, `l`, or Enter opens the group. With something ticked, Enter shows the plan and asks to continue instead. `a` selects everything, `n` clears it, `q` quits. |
| Group | `↑` `↓` (or `k` `j`) move. Space ticks one item. `←`, `h`, Esc, `b`, or Enter goes back to the groups. `a` and `n` select or clear the group, `q` quits. |
| Filter | `/` on either screen. Type to narrow a flat list of every item whose name, category, or description contains the text (case is ignored). Space is part of the text, so a phrase such as `web search` works. `↑` `↓` move, Tab ticks (as in fzf), Backspace edits, Enter or Esc goes back to the screen you came from. Letters are filter text here, so `q`, `a`, and `n` only work again after you leave. |

Number keys work as shortcuts: type a number and press Enter (or Space) to toggle that group, or that item in an open group, and `o7` then Enter opens group 7. Esc or any other key drops the number, and that other key then does its usual job. Home, End, Page Up and Page Down jump through a long list, and a list taller than the terminal scrolls to keep the cursor in view. With [fzf](https://github.com/junegunn/fzf) on `PATH`, `f` opens `fzf --multi` over every item and ticks what you choose there; set `FRESH_START_PICKER=builtin` to turn that off. The built-in filter needs nothing installed.

The key line at the top lists the keys for the screen you are on, as many as fit the terminal's width. Nothing is selected when the picker opens. The picker uses the terminal's alternate screen, and puts the terminal back (echo, cursor, main screen) when it ends, on Ctrl-C, and on errors. An error message is printed after the main screen is back, so it stays readable. Ctrl-Z puts the terminal back before the picker stops, and `fg` sets it up again and redraws it. If the terminal goes away, the picker quits instead of waiting.

Each item shows one status:

- machine items (Homebrew formulas and casks, Zed settings, Ghostty keybindings, shell setup, node, pi): `installed` or `not installed`, and `update available` for a `pi` that is not the pinned version. A formula counts as installed when its command is on `PATH` outside the macOS system folders (`/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`), so the `/usr/bin/git` Command Line Tools stub does not count, while a node from nvm does. A formula whose probe is a path only needs that file: `zsh` counts macOS's `/bin/zsh`, the shell `zsh-default-shell` makes your login shell.
- copied pi items (extensions, prompts, skills, Pi Roam plugins): `not installed`, `up to date`, `update available` (the repository copy changed and your installed copy is unedited), or `local changes` (you edited the installed copy, so it is kept until you pass `--force`). Junk files never count and are never copied: `.DS_Store`, `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `node_modules`, and `*.pyc`. A Finder `.DS_Store` in an installed skill is therefore not a local change. A copy installed before this rule, from a checkout that had such files, is still recognized as unedited and takes updates.
- pi packages: `installed` or `not installed` (another pinned version counts as not installed), or `pi package` when `pi` is not on `PATH`.
- Pi Roam plugin sources: `installed` when every running Pi has the pinned version, `update available` when one has another version, `not installed`, or `not checked` when Pi Roam is missing or no Pi is running to ask.
- a package or source shows `local changes` while an edited folder from before it was one is in its place (see "How installs work").

Installs are idempotent. Running a command again reports `already set up` or `up to date`.

## How installs work

- Homebrew items need Homebrew. The `homebrew` item installs it (Apple Silicon at `/opt/homebrew`, Intel at `/usr/local`), and `brew update` runs once before the first brew install in a run.
- Selecting an item also selects what it requires. Every pi extension, prompt, and package requires `pi`, which requires `node`; `mini-agents` requires `pi-web-access`, and the skills list their dependencies. The plan shows them. A machine item that is already installed does not bring its own requirements, so a `pi` installed through nvm needs neither the `node` formula nor Homebrew.
- `pi` installs the pinned pi coding agent with `npm install -g` (the version is the catalog source). When `pi --version` differs from the pin, `pi` shows `update available`, and installing it installs the pin. `./setup` uses the first `pi` on `PATH`; when there are several (an old Homebrew one next to nvm's, say), every run warns and names the one it uses. On a fresh machine `./setup install pi-extensions` installs Homebrew, node, and pi first, then copies the extensions into the agent folder.
- A copied item whose `package.json` lists `dependencies` gets them installed in the new copy before it replaces the installed one: `npm ci --omit=dev --ignore-scripts` when a `package-lock.json` ships, otherwise `npm install --omit=dev --ignore-scripts --no-package-lock`. No install scripts run, so ship built output rather than building in `prepare`. A failed or interrupted npm run (Ctrl-C) leaves the installed copy as it was and removes the staged one. Such an item must require `node` directly; `scripts/check-repo.sh` checks this. Through `pi` is not enough, because an installed `pi` does not bring its own requirements.
- Pi packages come from npm (`npm:name@version`) or from a pinned git ref, `git:github.com/owner/repo@<ref>`, where the ref is a commit SHA (7 to 40 hex characters) or a version tag that starts with `v` and a digit (`v1.2.3`). A branch name is refused, because it moves. `pi install` does the work and `pi list` says whether one is set up.
- Pi items go to `PI_CODING_AGENT_DIR` (default `~/.pi/agent`) and `PI_SKILLS_DIR` (default `~/.agents/skills`), and Pi Roam plugins to `PI_ROAM_PLUGINS_DIR` (default `~/.config/pi/plugins`). `HOME` is respected for the machine items.
- `mini-agents` PR reviews need an authenticated GitHub CLI; the installer warns when `gh` is missing or signed out.
- Local changes are never replaced without `--force`. A run lists the kept items and says how to replace them.
- Earlier versions of this repository copied Mistral Vibe to `~/.pi/agent/extensions/mistral-vibe` and `~/.config/pi/plugins/mistral-vibe-roam`. Installing `mistral-vibe` or `mistral-vibe-roam` now removes that folder and its `.fresh-start-state` line once the replacement is in, also when the replacement was installed by hand before. A dry run says `would remove`, and a failed or skipped install leaves the old folder working. A folder you edited (or one without a state line, which cannot be verified) follows the rule above: the item reports `local changes, kept` and the package is not installed, because the two would clash; `--force` installs it and deletes the folder. When the package is already there, the edited folder is kept with a warning. `./setup update` does not install the packages, so run `./setup install mistral-vibe mistral-vibe-roam` to migrate (an update run that finds the Roam source already installed still removes the old Roam folder). The list is `RETIRED_COPIES` in `lib/pi-items.sh`.
- Replaced items are cleaned up so the old and the new one never load side by side. Retired extensions (`auto-mode`) are removed from the agent folder. Third-party plugins that a catalog item replaced go in a run whose plan has the replacement, once it is installed. A run without it leaves an old plugin you put back on purpose alone: `mistral-vibe` replaces the pi package pi-vibe-acp (`git:github.com/huaxel/pi-vibe-acp` or `npm:@juanbenjumea/pi-vibe-acp`, any `@ref`), which `./setup` removes with `pi remove` (then run `/reload`), and `mistral-vibe-roam` replaces the Pi Roam plugin source `mistral-vibe-models` (`local.mistral-vibe-models`), which it removes from each running Pi with `pi-roam plugin remove`. The source's folder stays on disk; the run prints its path and size so you can delete it. A source that also provides other plugins is kept, with a warning. A dry run says `would remove`, a stopped Pi Roam is checked again the next time the replacement is installed or updated, and a failed removal is a warning. The lists are `RETIRED_EXTENSIONS`, `RETIRED_PI_PACKAGES`, and `RETIRED_ROAM_SOURCES` in `lib/pi-items.sh`.
- When an item fails, the items in the same run that require it are skipped, listed once with the reason, and the run exits `1`. Homebrew failing skips every brew item this way.

## Zsh theme

The `powerlevel10k` item (in `core`) installs Powerlevel10k and a portable, minimal prompt configuration at `~/.p10k.zsh`. It keeps the directory, Git state, active Python/Node/Kubernetes context, command duration, and time visible using foreground colors without background blocks.

Existing `~/.p10k.zsh` files are preserved. Installing the item sets the `ZSH_THEME` line in `~/.zshrc` and adds the config source line if it is missing.

## Pi Roam plugins

There are two kinds. A `pi-roam-plugin` row copies a repository folder to `~/.config/pi/plugins/<name>`, the plugin folder every Pi on the machine loads. The folder is either one plugin (`plugin.json` and `README.md`) or a repository whose `package.json` lists its plugin folders in `"chord": { "plugins": [...] }`. Copies follow the same status rules as extensions, including kept local edits and `--force`. They need neither pi nor the pi agent folder. A missing `~/.config/pi/plugins` is created with mode `0700`, because Pi Roam refuses a plugin folder that others can write to.

After a run that changed a copied plugin, `./setup` asks `pi-roam list` which Pis are running and runs `pi-roam apply --pi <name>` once for each of them. A stopped Pi loads the plugin when it starts. A Pi that is starting or not answering gets a warning that names it. When Pi Roam is not installed or no Pi is running, `./setup` prints a hint instead, and the run does not fail. A dry run asks `pi-roam list` only. A `pi-roam` without `list` falls back to the default Pi's `pi-roam status`. The app does not put `pi-roam` on `PATH`, so `./setup` uses the CLI inside the app at `PI_ROAM_APP` (default `/Applications/Pi Roam.app`); `PI_ROAM_BIN` points it at another CLI, and a `PI_ROAM_BIN` that is not an executable file gets a warning saying so.

A `pi-roam-source` row installs a plugin from its own repository instead: `pi-roam plugin install <source> --yes --pi <name>` on every running Pi that lacks the pinned version. The same CLI lookup applies. `mistral-vibe-roam` works this way, from [pi-mistral-vibe](https://github.com/Mohammed-Ashour/pi-mistral-vibe).

```bash
./setup install mistral-vibe mistral-vibe-roam   # the Pi package and the Pi Roam plugin
```

- Installing or updating any Pi Roam plugin reloads Pi Roam, which aborts runs in progress there. `./setup` says so before it asks to continue.
- Only a running Pi can install a source. With Pi Roam missing or no Pi running, the item is skipped with a hint and the run does not fail. A stopped Pi next to a running one is named; run the install again once it runs.
- Pi Roam does not move a pinned source to another version, so an update removes the source and installs the new pin. The plugin's data stays. `./setup update` does this too. If the install fails, the earlier version is put back.
- Pi Roam refuses a source while a folder in `~/.config/pi/plugins` has a plugin of the same name. The folder that earlier versions copied is therefore set aside and applied away first, and deleted once every running Pi has the source. If one of them fails, the folder and the earlier sources are put back.

Rows of both kinds go in the `pi-roam-plugins` category, and the README `pi-roam-plugins` category row lists them (`scripts/check-repo.sh` enforces both).

## CI and local checks

`.github/workflows/ci.yml` runs on pull requests and on pushes to `main`. Each job runs only when its paths change (`dorny/paths-filter`). No secrets, no model calls: the extension tests use a fake model server.

| Job | Runner | Checks |
|-----|--------|--------|
| `shell` | Ubuntu | `bash -n` and shellcheck (`-x`) on `setup`, `lib/`, and every tracked `*.sh` |
| `installer` | macOS | `scripts/check-installer-dry-run.sh` runs help, list, and a dry run of every category and item in temporary folders. Shimmed brew, curl, sudo, chsh, git, npm, node, pi, pi-roam and similar commands fail if called, so only read-only probes run. Both installer checks put only their fakes and the system folders on `PATH`, point `HOMEBREW_PREFIX` and `PI_ROAM_APP` at empty folders, and fail at once if brew, npm, node, pi or pi-roam resolves outside the sandbox, so no real tool from `/opt/homebrew/bin` or nvm can run. `scripts/check-picker.sh` drives the picker with scripted keys (arrow keys as CSI and SS3 escape sequences, Space, Tab, numbers, the `/` filter) and, when `python3` is there, in a pseudo-terminal to check key timing (a lone Esc), that echo and line mode are off while it runs, and that the terminal is put back after a plan, Ctrl-C, TERM, Ctrl-Z (and set up again on `fg`), and a fatal error, and that a hang-up ends the picker. `scripts/check-installer-real-run.sh` runs real installs in temporary folders: an offline Homebrew download must fail without touching `.zprofile`, a skill installs with no pi agent folder, a re-run reports up to date, retired auto-mode is removed, the replaced pi-vibe-acp package and `mistral-vibe-models` Roam source are removed only once their replacement is installed (fake `pi remove` and `pi-roam plugin remove`; a dry run, a failed removal, and a stopped Pi Roam change nothing), Mistral Vibe installs from its git source in Pi and Pi Roam and replaces the folders earlier versions copied (put back after a failed install, kept when edited), and junk files never count. Both scripts also run the fixture items in `scripts/fixtures/installer/` from a sandbox copy of `setup` and `lib/`: npm dependencies (fake npm), a `git:` pi package (fake pi), a pi that is not at its pin, an install made before the junk rule, an interrupted npm run, and Pi Roam plugins through install, update, kept local edits, several running Pis, the hints, and the CLI inside an app under a path with spaces (fake pi-roam). Last, dry runs of the `pi-extensions` and `pi-skills` installs |
| `extensions` | Ubuntu | Node 22, `pi` 1.7.0 and TypeScript 7.0.2 installed globally, then `pi-extensions/test.sh` with a temporary agent folder (the sandbox tests run only on macOS) |
| `repo` | Ubuntu | catalog validation (unique names, every extension, skill, and prompt listed, requirements exist), skill front matter matches folder names, README rows match the catalog, Zed settings parse as JSONC, `zsh -n` on the Powerlevel10k config |

Run the same checks locally:

```bash
scripts/check-shell.sh                   # needs shellcheck: brew install shellcheck
scripts/check-installer-dry-run.sh       # changes nothing; uses temporary folders
scripts/check-picker.sh                  # scripted picker keys; no terminal needed (python3 adds pty tests)
scripts/check-installer-real-run.sh      # macOS; runs ./setup for real in temporary folders with shimmed commands
scripts/check-repo.sh                    # needs node and zsh
TSC="$(command -v tsc)" pi-extensions/test.sh   # needs pi on PATH (npm i -g @earendil-works/pi-coding-agent@1.7.0)
```

## After setup

```bash
/reload           # Apply pi extension and skill changes
source ~/.zprofile
source ~/.zshrc
```
