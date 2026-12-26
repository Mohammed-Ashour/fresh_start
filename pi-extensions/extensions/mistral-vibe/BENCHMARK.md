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
