# Fresh macOS Setup

One entry point, `./setup`, installs this macOS development environment and the pi extensions, prompt templates, and skills in this repository. Items come from one catalog, `lib/catalog.tsv`.

## Usage

```bash
./setup                                  # Pick items in a grouped, interactive checklist
./setup install zed                      # One item, or a whole category
./setup install mini-agents latest-model zed
./setup install pi-extensions            # Every pi extension, both prompt templates, and pi-web-access
./setup install skipper-review           # A skill and the skills it requires
./setup install all                      # Everything (same as ./setup --all)
./setup list [category]                  # Every item with its status
./setup update                           # Update installed pi items whose repository copy changed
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

### Picker and status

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

Installs are idempotent. Running a command again reports `already set up` or `up to date`.

### Notes

- Homebrew items need Homebrew. The `homebrew` item installs it (Apple Silicon at `/opt/homebrew`, Intel at `/usr/local`), and `brew update` runs once before the first brew install in a run.
- Selecting an item also selects what it requires. Every pi extension, prompt, and package requires `pi`, which requires `node`; `mini-agents` requires `pi-web-access`, and the skills list their dependencies. The plan shows them. A machine item that is already installed does not bring its own requirements, so a `pi` installed through nvm needs neither the `node` formula nor Homebrew.
- `pi` installs the pinned pi coding agent with `npm install -g` (the version is the catalog source). When `pi --version` differs from the pin, `pi` shows `update available`, and installing it installs the pin. `./setup` uses the first `pi` on `PATH`; when there are several (an old Homebrew one next to nvm's, say), every run warns and names the one it uses. On a fresh machine `./setup install pi-extensions` installs Homebrew, node, and pi first, then copies the extensions into the agent folder.
- A copied item whose `package.json` lists `dependencies` gets them installed in the new copy before it replaces the installed one: `npm ci --omit=dev --ignore-scripts` when a `package-lock.json` ships, otherwise `npm install --omit=dev --ignore-scripts --no-package-lock`. No install scripts run, so ship built output rather than building in `prepare`. A failed or interrupted npm run (Ctrl-C) leaves the installed copy as it was and removes the staged one. Such an item must require `node` directly; `scripts/check-repo.sh` checks this. Through `pi` is not enough, because an installed `pi` does not bring its own requirements.
- Pi packages come from npm (`npm:name@version`) or from a pinned git ref, `git:github.com/owner/repo@<ref>`, where the ref is a commit SHA (7 to 40 hex characters) or a version tag that starts with `v` and a digit (`v1.2.3`). A branch name is refused, because it moves. `pi install` does the work and `pi list` says whether one is set up.
- Pi items go to `PI_CODING_AGENT_DIR` (default `~/.pi/agent`) and `PI_SKILLS_DIR` (default `~/.agents/skills`), and Pi Roam plugins to `PI_ROAM_PLUGINS_DIR` (default `~/.config/pi/plugins`). `HOME` is respected for the machine items.
- `mini-agents` PR reviews need an authenticated GitHub CLI; the installer warns when `gh` is missing or signed out.
- Local changes are never replaced without `--force`. A run lists the kept items and says how to replace them.
- Replaced items are cleaned up so the old and the new one never load side by side. Retired extensions (`auto-mode`) are removed from the agent folder. Third-party plugins that a catalog item replaced go in a run whose plan has the replacement, once it is installed. A run without it leaves an old plugin you put back on purpose alone: `mistral-vibe` replaces the pi package pi-vibe-acp (`git:github.com/huaxel/pi-vibe-acp` or `npm:@juanbenjumea/pi-vibe-acp`, any `@ref`), which `./setup` removes with `pi remove` (then run `/reload`), and `mistral-vibe-roam` replaces the Pi Roam plugin source `mistral-vibe-models` (`local.mistral-vibe-models`), which it removes from each running Pi with `pi-roam plugin remove`. The source's folder stays on disk; the run prints its path and size so you can delete it. A source that also provides other plugins is kept, with a warning. A dry run says `would remove`, a stopped Pi Roam is checked again the next time the replacement is installed or updated, and a failed removal is a warning. The lists are `RETIRED_EXTENSIONS`, `RETIRED_PI_PACKAGES`, and `RETIRED_ROAM_SOURCES` in `lib/pi-items.sh`.
- When an item fails, the items in the same run that require it are skipped, listed once with the reason, and the run exits `1`. Homebrew failing skips every brew item this way.

## Categories

| Category | Includes |
|----------|----------|
| `core` | Homebrew, Zsh, Oh My Zsh, Powerlevel10k, Git, Node.js, pi |
| `dev-tools` | VS Code, lazygit, fzf, tmux |
| `editor` | Zed editor, bundled settings |
| `productivity` | Ghostty, Ghostty keybindings, Rectangle, Obsidian, Zen Browser, Bitwarden |
| `kubernetes` | Docker Desktop, lazydocker, kubectl, Helm, Minikube, K9s |
| `cli-tools` | bat, eza, ripgrep, zellij |
| `pi-extensions` | ask-questions, latest-model, context-usage, exit-command, permission-gate, share-local, codex-accounts, diff-review, diff-review-web, mini-agents, pi-web-access, mistral-vibe |
| `pi-roam-plugins` | mistral-vibe-roam |
| `pi-skills` | agdr-decide, agdr-visualize, architecture-context, codebase-cleanup-audit, deep-module-reviewer, frontend-skill, grill-me, handoff, mo-presentation, plain-docs, ponytail, ponytail-audit, ponytail-review, pr-description, pr-review-guide, pr-splitter, review-html, review-story, science-pr-review, security-best-practices, show-me, simplify, skipper-audit, skipper-core, skipper-implement, skipper-review, skipper-review-deep, skipper-teach, skipper-test-coverage, unit-test-aaa, unslop |

## Pi Roam plugins

A `pi-roam-plugin` row copies a repository folder to `~/.config/pi/plugins/<name>`, the plugin folder every Pi on the machine loads. The folder is either one plugin (`plugin.json` and `README.md`) or a repository whose `package.json` lists its plugin folders in `"chord": { "plugins": [...] }`. Copies follow the same status rules as extensions, including kept local edits and `--force`. They need neither pi nor the pi agent folder. A missing `~/.config/pi/plugins` is created with mode `0700`, because Pi Roam refuses a plugin folder that others can write to.

After a run that changed a plugin, `./setup` asks `pi-roam list` which Pis are running and runs `pi-roam apply --pi <name>` once for each of them. A stopped Pi loads the plugin when it starts. A Pi that is starting or not answering gets a warning that names it. When Pi Roam is not installed or no Pi is running, `./setup` prints a hint instead, and the run does not fail. A dry run asks `pi-roam list` only. A `pi-roam` without `list` falls back to the default Pi's `pi-roam status`. The app does not put `pi-roam` on `PATH`, so `./setup` uses the CLI inside the app at `PI_ROAM_APP` (default `/Applications/Pi Roam.app`); `PI_ROAM_BIN` points it at another CLI, and a `PI_ROAM_BIN` that is not an executable file gets a warning saying so.

Rows go in the `pi-roam-plugins` category, and the README `pi-roam-plugins` category row lists them (`scripts/check-repo.sh` enforces both). `mistral-vibe-roam` installs the whole `pi-extensions/extensions/mistral-vibe` folder as a repository: its `package.json` lists `roam` in `chord.plugins`, so Pi Roam builds only `roam/` (which imports `../core`) and ignores the Pi files, tests, and docs beside it. The installed folder is `~/.config/pi/plugins/mistral-vibe-roam`.

```bash
./setup install mistral-vibe mistral-vibe-roam   # the Pi extension and the Pi Roam plugin
```

## Pi Skills

Each skill is a folder with a `SKILL.md` (plus optional `references/`, `agents/`, and `scripts/`) that is copied into `~/.agents/skills/`, which the install creates, so skills install even without the pi agent folder. Its description comes from the `SKILL.md` front matter.

```bash
./setup install grill-me             # one skill
./setup install skipper-review       # the skill and the skills it requires
./setup install pi-skills            # every skill
./setup list pi-skills               # status of each skill
./setup update                       # apply repository updates to unedited copies
```

The skill copies follow the same status rules as extensions (see Picker and status above). Installed copies record their version, so a repository update applies only to a copy you have not edited.

### Zsh theme

The `powerlevel10k` item (in `core`) installs Powerlevel10k and a portable, minimal prompt configuration at `~/.p10k.zsh`. It keeps the directory, Git state, active Python/Node/Kubernetes context, command duration, and time visible using foreground colors without background blocks.

Existing `~/.p10k.zsh` files are preserved. Installing the item sets the `ZSH_THEME` line in `~/.zshrc` and adds the config source line if it is missing.

### Included skills

| Skill | Purpose |
|-------|--------|
| `agdr-decide` | Enforce Agent Decision Record workflow for non-trivial decisions |
| `agdr-visualize` | Generate a visual flow diagram and table of all AgDRs |
| `architecture-context` | Generate/update `ARCHITECTURE.md` from code evidence |
| `codebase-cleanup-audit` | Repo-wide cleanup audit for dead code and unused deps |
| `deep-module-reviewer` | Review code for shallow modules (Ousterhout) |
| `frontend-skill` | Visually strong landing pages, apps, and UI |
| `grill-me` | Stress-test a plan or design via relentless questioning |
| `handoff` | Compact the conversation into a handoff document |
| `mo-presentation` | Story-driven, sourced, editable PowerPoint decks: golden-ratio layouts, native charts with callouts, GIFs for change |
| `plain-docs` | Write or rewrite docs readers can act on without guessing; no fluff, no invented facts |
| `ponytail` | Force the laziest solution that actually works |
| `ponytail-audit` | Whole-repo audit for over-engineering |
| `ponytail-review` | Code review focused on over-engineering |
| `pr-description` | Verification-based PR descriptions with risk-scaled evidence and GitHub-hosted visuals |
| `pr-review-guide` | Reviewer guide for long or hard-to-review PRs |
| `pr-splitter` | Split oversized PRs into smaller scoped PRs |
| `review-html` | Offline HTML review with linked code, comments, diagrams, and suggested changes |
| `review-story` | Concise narrative walkthrough of PR changes |
| `science-pr-review` | Stage 0-5 science-model lifecycle gate; used by skipper-review on science PRs |
| `security-best-practices` | Language/framework security best-practice reviews |
| `show-me` | Explain a topic visually with diagrams, code sketches, and small HTML artifacts |
| `simplify` | Review recent changes for reuse, quality, efficiency |
| `skipper-audit` | Evidence-based health audit of a repo or subsystem |
| `skipper-implement` | Smallest safe change for Python, Airflow, geospatial, Terraform, k8s, CI/CD |
| `skipper-review` | Review a PR, diff, branch, or commit for correctness, safety, and complexity |
| `skipper-review-deep` | Line-by-line deep review, building on skipper-review |
| `skipper-teach` | One focused offline HTML lesson on a data or platform engineering topic |
| `skipper-test-coverage` | Behavior-level test coverage assessment with ranked gaps |
| `unit-test-aaa` | Write pytest tests in Arrange-Act-Assert pattern |
| `unslop` | Cut AI tells from any writing |

## Pi Extensions

Extensions are copied into `~/.pi/agent/extensions/`. The `/commit` and `/pr` prompt templates from `pi-extensions/prompts/` are copied into `~/.pi/agent/prompts/`. The `pi-web-access` package is installed through `pi` at the version pinned in the catalog; when `pi list` already shows that source, it is reported as up to date and not reinstalled. Pinned versions are deliberate; bump them on purpose.

```bash
./setup install pi-extensions            # every extension, both prompts, and pi-web-access
./setup install codex-accounts           # one extension
./setup install mini-agents              # also installs pi-web-access
./setup list pi-extensions               # status of each extension
./setup update                           # apply repository updates to unedited copies
./setup install pi-extensions --force    # also replace copies with local edits
```

After installing, run `/reload` in pi or restart it. Without `pi` on the PATH, the package step is skipped with a warning. Extension tests and session-export cleanup stay in the extension folder:

```bash
./pi-extensions/test.sh                    # run every extension's tests (+ type check when tsc is available)
./pi-extensions/prune-sessions.sh          # show sessions/exports older than 90 days
./pi-extensions/prune-sessions.sh --apply  # delete them (sessions can contain secrets)
```

### Included extensions and packages

**Permission Gate**
- modes: `plan`, `default`, `acceptEdits`, `safeMode` (default), `bypassPermissions`
- safe mode stays quiet for normal work and asks only for risky actions (force push, discarding uncommitted changes, deleting outside the project, publishing, destroying infrastructure)
- blocks catastrophic commands and secret paths (`~/.ssh`, `~/.aws`, auth files) in every mode, including through `read`/`grep`
- parses shell commands, so `echo ok; rm -rf ~`, `bash -c`, `$(...)` and `xargs` cannot hide anything
- optional macOS sandbox for bash (`"sandbox": true`)
- `/permissions`, `/permissions-explain <command>`, `/sandbox`; `Ctrl+Shift+P` cycles modes
- config: `~/.pi/agent/permissions.json`; see [its README](pi-extensions/extensions/permission-gate/README.md)

**Ask Questions**
- multi-question UI
- optional recommended answers with `★`
- custom answers and skip support

**Context Usage**
- footer bar colored by what fills the context (system prompt, tools, memory files, skills, messages, tool results): `ctx ███████████░░░░░░░░▒ 33% 91K/272K  ● system ● chat ● output` (system = prompt, tools, memory files, skills; chat = messages; output = tool results)
- yellow past 50%, red past 80%; past 60% it shows the room left before auto-compaction (`compact in 28%`)
- `/context`: Claude Code-style breakdown with a 10×10 grid, tokens per category, memory files, skills, largest tools, and message counts

**Latest Model**
- at session start, and on the first prompt after compaction, moves your selected model to the newest version of its own family on the same provider (`gpt-6.2-sol` → `gpt-6.3-sol`)
- your thinking level is kept; never switches while the agent is running
- Sonnet 5.5 is never selected; undated versions only
- no commands or settings; see `pi-extensions/extensions/latest-model/README.md`

**Codex Accounts**
- `/codex` manages several ChatGPT accounts using the same native sign-in as `/login`
- normal `openai-codex` models rotate accounts on quota exhaustion without replacing core credentials or rewriting startup settings
- account picker marks current, next and default accounts; Tab completes `/codex use`, `default` and `remove`
- session switching and the default for new sessions are separate actions
- `/codex-usage` shows remaining short-window and weekly quota, reset times and stale-data warnings
- compact footer with the selected account, remaining quota and confirmed-ready count
- details in `pi-extensions/extensions/codex-accounts/README.md`

**Web Access**
- installed from the LazyPi stack via `npm:pi-web-access`
- provides `web_search`, `code_search`, `fetch_content`, and `get_search_content`
- upstream package: `nicobailon/pi-web-access`
- optional extras for richer video support: `ffmpeg`, `yt-dlp`

**Exit Command**
- `/exit` alias for `/quit`

**Share Local**
- `/share-local` exports the current session to HTML
- opens locally using a supported browser or OS opener when available
- supports `--path` and `--copy`

**Diff Review**
- `/diff-review` reviews the current working tree diff in-TUI
- `/diff-review --cached` reviews staged changes
- `/diff-review main...HEAD` reviews a custom git diff range
- `/diff-review-theme` switches to the bundled GitHub-like theme

**Diff Review Web**
- `/diff-review-web` opens the current working tree diff in a browser
- inline per-line comments, then **End review** loads notes back into pi
- `/diff-review-web --cached` reviews staged changes
- `/diff-review-web main...HEAD` reviews a custom diff range
- `/diff-review-web-stop` stops the localhost review server

**Mistral Vibe** (`mistral-vibe` for Pi, `mistral-vibe-roam` for Pi Roam; needs a signed-in Mistral Vibe with `vibe-acp`, which the installer does not set up)
- Mistral Vibe models in Pi (`mistral-vibe` provider) and in Pi Roam (`local.mistralvibe` plugin) through the local `vibe-acp`
- a warm, configured Vibe session is ready before the first message, so the first turn takes about 0.5 s instead of 4 to 12 s
- messages you send while Vibe works reach it at its next step instead of being lost
- every Vibe action runs as a Pi or Roam tool call; see `pi-extensions/extensions/mistral-vibe/README.md` and `BENCHMARK.md`

**Mini Agents**
- `/mini-agents <name>: <purpose>` starts a named background agent; the main model can create and manage the same agents with `mini_agents`
- live agents appear in a widget above the editor with state, model, thinking, time, tokens, and cost, and it clears once they finish; `/mini-agents` or `Ctrl+\` opens a dashboard with the same controls as `list`, `peek`, `message`, `reply`, and `stop`
- completed agents retain their conversation for follow-up messages
- the model tool starts up to six agents in one call and `wait`s for them; each result is a short answer with a confidence (the full report stays on disk); a routed read-only agent that fails or reports low confidence is retried once on a stronger model
- read-only by default; `--write` adds the parent's callable tools with live permission checks in the shared checkout
- `--web` adds pi-web-access; `--pr` pins a committed PR snapshot through authenticated `gh`
- `--context` includes the parent conversation; `config model` saves one model default, or `auto (by purpose)`
- presets (`--preset review|research|explore|tests`, or your own in `mini-agents-models.json`) fill in defaults for an agent; per-agent `limits` on cost, output tokens or minutes stop a run gracefully and keep its answer. Output-token caps require an enabled global token limit; off ignores preset and per-call token caps
- without a saved or explicit model, each agent gets a model and thinking level from its purpose (`/mini-agents config` sets the model, routing, budget, thinking, blocked models and limits in one panel; Sonnet 5.5 is always blocked)
- your enabled skills drive the work; results and questions appear in the chat
- see `pi-extensions/extensions/mini-agents/README.md`

## CI

`.github/workflows/ci.yml` runs on pull requests and on pushes to `main`. Each job runs only when its paths change (`dorny/paths-filter`). No secrets, no model calls: the extension tests use a fake model server.

| Job | Runner | Checks |
|-----|--------|--------|
| `shell` | Ubuntu | `bash -n` and shellcheck (`-x`) on `setup`, `lib/`, and every tracked `*.sh` |
| `installer` | macOS | `scripts/check-installer-dry-run.sh` runs help, list, and a dry run of every category and item in temporary folders. Shimmed brew, curl, sudo, chsh, git, npm, node, pi, pi-roam and similar commands fail if called, so only read-only probes run. Both installer checks put only their fakes and the system folders on `PATH`, point `HOMEBREW_PREFIX` and `PI_ROAM_APP` at empty folders, and fail at once if brew, npm, node, pi or pi-roam resolves outside the sandbox, so no real tool from `/opt/homebrew/bin` or nvm can run. `scripts/check-picker.sh` drives the picker with scripted keys (arrow keys as CSI and SS3 escape sequences, Space, Tab, numbers, the `/` filter) and, when `python3` is there, in a pseudo-terminal to check key timing (a lone Esc), that echo and line mode are off while it runs, and that the terminal is put back after a plan, Ctrl-C, TERM, Ctrl-Z (and set up again on `fg`), and a fatal error, and that a hang-up ends the picker. `scripts/check-installer-real-run.sh` runs real installs in temporary folders: an offline Homebrew download must fail without touching `.zprofile`, a skill installs with no pi agent folder, a re-run reports up to date, retired auto-mode is removed, the replaced pi-vibe-acp package and `mistral-vibe-models` Roam source are removed only once their replacement is installed (fake `pi remove` and `pi-roam plugin remove`; a dry run, a failed removal, and a stopped Pi Roam change nothing), and junk files never count. Both scripts also run the fixture items in `scripts/fixtures/installer/` from a sandbox copy of `setup` and `lib/`: npm dependencies (fake npm), a `git:` pi package (fake pi), a pi that is not at its pin, an install made before the junk rule, an interrupted npm run, and Pi Roam plugins through install, update, kept local edits, several running Pis, the hints, and the CLI inside an app under a path with spaces (fake pi-roam). Last, dry runs of the `pi-extensions` and `pi-skills` installs |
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

## After Setup

```bash
/reload           # Apply pi extension and skill changes
source ~/.zprofile
source ~/.zshrc
```
