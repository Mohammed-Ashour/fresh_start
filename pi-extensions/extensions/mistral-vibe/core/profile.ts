/**
 * The Vibe agent profile, embedded as a string because a Roam facet cannot read shipped data files.
 *
 * Adapted from pi-vibe-acp's `agents/pi-bridge.toml` (MIT, Juan Benjumea; see ../NOTICE). Two changes:
 * - `system_prompt_id = "minimal"`: the host already sends its full system prompt, so Vibe's CLI prompt
 *   is redundant. Measured: fixed input per call drops from about 6.1k to 4.3k tokens.
 * - Only the host's bridged MCP tools are enabled; Vibe's native tools stay off, so every action runs
 *   in the host with its approvals and rendering.
 */

export const AGENT_NAME = "pi-bridge";

export const AGENT_PROFILE_TOML = `# Written by the mistral-vibe plugin. Host tools only, minimal Vibe system prompt.
display_name = "Pi Bridge (mistral-vibe)"
description = "Vibe's model with the host's bridged tools only; Vibe's native tools are disabled."
enabled_tools = [
  "pi_*",
  "mcp_pi.*",
]
system_prompt_id = "minimal"
`;
