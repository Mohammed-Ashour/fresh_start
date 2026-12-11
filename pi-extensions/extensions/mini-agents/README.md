# Mini-agents

Named background agents for Pi. Your main agent can create and manage them directly with `mini_agents`. You get the same UI controls whether you or the model starts them. No added dependencies.

## Use

Install this extension, then `/reload` or restart Pi.

```text
/mini-agents review: skipper review the current uncommitted changes
/mini-agents --preset review tests: skipper review the current uncommitted changes
/mini-agents --pr review: deep review https://github.com/owner/project/pull/368
/mini-agents --web sources: compare pytest fixture scopes, cite primary sources
/mini-agents --write --context parser: add the parser tests we discussed
/mini-agents list
/mini-agents peek 1
/mini-agents message 1 also check validation failures
/mini-agents reply 1 use the existing fixtures
/mini-agents stop 1
/mini-agents config
```

Give each agent a name and purpose, separated by a colon. Roles are instructions, not separate types. Start two agents yourself or ask the main model to gather sources and countercheck them independently.

## Presets

A preset is a reusable role. It fills in defaults for an agent, and anything you pass explicitly wins over it.

| Preset | Mode | Tier | What it adds |
|---|---|---|---|
| `review` | read-only | strong | Findings ordered by severity, each with file:line |
| `research` | read-only, `web` when pi-web-access is installed | default | Sources cited with URLs and the claims checked |
| `explore` | read-only | fast | Finds where things live and summarizes them with paths |
| `tests` | writer (`read`, `edit`, `write`, `bash`) | default | Runs the relevant tests and reports results |

Preset fields: `tier` (`fast`, `default`, `strong`; forces the routed tier), `readOnly`, `web`, `tools` (needs `readOnly: false`), `instructions` (up to 500 characters, added to the child's prompt), `model` (a preset model counts as explicit, so it beats routing), and `limits`. A saved or explicit model still wins over a preset tier. With routing off, the tier does not apply and the parent model is used.

User presets go in `~/.pi/agent/mini-agents-models.json` under `presets`. A user preset with the same name replaces the built-in one:

```json
{
  "presets": {
    "review": { "tier": "default", "readOnly": true },
    "docs": { "readOnly": true, "tier": "fast", "instructions": "Check README claims against the code.", "limits": { "maxCost": 0.2 } }
  }
}
```

A bad entry is ignored with a warning, and an invalid limit field is dropped with a warning naming it. Each warning shows once per session, and none stops a start. If the settings file cannot be parsed, user presets and limits are off and the saved model is ignored, with one warning saying so. Presets are listed in the model tool's description when it loads, so run `/reload` after editing them.

## Limits

Optional `limits` stop an agent that uses too much:

| Limit | Meaning |
|---|---|
| `maxCost` | USD, from pi's reported cost, which falls back to the model's catalog price. A model priced at zero never reaches it |
| `maxOutputTokens` | Output tokens, the same count as `↓` |
| `maxMinutes` | Minutes for one execution. Capped at the 30-minute run limit, so it never raises it. Under five minutes it also means no escalation retry, since a retry needs five minutes left |

Limits can be set globally (`/mini-agents config limit`, or the settings panel), in a preset, or per call. An enabled global limit is a ceiling: each field takes the smallest defined value among global, preset and call, so a preset or call can lower it but never raise it.

The global output-token setting also controls whether output-token caps are allowed. When it is off or unset, preset and per-call `maxOutputTokens` values are ignored. Enable it with `/mini-agents config limit maxOutputTokens 50000` to allow caps up to that ceiling. `/mini-agents config limit maxOutputTokens off`, or clearing its panel value, disables output-token caps for subsequent starts. Existing runs keep their resolved limits. Cost and minute limits still accept preset and per-call values without a global cap.

Cost and output tokens are checked after each model response, so the response that crosses the limit is kept and the run stops after it. Tokens and cost add up across a run.

When a limit is reached, the child is aborted like a cancel, keeps the answer it has, and the run ends:

- `done` with `stopped at limit: <which>` when the last response finished normally and has text, such as `cost $0.5` or `output tokens 50000` or `minutes 5`
- `failed` with the same reason otherwise: no output, or a response cut short by the limit (for example during a tool call). Any partial text stays in the report and the `summary`

A limit stop is never retried, and a stopped agent takes no follow-up messages; a reply gets `stopped at limit: <which>. Start a new agent.` If a limit stops an escalated retry before it answers, the first answer stands: the run ends done with the first model, and the note shows both the limit and the failed retry. The widget and dashboard show `⏹ limit`, and `status`, `wait` and the completion header carry the note.

Options:
- `--preset <name>` starts from a preset (see Presets below). Flags you pass still win.
- Read-only by default, with file reads, Git diffs, GitHub evidence and `ask_user`.
- `--write` adds the parent's callable tools through its live permission checks. Manual starts ask for confirmation.
- `--web` loads installed `pi-web-access` tools.
- `--pr` saves and verifies a committed PR snapshot, then adds pinned head/base file reads. Include a PR URL, PR number, or "current PR" in the purpose. Without this option, no automatic PR snapshot is fetched.
- `--context` includes the latest 60k characters of readable parent conversation, excluding tool output. Otherwise agents start with a fresh conversation. Children see the enabled skills and discover AGENTS.md normally. Writable children also inherit the parent's effective instructions and settings.

## UI and controls

Above the editor, each live agent, and each agent waiting on a question, gets one line. A finished agent leaves the widget as soon as it finishes; its result stays in the chat and the dashboard still lists it. With no agents left, the widget is removed:

```text
◐ #2 parser [review] · gpt-6.2-sol · high · 1m12s · ↓38K · $0.21 · reading parser.ts
```

The glyph shows state: a spinner while running, `✓` done, `✗` failed, `■` cancelled, `?` waiting for a reply. `[review]` is the preset, when one was used. `⏹ limit` marks an agent that a limit stopped. Colors come from the theme: the model takes its tier color, and the thinking level uses the theme's thinking colors. `↓38K` is the agent's cumulative output tokens across completed responses; input and cache tokens are not counted. Cost comes from the provider's reported cost, and it is hidden when unknown or zero. An agent retried on a stronger model shows `↻` before that model (see Model selection). Lines are cut to the terminal width, and the activity shortens first. The widget never takes more than a third of the terminal height (at least one line). When agents don't fit, the last line reads `+k more · ctrl+\`.

- `/mini-agents` with no arguments always opens the dashboard, even with no agents yet. `Ctrl+\` opens it from anywhere. Its header totals active agents, output tokens and cost. Live agents come first, and a finished agent shows its stated `confidence high|medium|low`. `↑`/`↓` select, `Enter` opens the full log, `m` sends a message, `r` replies to a pending question, `s` stops the selected agent, `x` stops all active agents after confirmation, and `Esc` or `q` closes it. The footer lists only the keys that apply to the selected agent. `r` appears only when it has a question, and `s` only while it is running or waiting. Pressing a key that does not apply shows a short notice. `m` on an agent that cannot take messages shows the reason at once without opening the input. Actions return to the dashboard on the same agent. Start agents with `/mini-agents name: purpose`.
- `/mini-agents peek [id]` shows the last eight log lines in a live panel. Without an ID, pick an agent. Completed agents can still be inspected.
- `/mini-agents peek close` closes the panel without stopping the agent.
- `/mini-agents peek log [id]` opens the full retained scrollable log. Arrows/PgUp/PgDn scroll, End follows, Esc or `q` closes.
- `/mini-agents message <id> <text>` queues a message after current work or resumes a completed agent's existing conversation. If it is waiting for an answer, the message answers that question instead.
- `/mini-agents reply <id> [answer]` answers a pending question, prompting for text if omitted. Questions notify the user and appear in the parent conversation without opening a modal.
- `/mini-agents stop [id]` cancels work and closes the child's session. Without an ID, pick an agent. `stop all` closes all agents. Cancellation does not undo edits. On a finished agent it only closes the session and keeps its done or failed state. The dashboard's `s` never closes a finished agent, so follow-ups still work there.
- `/mini-agents help` shows syntax. Subcommands and flags autocomplete.
- `/mini-agents config` opens the settings panel: model, routing, budget, free models, thinking per tier, blocked models, limits and presets. Every change is saved at once. See Settings below.

The widget and dashboard never take keyboard input unless the dashboard or a panel is open. They update about once a second while agents run. Outside the terminal UI (print or RPC mode) they are not shown.

Results and questions appear in the parent chat without triggering a model turn. Each result leads with a one-line header, such as `✓ #2 review · 1m40s · ↓52K · $0.31 · gpt-6.2-sol · confidence high`, and `✗` for failures. Under it comes the child's answer, trimmed to about 1,500 characters at a paragraph or line break; when trimmed it ends with `…full report: <path>`. The full report stays in `results.md`. Chat notices enter the model's context, so when a pending `wait` is already returning the result or question, the chat shows only the header and report path, and the question notice only points to the wait result. The main model can call `wait` or `status`. Completed agents retain their conversation until stopped, the parent closes, or 50 newer agents finish. Failed or stopped agents cannot resume; start another one. Agents dropped this way are reported as unknown IDs by `status`; their report files remain on disk.

## Model tool

One model-only tool, `mini_agents`, supports:

```json
{"action":"start","name":"coverage","purpose":"Check parser scenario coverage","context":true}
{"action":"start","name":"audit","purpose":"Review the parser changes","preset":"review","limits":{"maxCost":0.5,"maxMinutes":10}}
{"action":"start","agents":[{"name":"docs","purpose":"Check README claims"},{"name":"tests","purpose":"List test gaps"}]}
{"action":"wait","ids":[1,2],"timeoutSeconds":300}
{"action":"start","name":"builder","purpose":"Add parser tests","readOnly":false,"tools":["read","edit","write","bash"]}
{"action":"list"}
{"action":"status","id":1}
{"action":"message","id":1,"message":"Focus on invalid inputs"}
{"action":"stop","id":1}
```

Start returns IDs immediately. `agents` starts up to six at once; every entry is validated before any starts, and at most one may be writable. Optional `model` is a `provider/model-id`, and without it the model is chosen as described in Model selection; `web` and `pr` correspond to command flags. `tools` limits parent-proxied tools and requires `readOnly: false`. `preset` and `limits` work on each entry too; explicit fields win over the preset. Fixed read-only helpers, web tools when requested, and `ask_user` remain available. Start, list and status include the model, `tier` (when routed), `thinking`, purpose, state, `tokens` (cumulative output tokens, not input or cache), `cost`, `confidence`, `escalatedFrom` when retried, a bounded `summary` (status), recent log lines and report path.

`wait` takes `ids` (default: running agents this model started) and `timeoutSeconds` (default 300, max 1800). It returns when every listed agent has finished (done, failed or cancelled), when one asks a question the wait has not returned before, or at the timeout, and gives each agent's compact result: `id`, `name`, `state`, `model`, `tier`, `tokens`, `cost`, `confidence`, `summary`, `question` when asked, `note` when a retry failed, and `reportPath`. An unknown or pruned ID returns `{id, state: "unknown"}` for that agent and does not fail the call. A bare `wait` with no running agents of this model returns `outcome: "none"` at once. Each question is returned once: a later `wait` on the same question blocks until a reply, completion or timeout. While waiting, the tool streams a one-line progress update when an agent changes state. Use `wait` rather than polling `status`. Esc aborts the parent turn, which cancels the wait; the agents keep running. Side research, reviews and broad searches are good candidates for agents, since the parent only reads their short results.

Model-created writable agents use the tool call's checked parent executor directly. Manual writable startup queues a main-session call to the same tool with a stored, one-use token. Enable `mini_agents` in the parent tool configuration. Queued startup is visible and cancellable, and expires after one minute. Children cannot call this model-only management tool or recursively delegate through the nested executor.

## Model selection

Each agent's model comes from the first of these that applies:

1. `model` in the model tool's start call (`provider/model-id`), or a preset's `model`
2. the saved model from `/mini-agents config model`
3. purpose routing, when `routing` is on
4. the parent session's model

Routing picks a model and thinking level from the purpose text. Lookups and listings get a cheap, low-thinking model. Reviews, debugging and refactors get a strong, high-thinking one. It only uses the newest version of each model family, and it stays on the parent's provider when that provider has a fitting model. Routing never fails a start: any error or no pick uses the parent model. A settings file that can't be read is ignored with a warning. A model needs room for the conversation plus a quarter of its window (at least 16K) for what the child adds. Start results and `status` include `model`, `tier` and `thinking`.

Escalation is a cost guard. A routed, read-only agent is retried once on the next tier up, and only on its first execution with no messages from the parent. A fast agent that finishes with `Confidence: low` is retried on default. An agent that fails is retried from fast or default; strong is never retried, and a default agent that finishes with low confidence is not. Nothing is retried with less than five minutes of the 30-minute limit left. The retry reuses the purpose and the same run: same ID, with its tokens and cost added together. It never picks the model that just failed. If the retry fails, the first answer is kept: the run ends done with `confidence low` when the first attempt had finished, and the log and report note `retry on <model> failed: <reason>`. The run then shows the first model, without `escalated from`. Writers, follow-ups, and agents with an explicit or saved model never retry. A successful retry's result notes `escalated from <model>`, and the widget and dashboard show `↻` before the new model.

Sonnet 5.5 is never used, in any spelling: routing skips it, the model menu hides it, an explicit request for it is refused, and a parent on Sonnet 5.5 falls back to another model. That block can't be removed. `deny` blocks only routing; an explicit or saved model is used as chosen. Blocking the newest version of a family never falls back to an older one.

The retired `auto-mode` extension is replaced by this one. Any `./setup install` or `./setup update` run that includes a pi item removes an installed copy, even when that item is already up to date. Its `~/.pi/agent/auto-mode.json` and `auto-mode-stats.json` files are no longer read, so re-add any blocks with `/mini-agents config deny add`.

## Settings

`/mini-agents config` is the one settings command. In the terminal it opens a panel, and every change is saved at once:

- **Model**: `auto (by purpose)`, or one saved model for every agent. Selecting it opens the searchable model list with `auto` first. Sonnet 5.5 is never listed.
- **Routing**, **Budget**, **Include free models** and **Thinking** per tier: the keys in the table below.
- **Blocked models**: Enter lists them. Select one to unblock it, or choose Add pattern to block a glob. Commas separate several patterns, and quotes are stripped.
- **Limits**: `maxCost`, `maxOutputTokens` and `maxMinutes`. Enter sets one, and empty clears it.
- **Presets**: a read-only list of built-in and user presets. Edit user presets in the settings file, then `/reload`.

The panel previews the model and thinking level each tier gets now, with the parent model. A saved model gets a note that routing applies only when Model is `auto`. A settings file that cannot be parsed is never overwritten; the panel shows the error instead.

Direct forms work in every mode, and tab completes the words. Outside the terminal UI, bare `config` prints the same settings and preview as text.

```text
/mini-agents config                                   panel in the terminal; prints settings and preview elsewhere
/mini-agents config model <provider/id|auto>          save one model default, or auto (by purpose) to clear it
/mini-agents config routing on|off
/mini-agents config budget <frugal|balanced|max>
/mini-agents config free on|off
/mini-agents config thinking <fast|default|strong> <level>
/mini-agents config limit <maxCost|maxOutputTokens|maxMinutes> <value|off>
/mini-agents config deny                              list blocks and the built-in Sonnet 5.5 block
/mini-agents config deny add *-preview*               block globs; shows which available models match
/mini-agents config deny add *Claude Sonnet*, *luna*  commas separate patterns that contain spaces
/mini-agents config deny remove *luna*
/mini-agents config deny clear
/mini-agents config presets
```

The settings file is `~/.pi/agent/mini-agents-models.json`, next to the saved `model`. Change its values with `/mini-agents config`; the table is the reference. Missing or invalid values fall back to defaults, and a file that is not valid JSON is never overwritten. Thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`.

| Key | Default | Meaning |
|---|---|---|
| `routing` | `true` | Route agents with no explicit or saved model by purpose |
| `deny` | `[]` | Glob patterns (`*`, `?`) of models routing must not use. Matched against `provider/id`, the id and the display name |
| `budget` | `"balanced"` | `"frugal"`, `"balanced"` or `"max"`: how far up the model range each tier goes |
| `includeFree` | `false` | Allow zero-priced models from providers that also sell priced ones |
| `thinking` | `{"fast":"low","default":"medium","strong":"high"}` | Thinking level per tier |

## Workspace and permissions

Each agent captures its launch directory, Git branch and commit. Relative paths, resource discovery and GitHub PR resolution use that directory, including after queued startup. Detached HEAD, unborn branches and unavailable Git state are explicit. A writable child rejects an executor from a different directory.

Writable agents share the current checkout with the parent. Only one writable agent can be active at a time, including queued startup and question waiting. Completed writers can resume only when no other writer is active. There is no worktree isolation, branch lock or rollback. Avoid simultaneous edits to the same files and review changes before committing.

Parent-proxied tools keep validation, permission mode, approvals and result hooks live. Callable custom/MCP tools are included unless limited with `tools`; hidden and model-only tools are excluded. Removed or disabled tools fail rather than falling back to unrestricted implementations. Fixed read-only helpers and optional web tools run locally in the child. Tool restrictions are not an OS sandbox; files read by a child go to its model provider.

PR snapshots use authenticated `gh`, without checking out or fetching refs. `pr_file` pins source to the saved head/base commits, including forks. `github_data` reads live comments, reviews, resolution/outdated status, checks and Actions jobs/logs, including Copilot feedback. Collections paginate; thread summaries cap comments at 100 and flag incomplete threads. Full inline history is available through comments. These reads cannot post, resolve threads or rerun pipelines. Remote evidence is live, not pinned to the saved diff.

## Storage and limits

Reports and logs live under `~/.pi/agent/mini-agents-runs/`; model settings use `~/.pi/agent/mini-agents-models.json`. Follow-ups update that agent's report and append to its bounded log. Only the last 500 log entries are retained. The session keeps at most the 50 most recent finished agents; running agents and agents with a pending question are never dropped. Delete old run directories manually.

Each execution stops at the 30-minute run limit, including question waiting and an escalated retry, and keeps its answer as a limit stop as described under Limits; a retry starts only with at least five minutes left. A `maxMinutes` limit stops the run earlier. Idle completed agents do not time out. Reload, session switch and shutdown close all children, invalidate queued tokens and suppress cross-session results. Live handles and IDs are session-local and are not restored after reload. Child token costs are not added to the parent's totals.

## Test

```bash
node --test pi-extensions/extensions/mini-agents/tests/*.test.mjs
```

Tests use Pi's installed SDK, local fake model servers and mocked GitHub reads. They find the npm installation through `pi` on PATH, or an explicit `PI_BIN`. For standalone Pi installations, install the matching `@earendil-works/pi-coding-agent` npm version into a temporary directory and set `PI_PACKAGE_DIR` to that package directory. Nested and hoisted npm dependencies are supported. Terminal rendering still needs an interactive check.
