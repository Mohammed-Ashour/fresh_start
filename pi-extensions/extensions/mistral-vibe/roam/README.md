# Mistral Vibe (fast ACP)

Adds a model provider, **Mistral Vibe (fast ACP)**, to Roam's model picker. It talks to the local `vibe-acp` (Mistral Vibe's ACP agent) and is built for speed: a warm `vibe-acp` with a configured session is ready before the first message, a spare process is kept, and messages you send while Vibe works reach it at its next step.

Vibe's own tools are off. Every action Vibe takes runs as a Roam tool call, with Roam's approvals and rendering. What Vibe does on its own (its tool search, a refused Vibe tool, its compaction, a long wait) shows as a short "Vibe: …" thinking note.

## Use

1. Install Mistral Vibe and sign in once by running `vibe` in a terminal.
2. Make sure `vibe-acp` is on `PATH` or in `~/.local/bin`, or set `VIBE_ACP_BIN`.
3. Pick **Mistral Vibe (fast ACP)** and a model in a conversation.

The shared engine lives in `../core` (also used by the Pi extension in `../index.ts`). See `../README.md` for settings and limits, and `../BENCHMARK.md` for numbers.
