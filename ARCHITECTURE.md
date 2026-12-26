# Fresh macOS setup architecture

## Purpose

Install a macOS development environment and distribute Pi skills and extensions from this repository.

## Scope and Assumptions

This document covers the installer boundaries, the Codex accounts subsystem, and mini-agents. It does not audit every bundled extension. Codex integration is tested with Pi 1.7.0 (the CI pin) on Node 22. The entry points are Bash scripts and Pi extension factories.

## System Overview

`./setup` is the only installer. It resolves names against the catalog in `lib/catalog.tsv`, plans each selected item (already set up, install, update, keep local edits), confirms when interactive, and runs it. Each item's kind is a row of `lib/kinds.tsv`, which puts it in one of four families: machine items (installed or missing), copied items (hashed, local edits kept), pi packages, and Pi Roam plugin sources. `lib/pi-items.sh` copies pi extensions, skills, prompt templates, and Pi Roam plugins into their folders and records a hash per item in each folder's `.fresh-start-state` so local edits are never overwritten. Pi later loads an extension's `index.ts`. The Codex extension overrides the native `openai-codex` provider while keeping its OAuth flow and model catalog.

## Architecture Diagram

```mermaid
flowchart TD
    Setup[./setup] --> Catalog[lib/catalog.tsv]
    Catalog --> Kinds[lib/kinds.tsv: kind to family, target, flags]
    Setup --> System[lib/system-items.sh: brew, config, special items]
    Setup --> Pi[lib/pi-items.sh: copy tracking, pi packages, Roam sources]
    Pi --> Installed[Installed extension directory]
    Installed --> Index[codex-accounts/index.ts]
    Index --> UI[ui.ts: dialogs, commands, formatting]
    Index --> Rotation[rotation.ts: bounded request failover]
    Index --> Accounts[accounts.ts: account lifecycle]
    Rotation --> Accounts
    Accounts --> Native[Pi ModelRuntime and native OAuth]
    Native --> Auth[auth.json: credentials]
    Accounts --> Store[store.ts: metadata and credential discovery]
    Index --> Usage[usage.ts: quota endpoint and headers]
    Rotation --> Usage
    UI --> Usage
    Store --> Metadata[codex-accounts.json: no tokens]
```

## Runtime Entry Points

- `setup`: the entry point. Argument parsing, the picker, planning, confirmation, execution, and the summary. Exit status 0, 1 (an item failed), or 2 (usage).
- `lib/catalog.tsv`: every installable item, one row each (name, category, kind, probe, source, requires, description). Pi extension and prompt descriptions live here; skill descriptions come from `SKILL.md`.
- `lib/kinds.tsv`: every kind, one row each (kind, family, target, name, flags, notify). See "Adding a kind" below.
- `lib/catalog.sh`: loads the kinds and the catalog, resolves item and category names with requirements, suggests close names for typos. A machine item that is already installed does not select its requirements.
- `lib/system-items.sh`: the machine family. `kind_<kind>_installed` and `kind_<kind>_install` per machine kind (formula, cask, config, special-function), the special-function items (Homebrew, Zsh, Oh My Zsh, Powerlevel10k, fzf, Ghostty keybindings, pi), and the shared dry-run helpers.
- `lib/pi-items.sh`: the copy, package, and source families. Copy tracking for pi extensions, skills, prompts, and Pi Roam plugins (one implementation, with the junk-file rule and the npm dependency step), the retired-extension and legacy-file migrations (run once per run when the plan has an item whose kind notifies `pi`, so not for a Roam-only plan), pinned pi packages, and `roam_apply`. Replaced third-party plugins are list-driven too: `RETIRED_PI_PACKAGES` (replacement, label, sources) and `RETIRED_ROAM_SOURCES` (replacement, folder, plugin). After the plan ran, `retire_pi_packages` (when the plan has a `pi` item) runs `pi remove` for each `pi list` source that matches, with or without an `@ref`, and `retire_roam_sources` (when the plan has a `roam` item) reads `pi-roam plugin sources --json --pi <name>` of each running Pi and runs `pi-roam plugin remove <source> --pi <name>` for a source that provides the listed plugin (by folder name only when Roam reports no plugins). A source that provides other plugins too is kept with a warning. Both act only when the plan has the replacement and it is installed (planned is enough in a dry run), never delete the source folder, and only warn when a removal fails. A future replacement is one line in either list.
- `lib/installer-ui.sh`: output rows, confirmations, and the zero-dependency arrow-key picker: a groups screen (one line per category), a group screen (its items), and a `/` filter over every item. Lists scroll to keep the cursor in view and are sized with `stty size`. Keys are read one byte at a time with `read -rsn1` (macOS `/bin/bash` 3.2, so no fractional timeouts: the byte after an Esc is read by `dd` with a 0.1 s terminal timeout to tell a lone Esc from an arrow key). On a terminal it turns off echo and line mode and uses the alternate screen, and traps INT, QUIT (Ctrl-\\), TERM, and EXIT to put the terminal back, TSTP and CONT to put it back while Ctrl-Z has the picker stopped and set it up again on `fg`. Error messages written while the picker is up go to a temp file and are printed once the main screen is back. Bash 3.2's `read -t` returns 1 both on a timeout and at the end of input, so three empty reads in a row that took no time count as a terminal that hung up. Without a terminal it reads keys from stdin unchanged, which is how `scripts/check-picker.sh` drives it; that script also runs it in a pseudo-terminal when `python3` is there (lone Esc timing, terminal mode, Ctrl-C, TERM, Ctrl-Z and `fg`, a fatal error, a hang-up). `fzf --multi` is an optional extra (`f`), never required.
- `pi-extensions/extensions/codex-accounts/index.ts`: asynchronous Pi extension factory, `/codex` and `/codex-usage`, session lifecycle events.
- `pi-extensions/extensions/codex-accounts/tests/`: Node test runner fixtures. Network responses and OAuth approval are fake; credentials use temporary directories.

## Architectural Layers

- `setup` depends on the four `lib/` modules. The modules depend on `lib/installer-ui.sh` for output and selection, and only `lib/pi-items.sh` writes pi folders and state files.
- `index.ts` registers the provider and coordinates commands, quota polling, lifecycle cleanup and recovery of account-specific model selections. Recovery refreshes the native auth availability snapshot and moves the selection to `openai-codex` without changing the model ID.
- `accounts.ts` depends on Pi's public credential runtime and native provider. It owns account archiving, removal, defaults and one-time repair.
- `rotation.ts` depends on `accounts.ts` and quota parsing. It wraps native event streams without changing the selected model or transcript.
- `store.ts` reads credentials, discovers account identities and writes metadata only. It imports Pi credential types but does not own OAuth.
- `usage.ts` parses quotas, calculates availability and fetches the usage endpoint. It depends on store types.
- `ui.ts` formats picker rows, footer text, reports and command completions. It depends on store types and quota calculations, not network or credential writes.

### Background mini-agents

`pi-extensions/extensions/mini-agents/index.ts` registers one `/mini-agents` command and one model-only `mini_agents` management tool. Both create the same session-local agent records with stable IDs, names, purposes, capability options, state, questions, and report paths. There are no reviewer, researcher, or implementer types. Roles are instructions and presets, with read-only defaults, optional parent tools, web access, pinned PR snapshots, model selection, and conversation context. Enabled skills are captured from the parent command or pre-run event; children discover repository instructions through Pi's resource loader.
Presets and limits live in `pi-extensions/extensions/mini-agents/presets.ts`, a pure module: built-in and user presets resolve beneath explicit call fields, and enabled global limits are ceilings (the smallest defined value per field wins). Output-token caps require an enabled global output-token limit; when that setting is off or unset, preset and call token caps are ignored for new starts. Cost and minute caps remain independently available in presets and calls. Cost, output-token and minute limits stop a run gracefully through its normal abort path; the run keeps its answer and ends done only when that answer finished normally.

Each agent captures its launch cwd, branch and commit. Resource discovery, tool paths and GitHub resolution use the launch directory, including after queued startup. Writable children reject parent executors from another directory. Optional PR snapshots and fixed authenticated GitHub reads remain in `pi-extensions/extensions/mini-agents/github.ts`. Snapshot source reads are pinned; comments, reviews, thread status, checks and Actions evidence are live and paginated. Optional web access loads installed pi-web-access. These fixed read-only helpers execute locally in the child.

Read-only children expose explicit file/evidence tools and a cancellable `ask_user`. Writable children additionally proxy the parent's callable tools through `ExtensionToolContext.executeTool`, retaining live validation, permission checks and result hooks. An optional tool-name allowlist limits these proxies. Hidden/model-only tools are excluded, including the management tool, so children cannot recursively delegate through it. Writable children inherit the parent's effective system instructions and settings. Missing executors fail closed. Tool restrictions are not an OS sandbox.

The model tool starts batches after validating every entry, and `wait` resolves from the same settle path that ends each run, so no polling is needed. Each child ends with a `Confidence:` line. A routed read-only run that fails or reports low confidence gets one retry on the next tier, and the parent sees only a bounded answer.

Model-created agents capture the checked executor directly from the management call. Manual writable starts require confirmation and obtain it through a queued call to that same tool using a one-use token. Pending startup is visible, cancellable and expires after one minute. Only one writer can be active, including queued startup and question waiting. All writers share the checkout with the parent, without isolation, branch locking or rollback.

Agents without an explicit or saved model are routed by purpose. `models.ts` is pure (no Pi imports): version parsing, legacy filtering, the always-on Sonnet 5.5 block, deny globs, free-tier skipping, capability ranking, the purpose classifier and `pickModel`. `index.ts` calls `pickModel` from `start()` with the registry's available models and the parent model. Any error or no pick falls back to the parent model, so a start never fails because of routing. Settings (`routing`, `deny`, `budget`, `includeFree`, `thinking`) live in `mini-agents-models.json` beside the saved model. Malformed values fall back to defaults. A malformed file is never overwritten.

Active agents share an above-editor progress widget. Peek uses a non-focus-taking panel or an explicit scrollable overlay, including for completed agents. Both user commands and model tool actions can list, inspect, message and stop agents. Messages answer pending questions, queue behind current work, or resume a completed conversation. Completed child sessions remain in memory until stopped or parent shutdown; failed/stopped children cannot resume. Reports and bounded logs persist per agent. Results and questions enter the parent conversation without triggering a model turn. Every execution has a 30-minute timeout including question waiting. Shutdown closes children and pending questions, invalidates startup tokens, clears UI/timers and suppresses cross-session messages. Live records are not restored after reload.

### Latest model

`pi-extensions/extensions/latest-model/index.ts` is a single file with no commands, config or footer. On `session_start` (after a no-network registry refresh) and on the first idle `input` after `session_compact`, it looks for an undated model of the selected model's family on the same provider whose inputs cover the current model's. If one is newer, it switches with `pi.setModel`, restores the thinking level Pi resets on that call, and notifies. It never switches while the agent is running and never selects Sonnet 5.5. It keeps a small local copy of the version helpers and does not import mini-agents.

### Item kinds and families

`setup` never branches on a kind. It calls `<family>_state` and `<family>_run` for the item's family (`C_FAMILY`, resolved from `lib/kinds.tsv` when the catalog loads), and plans by family: machine and package items are installed or not, copied items follow their hash state, sources are installed, missing, or at another ref, and `update` covers copied items and sources.

The copy family works the same for every copy kind. The kind row only says where the copy goes (`target`, a function in `lib/pi-items.sh`), what it is called there (`name`: the source path's last part, or the catalog name), its `flags` (`pi-dir`: needs the pi agent folder or pi; `private`: create a missing target folder with mode 0700), and what a change asks for after the run (`notify`: `pi` prints the `/reload` hint, `roam` runs `roam_apply`). A copy is staged in a hidden `.staging` folder next to the target folder. Junk files (`.DS_Store`, `__pycache__`, `node_modules`, `*.pyc` and similar) are left out of the copy and the hash. npm dependencies are installed in the staged copy when its `package.json` lists any. Then the staged copy replaces the installed one with two renames on the same filesystem. While that runs, an INT or TERM trap (`pi_staging_cleanup`) removes the staged copy and puts the old copy back if the new one is not in place yet.

`pi_state` compares the installed copy with the hash recorded in `.fresh-start-state`. Installs from before the junk rule recorded a hash that included the checkout's junk, so when the recorded hash does not match, `pi_state` also tries that older hash (`HASH_WITH_JUNK=true`). A match counts as unedited, and the next install or update records the new hash.

A machine kind may also define `kind_<kind>_outdated`. An installed item it reports is planned as an update. The special-function kind passes this on to `special_<name>_outdated`; `pi` uses it to compare `pi --version` with its pin.

#### Adding a kind

1. Add a row to `lib/kinds.tsv`.
2. For a copy kind, add its target function to `lib/pi-items.sh` if none fits. For a machine kind, add `kind_<kind>_installed` and `kind_<kind>_install` to `lib/system-items.sh`. A new family also needs `<family>_state` and `<family>_run` in `setup` and its planning rule in `item_plan`.
3. Add kind-specific source checks to `scripts/check-repo.mjs` if the kind has any. It reads the kinds from `lib/kinds.tsv` and checks that the functions above exist.
4. Add catalog rows. A new category also needs a label and summary in `lib/catalog.sh` and a README category row. A new skill, extension or prompt also gets an entry in `docs/pi.md`, which describes each one; `scripts/check-repo.sh` only checks the README rows.
5. Cover it with a fixture in `scripts/fixtures/installer/` and the two installer checks.

### Pi Roam plugins

No catalog row uses the `pi-roam-plugin` kind at the moment; the installer checks cover it with fixtures. It copies a repository folder to `${PI_ROAM_PLUGINS_DIR:-~/.config/pi/plugins}/<catalog name>`, the family plugin folder every Pi on the machine loads. It stages in `~/.config/pi/.staging`, outside the plugin folder. It writes nothing that Pi Roam owns: no `pi.json` sources and no `plugin-sources` links. After the plan, `roam_apply` runs once when a plugin changed. It finds the CLI through `PI_ROAM_BIN`, then `pi-roam` on `PATH`, then the Node runtime and `pi-roam.js` inside the app at `PI_ROAM_APP` (default `/Applications/Pi Roam.app`). It reads `pi-roam list --json` (`{"v":1,"pis":[{"name","state",...}]}`) and runs `pi-roam apply --pi <name>` for each running Pi, because every Pi loads the family folder. A stopped Pi loads the change at its start; other states get a warning. A CLI without `list` falls back to the default Pi's `pi-roam status`, which prints `not running` and exits 1 when it is stopped. A failed apply is a warning, not a failed item, because the copy itself succeeded.

### Pi Roam plugin sources

The `pi-roam-source` kind (family `source`) installs a plugin repository through the CLI that `pi_roam_command` finds. `roam_source_state` reads `pi-roam plugin sources --json --pi <name>` of each running Pi and compares the label (`git:host/owner/repo@ref`) with the catalog source; the `source` field is the key, without the ref. `roam_source_run` installs with `plugin install <source> --yes --pi <name>` and reads the sources again to decide whether it worked, because the exit status also covers unrelated plugins. Three rules of Pi Roam (checked against 1.12) shape it:

- `plugin install` exits 0 and changes nothing for a repository listed at any ref, and `plugin update` skips pinned sources. A new pin is therefore `plugin remove`, then `plugin install`, with the earlier label put back on a failure.
- A source is refused while another folder claims its plugin name, judged by the last applied discovery. So the old copied folder cannot wait for the install to succeed: it is moved to `~/.config/pi/.staging`, `pi-roam apply` runs, and the source is installed. The copy is deleted when every running Pi has the source. Otherwise all of them go back and the copy returns. After an interrupt, `pi_staging_cleanup` puts the folder back only while no Pi has the source yet; once one has it, the folder stays in `.staging` so the two never load together, and the next run cleans up.
- Only a running Pi installs a source. Without one the state is `unchecked` and the item is skipped.

`RETIRED_COPIES` (replacement, target folder function, name) lists folders that this repository used to copy and now installs from elsewhere. `retire_copies` runs after the plan and removes such a folder and its state line when its replacement is installed. An edited copy makes the replacement's state `changed`, so it is planned like any item with local changes: kept without `--force`.

### Mistral Vibe

The plugin lives in [pi-mistral-vibe](https://github.com/Mohammed-Ashour/pi-mistral-vibe), one repository with a Pi extension (provider `mistral-vibe`) and a Pi Roam plugin (`local.mistralvibe`) over one engine; its README describes the design. The catalog pins it twice, and both rows must move together: `mistral-vibe` (`pi-package`) and `mistral-vibe-roam` (`pi-roam-source`).

## External Integrations

- Pi's mapped `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` entry points provide provider registration, ModelRuntime, OAuth and event streams.
- The native OpenAI OAuth implementation owns browser/device sign-in and refresh.
- Native Codex streaming owns SSE/WebSocket transport and transcript conversion.
- `https://chatgpt.com/backend-api/wham/usage` supplies remaining quota inputs and reset timestamps. Access requires the selected account's refreshed token and account ID.

## Core Data Flow (Current)

1. Loading discovers existing credentials and metadata. A one-time repair restores a missing core credential through Pi's locked operations. It does not replace a valid core credential or rewrite settings. Session startup, reload and model selection repair known account-specific model selections. An input handler also repairs them after native login, before Pi's auth preflight. Virtual alias registration alone cannot guarantee that an old physical model object is replaced.
2. `/login` and `/codex add` use the same native OAuth method. A different previous account moves into a private credential slot before Pi replaces the core login. If archiving fails after approval, a retry/cancel dialog retains the pending credential in memory. Retrying reuses that approval and re-reads the previous credential; cancellation does not replace the previous core login. The newly signed-in account remains in `openai-codex` after successful persistence.
3. A request selects the session preference, current account or default, skipping known exhaustion in either quota window. Unknown quota remains eligible but is not counted as confirmed ready.
4. Native OAuth refresh runs through Pi's credential store lock. The stream wrapper supplies the chosen account token while preserving model, transcript and callbacks.
5. A proven quota error before content tries another account. Partial text, thinking, tool calls, authentication errors, cancellation and generic throttling do not trigger account replay. Normal transient retries stay native.
6. Header snapshots and bounded usage polling update metadata. TUI polling covers all accounts. Session replacement aborts the previous lifecycle so old dialogs and reports cannot affect the new session. Shutdown also aborts extension-initiated sign-in and clears the timer.

## Module Ownership Boundaries

Pi owns `auth.json` writes, locking and OAuth refresh. The extension owns `codex-accounts.json`, with a separate metadata-only lock and restrictive file permissions. The native core slot remains usable when the extension is disabled. Archived providers belong to the helper runtime and never register another OAuth login in the main runtime. Only upgraded installations retain legacy virtual aliases.

Setting a default changes future sessions. Switching changes this session and selects a normal Codex model when needed. UI notifications and quota display failures must not abort native requests. Recovery contains storage/registry failures and warns once per session so startup still arms quota polling. Native request callback failures remain visible to callers. Archiving is a credential-preservation requirement, not optional metadata; failures require retry or cancellation rather than silent account replacement.

## Architecture Change Protocol

Document changes to provider identity, credential ownership or failover semantics in this architecture document. Keep native credential operations separate from metadata writes. Run the offline suite before installation and verify that normal Codex auth still works without the extension. Installer overwrite rules remain independent of authentication behavior.

## Future Clarifications

- Live browser/device approval, terminal rendering and WebSocket failover still require interactive verification.
- Concurrent login/logout across Pi processes spans separate native transactions and is unsupported. A revoked core token can fail native authentication before routing; reauthentication is required.
- Pi 1.1.0 lists keyless virtual providers as API-key placeholders. Legacy aliases provide no login method; use the native Codex OAuth entry or `/codex`.
- A process crash can leave the metadata lock directory behind. Remove it only after checking no Pi process is using it. This lock never protects native credentials.
- Model availability varies by ChatGPT plan. Unsupported models report the backend error rather than silently changing the chosen model.
