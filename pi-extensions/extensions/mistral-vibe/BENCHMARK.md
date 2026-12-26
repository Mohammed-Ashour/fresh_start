# Benchmark

Machine: macOS (Apple Silicon), vibe-acp 3.2.9, model `mistral-5-0-nano`, thinking `low`, one-word prompts. All times are wall-clock in the host process. Network and Mistral's servers add noise of a few hundred ms, so read these as orders of size.

## Before

Measured against vibe-acp directly and against the installed pi-vibe-acp 0.10.0 / `local.mistral-vibe-models` Roam plugin (research notes, same machine).

| Step | Time |
| --- | --- |
| vibe-acp start-up (`initialize`) | 1.8 to 2.0 s idle, up to 5.3 s with the machine busy |
| `session/new` | 0.5 to 0.7 s (1.2 s busy) |
| each `set_config_option` (model, thinking, mode), one after another | about 0.18 s each (0.5 s busy) |
| **handshake before the first prompt** | **2.7 s idle, 6 to 10 s busy** |
| warm turn on a live session, prompt to first chunk | 0.32 to 0.43 s |
| Roam first turn of a conversation (never prewarmed) | 8.9 to 12.7 s |
| Roam turn after a pause over 60 s (process reaped, then `session/load`) | about 2.7 s idle, 8 s or more busy, plus attestation |
| account attestation before every reused turn (3 RPCs) | 0.16 to 0.57 s per turn |
| fixed sleep after each Vibe tool call | 0.12 s |
| fixed input tokens per call (Vibe's CLI system prompt) | 6.1k |
| steering sent after a tool result | lost (regression test `steer.test.ts`) |

## After

`MISTRAL_VIBE_LIVE=1 node tests/live-smoke.mjs`, machine load average about 5. Three runs:

| | Run 1 | Run 2 | Run 3 |
| --- | --- | --- | --- |
| cold first turn (no prewarm, no spare): prompt to first token | (not kept) | 3.81 s | 3.93 s |
| prewarm: process plus configured session, off the critical path | 2.73 s | 2.87 s | 2.59 s |
| **prewarmed first turn: prompt to first token** | **0.36 s** | **0.51 s** | **0.56 s** |
| second turn, same session: prompt to first token | 0.85 s | 0.55 s | 0.36 s |
| input tokens, first turn | 4,345 | 4,344 | 4,344 |
| input / cached tokens, second turn | 4,392 / 0 | 152 / 4,224 | 2,968 / 1,408 |
| turn paths | `new`, `warm`, `live` | same | same |
| replays | 0 | 0 | 0 |

What changed:

- **First turn: about 3.9 s down to about 0.5 s**, the same as a warm turn, because the process and the configured session are ready before you send. In Roam the old plugin never prewarmed, so its 8.9 to 12.7 s first turn becomes a warm turn as soon as the conversation has picked a Vibe model.
- **Pauses**: a conversation keeps its process for 15 minutes (was 60 s in Roam). After that, `session/resume` brings the same session back without a replay.
- **Per-turn overhead**: no attestation on the critical path (one background check per process) and no 120 ms tool-call sleep.
- **Tokens**: 6.1k to 4.3k fixed input per call with the minimal system prompt profile. Vibe's prompt cache kicks in on the second turn of the same session.
- **Steering**: delivered at Vibe's next step, in both Roam orderings and in Pi (see `tests/steering.test.mjs`, `tests/pi.test.mjs` and `roam/test/runtime.test.ts`).

The second-turn numbers vary with Mistral's cache and network more than with this plugin; the floor measured directly against vibe-acp is 0.32 s.

## Against plain vibe

`vibe -p` (Vibe's own tools, `--auto-approve`) against `pi -p` with this plugin, both on `mistral-large-4-0`, thinking `medium`, vibe-acp 3.2.9. Five small edit tasks, each checked by its own tests: a two-bug fix, a rename across files, a 2-line change among 5 near-identical blocks, two new CLI options, a Makefile target (tabs) plus a YAML step. Three runs of each task per side, 4 at a time. Tokens are Vibe's own counts from its session journal. Pi ran with `-ne -ns -np -nc --no-mcp`, so only this plugin was loaded; a one-shot `pi -p` cannot prewarm, so every Pi run includes a cold Vibe start.

| Per task, average | plain vibe | plugin, before | plugin, now |
| --- | --- | --- | --- |
| tests passed | 15/15 | 15/15 | 15/15 |
| wall time | 11.6 to 12.5 s | 20.1 s | **12.2 s** |
| tool calls | 6.5 to 7.1 | 11.6 | **6.3** |
| failed or refused calls | 0 to 0.1 | 3.1 | 0.2 |
| tool searches | 0 | 2.3 | **0** |
| input tokens (uncached) | 65k (11k) | 61k (5.7k) | **30k (3.7k)** |
| output tokens | 645 to 698 | 1,196 | **620** |

Before: every plugin run started with failed calls. Vibe 3.2.9 runs tools through `run_typescript` and lists an MCP server's tools only after `search_tool_functions`, and the old note told the model to call `pi_<name>` directly, a name Vibe refuses as a top-level tool. Now the first prompt of each session gives the call form and each host tool's signature (`bridgeNote` in `core/profile.ts`). Input tokens are about half of plain vibe's because of the minimal system prompt and fewer steps. The remaining failed calls are the model reading a file path it guessed.

## Direct mode

`MISTRAL_VIBE_DIRECT=1` against the normal mode (main with the minimal harness flag and the duplicate prompt fix) and plain `vibe -p`, thinking `low`. Each model ran t1 to t7 once plus a second run of t3, t6 and t7: 10 runs per arm and model, 60 in total. All runs passed their tests. Percent changes are ratios of per-task means; the intervals resample the seven tasks, so they reflect task mix more than repeatability.

| Model | Normal mode | Direct mode | Plain vibe | Direct vs normal, 95% interval |
| --- | --- | --- | --- | --- |
| mistral-5-0-nano | 12.70 s | 11.36 s | 11.07 s | -10.6% [-17.3, +2.2] |
| mistral-5-0-flash | 14.65 s | 12.93 s | 10.67 s | -11.8% [-20.5, -1.6] |

On Nano, direct mode also used 38% fewer input tokens and 28% fewer output tokens than the normal mode. Its uncached input rose a little, so this is not a cost claim. Flash in direct mode is still 21% slower than plain Vibe: most of the gap is extra checking and revising by the model on the multi-file task. Across both plugin arms, all 399 Pi tool calls matched the bridge's permissions and effects, with no `run_typescript` call in direct mode and no Vibe-native effect.
