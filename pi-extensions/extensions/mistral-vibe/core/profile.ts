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

import { BRIDGE_SERVER, CALL_TOOL, POLL_TOOL, type BridgeTool } from "./bridge.ts";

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

/** How the model reaches a bridged tool: Vibe 3.2.9 runs every tool call through `run_typescript`. */
export function toolRef(name: string): string {
  return `tools.mcp_${BRIDGE_SERVER}.${name}`;
}

/**
 * Told to Vibe at the start of every session. Measured on Vibe 3.2.9: Vibe lists an MCP server's
 * tools only after a `search_tool_functions` call, so without this note the model tried the host's
 * prompt names (`read`), then `pi_read`, then its refused builtins, and searched 2 to 3 times before
 * its first real call: about 5 wasted calls and 8 s per task. Listing the exact call form and each
 * tool's signature lets it call the host's tools at once.
 */
export function bridgeNote(tools: readonly BridgeTool[]): string {
  const lines = [
    "<tool_rules>",
    "Your built-in tools (read_file, write_file, edit, bash, grep, file_system.*, process.*) are disabled in this session and every call is refused. " +
      "Use the host's tools below instead; they are already loaded, so do not search for tools.",
    "Call them inside run_typescript, for example:",
    `async function main() { return await ${toolRef("read")}({ path: "README.md" }); }`,
    "Independent calls can share one run_typescript with Promise.all.",
    "",
    "Host tools (the system instructions describe them by these names):",
  ];
  for (const tool of tools) lines.push(`- ${toolRef(tool.name)}(${signature(tool.inputSchema)})${summary(tool.description)}`);
  lines.push(
    `- ${toolRef(CALL_TOOL)}({ name: string; arguments?: object }): only for tools announced later in the conversation.`,
    `- ${toolRef(POLL_TOOL)}({ callId: string }): only after a host tool returns STILL RUNNING.`,
    "</tool_rules>",
    "",
    "",
  );
  return lines.join("\n");
}

/** The first sentence of a description, short. */
function summary(description: string): string {
  const flat = description.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const first = flat.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? flat;
  return `: ${first.length > 160 ? `${first.slice(0, 157)}...` : first}`;
}

/** A compact TypeScript-like parameter type for a JSON schema, e.g. `{ path: string; limit?: number }`. */
export function signature(schema: Record<string, unknown>, depth = 0): string {
  const text = typeOf(schema, depth);
  return text.length > 400 ? `${text.slice(0, 397)}...` : text;
}

function typeOf(schema: unknown, depth: number): string {
  if (!schema || typeof schema !== "object") return "unknown";
  const s = schema as Record<string, any>;
  if (Array.isArray(s.enum) && s.enum.length > 0 && s.enum.length <= 8) return s.enum.map((v: unknown) => JSON.stringify(v)).join(" | ");
  if ("const" in s) return JSON.stringify(s.const);
  const variants = s.anyOf ?? s.oneOf;
  if (Array.isArray(variants) && variants.length > 0) return [...new Set(variants.map((v: unknown) => typeOf(v, depth)))].join(" | ");
  const type = Array.isArray(s.type) ? s.type.find((t: string) => t !== "null") : s.type;
  switch (type) {
    case "string": return "string";
    case "number": case "integer": return "number";
    case "boolean": return "boolean";
    case "null": return "null";
    case "array": {
      const item = typeOf(s.items, depth + 1);
      return /^[\w"]+$/.test(item) ? `${item}[]` : `Array<${item}>`;
    }
    case "object": case undefined: {
      const props = s.properties && typeof s.properties === "object" ? Object.entries(s.properties as Record<string, unknown>) : [];
      if (props.length === 0) return type === "object" || depth === 0 ? (depth === 0 ? "{}" : "object") : "unknown";
      if (depth >= 3) return "object";
      const required = new Set(Array.isArray(s.required) ? s.required : []);
      const fields = props.map(([key, value]) => `${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}${required.has(key) ? "" : "?"}: ${typeOf(value, depth + 1)}`);
      return `{ ${fields.join("; ")} }`;
    }
    default: return "unknown";
  }
}
