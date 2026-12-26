# toolkits

`./setup` sets up a new Mac for development and installs the [Pi](https://pi.dev) coding agent with the extensions, skills and Pi Roam plugins kept in this repository. Every item it can install is one row in [`lib/catalog.tsv`](lib/catalog.tsv).

![The ./setup picker: tick the Pi extensions group, pick two skills inside the Pi skills group, filter for "review", then see the plan of a dry run](docs/media/picker.gif)

## Quick start

Clone this repository, then run:

```bash
cd toolkits
./setup
```

`./setup` opens the picker. Space ticks a group or an item and `/` filters the list. With something ticked, Enter shows the plan and asks before anything changes. Add `--dry-run` to see the plan without installing anything.

You can also name what you want:

```bash
./setup install zed                       # one item
./setup install pi-extensions             # a whole category
./setup install all                       # everything
./setup install pi-extensions --dry-run   # show what would change; change nothing
./setup list                              # every item and its status
./setup update                            # update installed Pi items whose repository copy changed
```

Selecting an item also selects what it needs: `mini-agents` brings `pi-web-access`, and every Pi extension, prompt and package brings `pi`, which brings `node`. A second run of the same command reports `already set up` or `up to date` and changes nothing. If you edit an installed Pi item, `./setup update` keeps your copy until you pass `--force`.

## What it installs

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
| `pi-skills` | agdr-decide, agdr-visualize, architecture-context, codebase-cleanup-audit, deep-module-reviewer, frontend-skill, grill-me, handoff, presentation, plain-docs, ponytail, ponytail-audit, ponytail-review, pr-description, pr-review-guide, pr-splitter, review-html, review-story, science-pr-review, security-best-practices, show-me, simplify, skipper-audit, skipper-core, skipper-implement, skipper-review, skipper-review-deep, skipper-teach, skipper-test-coverage, unit-test-aaa, unslop |

`./setup list <category>` shows where each item stands. Here, one extension has a newer copy in the repository (the picture is from when `mistral-vibe` was still copied from here; it is a pinned package now):

![./setup list pi-extensions: thirteen items up to date or installed, and mistral-vibe with an update available](docs/media/setup-list.png)

## Pi extensions

Some of the extensions:

- **Mistral Vibe** (`mistral-vibe`, plus `mistral-vibe-roam` for Pi Roam) runs Mistral's models in Pi through Vibe's local `vibe-acp`. A prewarmed session starts answering the first message in about half a second, a message you type while Vibe works reaches it, and every file read, edit and command goes through Pi's own tools. On the [benchmark](https://github.com/Mohammed-Ashour/pi-mistral-vibe/blob/v0.1.0/BENCHMARK.md#against-plain-vibe) it matches plain `vibe` on speed with half the input tokens. It lives in its own repository, [pi-mistral-vibe](https://github.com/Mohammed-Ashour/pi-mistral-vibe), and `./setup` installs a pinned version.
- **Permission Gate** asks only before risky commands, such as a force push or deleting files outside the project, and blocks catastrophic ones in every mode.
- **Mini Agents** starts named background agents that you or the model can watch, message and stop.
- **Context Usage** puts a bar in the footer that shows what fills the context window; `/context` breaks it down.
- **Diff Review Web** opens a git diff in the browser, and your line comments come back into Pi.

[docs/pi.md](docs/pi.md) describes every extension, prompt template and skill.

## Documentation

- [docs/installer.md](docs/installer.md): all commands and options, the picker's keys, what each status means, how requirements and failures are handled, Pi Roam plugins, and the CI checks.
- [docs/pi.md](docs/pi.md): every Pi extension, prompt template and skill.
- [ARCHITECTURE.md](ARCHITECTURE.md): how `./setup` is put together.

## After setup

```bash
/reload            # in Pi: load new or updated extensions and skills
source ~/.zprofile
source ~/.zshrc
```
