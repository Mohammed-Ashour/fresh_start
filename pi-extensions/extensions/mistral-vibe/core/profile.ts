/**
 * The Vibe agent profile, embedded as a string because a Roam facet cannot read shipped data files.
 *
 * Adapted from pi-vibe-acp's `agents/pi-bridge.toml` (MIT, Juan Benjumea; see ../NOTICE). Changes:
 * - `system_prompt_id = "minimal"`: the host already sends its full system prompt, so Vibe's CLI prompt
 *   is redundant. Measured: fixed input per call drops from about 6.1k to 4.3k tokens.
 * - Only the host's bridged MCP tools are enabled, so every action runs in the host with its approvals
 *   and rendering.
 *
 * Vibe 3.2.9's runtime still offers the model its builtins (`file_system.read_file`, `.write_file`,
 * `.edit`, `.bash`, `process.*`, also inside `run_typescript`); no setting removes them from the
 * model's view. What stops them is the gate Vibe derives from this profile: a builtin whose Vibe
 * tools (`read_file`, `write_file`, `edit`, `bash`, `skill`, ...) are not enabled gets mode `deny`, in
 * every approval policy, auto-approve included (`_rust_tool_modes` in vibe/app_server/_runtime.py).
 * `disabled_tools` and the `never` permissions repeat that, in case a later Vibe changes how
 * `enabled_tools` is read.
 */

export const AGENT_NAME = "pi-bridge";

/** Vibe's own tools (the sources of its runtime builtins and its provided tools), always off. */
export const NATIVE_TOOLS = [
  "read_file", "write_file", "edit", "bash", "grep", "skill", "task", "todo", "web_fetch", "web_search",
  "ask_user_question", "git_bash", "experimental_bash", "windows_shell",
] as const;

export const AGENT_PROFILE_TOML = `# Written by the mistral-vibe plugin. Host tools only, minimal Vibe system prompt.
display_name = "Pi Bridge (mistral-vibe)"
description = "Vibe's model with the host's bridged tools only; Vibe's native tools are disabled."
enabled_tools = [
  "pi_*",
  "mcp_pi.*",
]
disabled_tools = [
${NATIVE_TOOLS.map((name) => `  "${name}",`).join("\n")}
]
system_prompt_id = "minimal"
${NATIVE_TOOLS.map((name) => `\n[tools.${name}]\npermission = "never"`).join("\n")}
`;

/**
 * Told to Vibe at the start of every session: its own tools stay in its tool list but always fail,
 * so the model goes straight to the host's tools instead of trying them first.
 */
export const BRIDGE_NOTE =
  "<tool_rules>\nYour built-in tools (read_file, write_file, edit, bash, grep, file_system.*, process.* and their run_typescript forms) are disabled in this session and every call is refused. " +
  "Use only the host's tools: the mcp_pi tools (pi_<name>), called directly, or through pi_call_tool for tools announced later.\n</tool_rules>\n\n";
