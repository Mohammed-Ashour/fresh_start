# Latest model

Keeps the model you picked on the newest version of its own family. No commands, settings or footer.

- Checks at session start (after a no-network registry refresh) and on the first prompt after compaction.
- Moves only within the same provider and family, undated ids only, and only to a model that accepts at least the current model's inputs: `gpt-6.2-sol` → `gpt-6.3-sol`, never `gpt-6.3-astra`.
- Keeps your thinking level across the switch and shows `Newer version: X → Y`.
- Never switches while the agent is running.
- Never selects Sonnet 5.5, in any spelling.

Tests: `node --test pi-extensions/extensions/latest-model/tests/*.test.mjs`
