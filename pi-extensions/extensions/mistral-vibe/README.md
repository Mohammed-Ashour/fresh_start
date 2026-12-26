# mistral-vibe

Mistral Vibe's models in [Pi](https://pi.dev) and Pi Roam, through the local `vibe-acp`. The plugin keeps a Vibe session warm, so the first reply starts in about half a second. A message you type while Vibe works reaches it. Every file read, edit and command Vibe runs is a Pi tool call, with Pi's approvals and rendering.

![Pi with a Mistral Vibe model: it reads stats.py and test_stats.py, fixes median, runs the tests, then adds the docstring asked for in a message typed while it worked](../../../docs/media/vibe-in-pi.gif)

## Quick start

Sign in to Mistral Vibe once by running `vibe`, and make sure `vibe-acp` is on `PATH` or in `~/.local/bin`. Then, from the repository root:

```bash
./setup install mistral-vibe        # Pi
./setup install mistral-vibe-roam   # Pi Roam
```

In Pi, run `/reload` and pick a `mistral-vibe` model with `/model`. [Install details](#install-details) covers installing by hand and replacing pi-vibe-acp.

## Speed

Against plain `vibe -p` on the same model and five edit tasks, three runs each:

![Bar charts: seconds per task 11.6 to 12.5 for plain vibe over two benchmark rounds, 20.1 for the plugin before, 12.2 now; tool calls 6.5 to 7.1, 11.6, 6.3; input tokens 65k to 66k, 61k, 30k](../../../docs/media/benchmark.svg)

The plugin used to be the slow one. Vibe shows an MCP server's tools to the model only after a tool search, so the model guessed tool names, tried its own blocked tools, and searched two or three times before its first real call. Each session now starts with the exact call form and a signature for each Pi tool, as many as fit an 8,000-character budget (past it, a tool gets its name and summary). Input tokens are lower than plain Vibe's because the plugin uses Vibe's minimal system prompt and the model takes fewer steps. [BENCHMARK.md](BENCHMARK.md) has the method, the start-up timings and the raw numbers.

## Architecture

```mermaid
flowchart LR
  host["Pi or Pi Roam"] -- "ACP over stdio" --> vibe["vibe-acp, which calls Mistral's API"]
  vibe -- "tools.mcp_pi.read, edit, bash, ..." --> bridge["MCP bridge in the plugin, local HTTP"]
  bridge -- "host tool call, with the host's approvals" --> host
```

- **Pi**: `index.ts`, provider `mistral-vibe` (it does not clash with pi-vibe-acp's `vibe`).
- **Pi Roam**: `roam/`, plugin `local.mistralvibe`, shown as **Mistral Vibe (fast ACP)**.
- **Shared engine**: `core/`, no dependencies. Both hosts import it.

Vibe's own tools are off, so nothing runs outside the host's view. [Security](#security) explains how that is enforced.

## What it fixes

| Problem | What this plugin does |
| --- | --- |
| A message typed while Vibe works is lost | Steering that arrives after tool results is added to the tool result Vibe is waiting for, so it sees it at its next step. Anything that cannot go there is sent as a follow-up prompt in the same turn. Delivery is tracked, so nothing is sent twice. |
| The first turn waits 2.5 to 10 s for Vibe to start | A process with a session already set to your model and thinking level is started at session start (Pi) or when a conversation picks a Vibe model (Roam). A spare process is kept for the next conversation. |
| A pause of over a minute costs a restart | Idle processes are stopped after 15 minutes, not 60 s. The next turn resumes the same Vibe session (`session/resume`), with no replay. |
| Account checks on every turn | One background check per process. |
| A fixed 120 ms wait on every tool call | Sibling tool calls are collected with `setImmediate` and at most 20 ms. |
| Replays on cancel, tool changes and edits | Cancel keeps the session. Tool changes are announced in the next prompt. An edit at the latest message forks the Vibe session (`session/fork`). A replay is the last resort and is structured, not a text dump. |
| The model hunts for the host's tools (Vibe 3.2.9 lists MCP tools only after a tool search): it tried `read`, `pi_read` and its refused builtins, then searched 2 to 3 times, about 5 wasted calls and 8 s per task | Every session starts with the exact `run_typescript` call form (`tools.mcp_pi.<name>(…)`) and a compact signature for each host tool, so its first call is a real one. See [BENCHMARK.md](BENCHMARK.md#against-plain-vibe). |
| 6.1k fixed input tokens per call | Vibe's minimal system prompt profile: about 4.3k. |
| Images dropped | Sent as ACP image content when Vibe supports it. |
| Thinking level rounded up (`medium` became `high`) | Rounded down to the nearest level the model has. |
| Model list needs a Vibe start | Read from Vibe's own model catalog cache, then refreshed in the background and cached for 24 h. |
| System prompt changes ignored | Pi's mid-conversation prompt updates (model switch, tools, skills, context files) reach Vibe as `<system_update>` with the next prompt or tool result. |
| Esc waits for Vibe | Esc returns at once, also during start-up (the starting process becomes the spare). A cancel Vibe does not confirm within 3 s replaces the process and resumes the session, so two prompts never overlap. |
| Summaries keep processes alive | Pi's compaction and branch summaries (one-off calls) give their process back as soon as they end. |
| Restarts replay the conversation | Pi stores the Vibe session id in a small custom session entry; after a restart, `/reload` or `/resume` the next turn resumes that session. |

## Install details

Needs Mistral Vibe signed in (run `vibe` once) and `vibe-acp` on `PATH`, in `~/.local/bin`, or at `VIBE_ACP_BIN`.

With the repository installer (from the repository root):

```bash
./setup install mistral-vibe            # Pi: copies this folder to ~/.pi/agent/extensions/mistral-vibe
./setup install mistral-vibe-roam       # Pi Roam: copies this folder to ~/.config/pi/plugins/mistral-vibe-roam,
                                        # then runs pi-roam apply for every running Pi
./setup update                          # later: apply repository changes to unedited copies
```

Pi Roam loads `~/.config/pi/plugins` itself, so the installer needs no `pi-roam plugin install`. Do not also add this folder as a plugin source by hand: Roam would then see `local.mistralvibe` twice.

By hand instead, Pi:

```bash
cp -R pi-extensions/extensions/mistral-vibe ~/.pi/agent/extensions/
# then /reload in pi and pick a mistral-vibe model with /model
```

Pi Roam (the app's CLI is inside the app bundle):

```bash
mkdir -p ~/.local/share/pi-roam-sources
rsync -a --delete --exclude node_modules pi-extensions/extensions/mistral-vibe/ ~/.local/share/pi-roam-sources/mistral-vibe/
ROAM="/Applications/Pi Roam.app/Contents/Resources/runtime"
"$ROAM/node/bin/node" "$ROAM/pi-roam/node_modules/@earendil-works/pi-roam/dist/pi-roam.js" \
  plugin install ~/.local/share/pi-roam-sources/mistral-vibe --yes
```

Installing from a copy keeps anything Roam adds to the source folder out of this repository. To update later, rsync again and run `pi-roam plugin update ~/.local/share/pi-roam-sources/mistral-vibe`.

This plugin replaces pi-vibe-acp (Pi, provider `vibe`) and the `local.mistral-vibe-models` Roam plugin. When `./setup` installs `mistral-vibe`, it removes pi-vibe-acp with `pi remove`; when it installs `mistral-vibe-roam`, it removes the `mistral-vibe-models` plugin source from each running Pi with `pi-roam plugin remove`. It leaves that source's folder on disk and prints its path and size, so you can delete it yourself.

Not using `./setup`? Remove the old ones by hand, or both providers show up side by side:

```bash
pi list                                    # find the pi-vibe-acp source
pi remove git:github.com/huaxel/pi-vibe-acp   # or npm:@juanbenjumea/pi-vibe-acp, with its @ref if listed
# Pi Roam ($ROAM as above):
"$ROAM/node/bin/node" "$ROAM/pi-roam/node_modules/@earendil-works/pi-roam/dist/pi-roam.js" plugin sources
"$ROAM/node/bin/node" "$ROAM/pi-roam/node_modules/@earendil-works/pi-roam/dist/pi-roam.js" \
  plugin remove dir:$HOME/.local/share/pi-roam-sources/mistral-vibe-models
rm -rf ~/.local/share/pi-roam-sources/mistral-vibe-models   # optional: the old source folder
```

## Direct mode (experimental)

Vibe 3.2.9 lets the model reach MCP tools only from inside a `run_typescript` script, so on Mistral 5 models the plugin's tool calls cost extra steps and output. With `MISTRAL_VIBE_DIRECT=1`, the plugin starts `vibe-acp` through a small Python launcher that changes two settings in memory before Vibe starts: Pi's tools are exposed to the model directly, and Vibe's own file, command and script tools are switched off. Nothing in the installed Vibe is modified. Pi still runs every tool call, with its approvals and rendering. Pi's `edit` is shown to the model as `pi_edit`, because `edit` is a reserved name in Vibe.

Safety checks:

- **At start-up**, the launcher checks the exact Vibe and harness versions and the shape of every internal it touches. On any mismatch it does not start in direct mode; the plugin warns once and uses the normal mode for the rest of the session.
- **Before every model request**, the launcher reads the request body and compares its tool list with the bridge's tools: same names, descriptions and parameter schemas, nothing missing, nothing extra. On a mismatch the worker exits (code 78) before the request is sent. That turn fails without a retry, because earlier tool calls may already have changed files; the plugin warns once, stops its idle direct-mode processes, and runs the rest of the session in the normal mode.
- The agent profile still denies Vibe's own tools, and the permission checks below still apply.

Measured on mistral-5-0-flash and mistral-5-0-nano: 11.8% and 10.6% less mean wall time than the normal mode (the Nano interval includes zero), with no extra test failures (see [BENCHMARK.md](BENCHMARK.md#direct-mode)). It relies on Vibe internals, so it stays off by default and pinned to one Vibe release.

Limits: Vibe's 60 s cap on MCP tool calls still applies (the poll path handles longer tools). When Vibe compacts its own context it sends a request without tools, which the request check refuses: that turn fails and the session continues in the normal mode. A stored session from the normal mode is not resumed in direct mode, or the other way round; it replays once instead.

## Settings

All optional, read from the environment.

| Variable | Default | Effect |
| --- | --- | --- |
| `VIBE_ACP_BIN` | `PATH`, then `~/.local/bin` | Path to `vibe-acp` |
| `VIBE_HOME` | `~/.vibe` | Vibe home to read config and sign-in from (never written, except refreshed OAuth tokens) |
| `MISTRAL_VIBE_IDLE_MS` | 900000 (15 min), minimum 60000 | Stop a conversation's idle process after this long |
| `MISTRAL_VIBE_SPARE` | on | `0` turns off the spare process |
| `MISTRAL_VIBE_NO_PREWARM` | off | `1` turns off prewarming |
| `MISTRAL_VIBE_MODE` | `ask` | Vibe approval mode set on new sessions. `auto-approve` is not available (the plugin turns it off) |
| `MISTRAL_VIBE_STEER` | `inline` | `followup` always sends steering as a separate prompt; `off` reproduces the old lost-message bug (diagnostics only). Any other value warns and uses `inline` |
| `MISTRAL_VIBE_CACHE_DIR` | `~/Library/Caches/mistral-vibe` (macOS), else `$XDG_CACHE_HOME/mistral-vibe` | Model list, prewarm hints, and Vibe's session logs (`sessions/`, 0700, pruned after 30 days) |
| `MISTRAL_VIBE_DEBUG` | off | Path of a JSONL file (0600) for timing and turn-path events (no message content) |
| `MISTRAL_VIBE_DIRECT` | off | `1` turns on the experimental direct mode: the model calls Pi's tools directly instead of through `run_typescript`. If it cannot start (anything but Vibe 3.2.9 with harness 0.1.53 installed as a Python console script) or its request check fires, the plugin warns once and uses the normal mode for the rest of the session. Any value other than `1` or `0` warns and leaves it off. See [Direct mode](#direct-mode-experimental) |

Temp folders are named `mistral-vibe-home-<pid>-*` and `mistral-vibe-cwd-<pid>-*` (0700). The staged home holds copies of Vibe's OAuth tokens, so each start removes those whose process is gone (after a crash or `kill -9`).

## Tests

```bash
./pi-extensions/test.sh                                   # unit tests (fake vibe-acp) + type check
pi-extensions/extensions/mistral-vibe/tests/roam.sh       # Roam plugin check, type check and tests with the app's Node
MISTRAL_VIBE_LIVE=1 node pi-extensions/extensions/mistral-vibe/tests/live-smoke.mjs   # tiny prompts and one file read, real vibe-acp
```

`tests/roam.sh` copies the folder to a temp directory and links the app's `node_modules` there, so this folder never gets a `node_modules`. The live smoke test copies `~/.vibe`'s top-level files into a temp folder and never writes to `~/.vibe`. Its last step asks Vibe to read a file and fails unless the read reaches the host as a tool call and Vibe's session journal holds no `runtime_builtin` call. Numbers are in `BENCHMARK.md`.

## Security

Vibe 3.2.9 always offers its model its own tools (`file_system.read_file`, `write_file`, `edit`, `bash`, `process.*`, also inside its `run_typescript` code mode). No setting removes them from the model's view. The plugin keeps them from running in four ways:

1. **Agent profile.** The staged `pi-bridge` profile enables only `pi_*` and `mcp_pi.*`, lists Vibe's tools in `disabled_tools`, and sets each to `permission = "never"`. Vibe gives a builtin whose Vibe tools are not enabled the mode `deny`, in every approval policy. Such a call fails at once with "denied by approval policy" and never reaches the plugin.
2. **Approval policy.** Vibe is started with `VIBE_DEFAULT_APPROVAL_POLICY=ask`, `VIBE_ENABLE_AUTO_APPROVE=false` and `VIBE_BYPASS_TOOL_PERMISSIONS=false`. Vibe's default is `accept-edits`, which auto-approves its `write_file` and `edit`.
3. **Permission requests.** Every `session/request_permission` for a bridged call (`mcp_pi.*`, including `mcp_pi.call_tool` from code mode) is approved, because the host applies its own approvals when the call arrives. Everything else is refused. Vibe 3.x sends only the call's id, so the plugin matches it to the `tool_call` update that announced it and reads the structured `_meta.tool_name` first, then the title, including "Run …" and "Waiting for approval to run …". A title is free text, so a call known only by its title is approved only when it names a tool the bridge offers.
4. **Prompt.** Each new Vibe session starts with a note: its own tools are disabled, the host's tools are called inside `run_typescript` as `tools.mcp_pi.<name>(…)`, and here is each one's signature (as many as fit the note's 8,000-character budget). The model then calls the host's tools directly instead of trying its own or searching first.

What Vibe does on its own stays visible. Pi shows it in the status line. Roam has no status line for providers, so it shows a short thinking note instead: "Vibe: Searching for relevant tools", "Vibe: refused its own tool read_file (only host tools run)", "Vibe: compacting its context", or "Vibe: still working (30s)" after 15 s with nothing new. Thinking is not part of the transcript fingerprint, so these notes never cause a replay.

## Limits

- **Tool calls over 60 s.** Vibe stops any MCP tool call at 60 s and this cannot be configured: `tool_timeout_sec` in a staged `config.toml` was tested and Vibe still failed the call at exactly 60,000 ms. After 45 s the bridge tells Vibe the tool is still running and gives it `bridge_poll_result` to wait for the result. Long builds or tests cost one extra Vibe step per 45 s.
- **Tool search.** Vibe can still run its "searching for relevant tools" step before calling a host tool. Since the session note lists the tools, this is rare: none of the 15 benchmark runs searched. The step is inside Vibe and shows as a status (Pi) or a thinking note (Roam), not as a tool call.
- **Vibe's own tools stay in its tool list.** Vibe 3.2.9 has no setting that hides them, so a model may still try one. The call is refused and shown as a note, and the model then uses the host's tools. Each try costs one Vibe step.
- **Thinking levels round down.** A level the model lacks uses the next lower one (Flash has no `medium`, so `medium` runs as `low`). The level Vibe really uses is named once per conversation: a notice in Pi, a thinking note in Roam.
- **Tool lists cannot change mid-session in Vibe.** New tools are reached through a `call_tool` meta tool, and the change is announced in the next prompt.
- **Forks only at the end.** Vibe forks a session at its latest message, so editing an older message replays the conversation on a warm session.
- **Pi `/fork` replays once.** The fork gets a new Pi session id while the original may keep using the Vibe session, and Vibe forks only at a session's end, so the forked conversation's first turn replays it. Restarts, `/reload` and `/resume` resume instead. A transcript that no longer matches the stored point (a branch from an earlier message) also replays.
- **Pi Roam restarts replay once.** Roam keeps its own per-conversation provider id but the plugin has no session store there yet, so the first turn of an old conversation after a Roam restart replays it.
- **`max_turn_requests`** ends the turn as a normal stop; a `refusal` is an error.
