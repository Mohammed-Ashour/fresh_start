# Pi extensions, prompts and skills

What this repository installs into Pi. Install any of it with `./setup install <name>`; the [installer reference](installer.md) explains statuses, updates and `--force`.

## Pi skills

Each skill is a folder with a `SKILL.md` (plus optional `references/`, `agents/`, and `scripts/`) that is copied into `~/.agents/skills/`, which the install creates, so skills install even without the pi agent folder. Its description comes from the `SKILL.md` front matter.

```bash
./setup install grill-me             # one skill
./setup install skipper-review       # the skill and the skills it requires
./setup install pi-skills            # every skill
./setup list pi-skills               # status of each skill
./setup update                       # apply repository updates to unedited copies
```

The skill copies follow the same status rules as extensions (see [Picker and status](installer.md#picker-and-status)). Installed copies record their version, so a repository update applies only to a copy you have not edited.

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
| `presentation` | Story-driven, sourced, editable PowerPoint decks: golden-ratio layouts, native charts with callouts, GIFs for change |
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

## Pi extensions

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
- config: `~/.pi/agent/permissions.json`; see [its README](../pi-extensions/extensions/permission-gate/README.md)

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
- every Vibe action runs as a Pi or Roam tool call; see [pi-mistral-vibe](https://github.com/Mohammed-Ashour/pi-mistral-vibe), its own repository, which both items install at a pinned tag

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
