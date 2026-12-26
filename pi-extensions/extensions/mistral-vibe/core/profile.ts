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

import { CALL_TOOL, POLL_TOOL, toolRef, type BridgeTool } from "./bridge.ts";

export { toolRef };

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
 * Told to Vibe at the start of every session. Measured on Vibe 3.2.9: Vibe lists an MCP server's
 * tools only after a `search_tool_functions` call, so without this note the model tried the host's
 * prompt names (`read`), then `pi_read`, then its refused builtins, and searched 2 to 3 times before
 * its first real call: about 5 wasted calls and 8 s per task. Listing the exact call form and each
 * tool's signature lets it call the host's tools at once.
 */
export function bridgeNote(tools: readonly BridgeTool[], direct = false): string {
  if (direct) {
    const names = tools.filter(t => t.name !== t.hostName).map(t => JSON.stringify([t.hostName, t.name]).replaceAll("<", "\\u003c"));
    return "<tool_rules>Call host tools directly." + (names.length ? " Host and callable names: " + names.join(", ") : "") + "</tool_rules>\n\n";
  }
  const example = tools.find((t) => t.name === "read") ?? tools[0];
  const lines = [
    "<tool_rules>",
    "Your built-in tools (read_file, write_file, edit, bash, grep, file_system.*, process.*) are disabled in this session and every call is refused. " +
      "Use the host's tools below instead; they are already loaded, so do not search for tools.",
    "Call them inside run_typescript, for example:",
    `async function main() { return await ${toolRef(example?.name ?? "<name>")}(${example ? exampleArgs(example.inputSchema) : "{ ... }"}); }`,
    "Independent calls can share one run_typescript with Promise.all.",
    "",
    "Host tools:",
  ];
  // Full signatures while they fit the budget, then name and summary, then the name alone: a host
  // with many tools must not pay tens of thousands of tokens on every new session.
  let used = 0;
  for (const tool of tools) {
    const host = tool.hostName !== tool.name ? ` (host name: ${clean(tool.hostName).slice(0, 80)})` : "";
    const full = `- ${toolRef(tool.name)}(${signature(tool.inputSchema)})${host}${summary(tool.description)}`;
    const short = `- ${toolRef(tool.name)}(...)${host}${summary(tool.description)}`;
    const bare = `- ${toolRef(tool.name)}(...)${host}`;
    const line = used + full.length + 1 <= NOTE_BUDGET ? full : used + short.length + 1 <= NOTE_BUDGET ? short : bare;
    used += line.length + 1;
    lines.push(line);
  }
  lines.push(
    `- ${toolRef(CALL_TOOL)}({ name: string; arguments?: object }): only for tools announced later in the conversation.`,
    `- ${toolRef(POLL_TOOL)}({ callId: string }): only after a host tool returns STILL RUNNING.`,
    "</tool_rules>",
    "",
    "",
  );
  return lines.join("\n");
}

/** Characters of tool lines before the note drops signatures, then summaries. */
const NOTE_BUDGET = 8000;

/** Text from the host, kept from opening or closing a prompt tag. */
function clean(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(/</g, "‹").replace(/>/g, "›");
}

/** Example arguments for the first required string field, e.g. `{ path: "..." }`. */
function exampleArgs(schema: Record<string, unknown>): string {
  const props = (schema.properties ?? {}) as Record<string, any>;
  const required: string[] = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const key = required.find((k) => props[k]?.type === "string" && /^[A-Za-z_$][\w$]*$/.test(k));
  if (key === "path") return '{ path: "README.md" }';
  return key ? `{ ${key}: "..." }` : "{ ... }";
}

/** The first sentence of a description, short. */
function summary(description: string): string {
  const flat = clean(description);
  if (!flat) return "";
  const first = flat.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? flat;
  return `: ${first.length > 160 ? `${first.slice(0, 157)}...` : first}`;
}

/**
 * A compact TypeScript-like parameter type for a JSON schema, e.g. `{ path: string; limit?: number }`.
 * Required fields come first and a long one is cut whole, so a cut never hides a required field
 * behind an optional one.
 */
export function signature(schema: Record<string, unknown>, max = 400): string {
  const fields = fieldsOf(schema, 0);
  if (!fields) {
    const text = typeOf(schema, 0);
    return text.length > max ? `${text.slice(0, max - 3)}...` : text;
  }
  if (fields.length === 0) return "{}";
  const out: string[] = [];
  let used = 4; // "{ " and " }"
  for (const [i, field] of fields.entries()) {
    const full = `${field.key}: ${field.type}`;
    const piece = full.length > 120 ? `${field.key}: unknown` : full;
    const more = i < fields.length - 1 ? 5 : 0; // room for a following "; ..."
    if (used + piece.length + 2 + more > max) { out.push("..."); break; }
    out.push(piece);
    used += piece.length + 2;
  }
  return `{ ${out.join("; ")} }`;
}

/** The fields of an object schema (key with its `?`, and type), required ones first; undefined for a non-object schema. */
function fieldsOf(schema: unknown, depth: number): { key: string; type: string }[] | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const s = schema as Record<string, any>;
  const type = Array.isArray(s.type) ? s.type.find((t: string) => t !== "null") : s.type;
  if ((type !== "object" && type !== undefined) || s.enum || s.anyOf || s.oneOf || "const" in s) return undefined;
  const props = s.properties && typeof s.properties === "object" ? Object.entries(s.properties as Record<string, unknown>) : [];
  const required = new Set(Array.isArray(s.required) ? s.required : []);
  const field = ([key, value]: [string, unknown]) => ({
    key: `${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}${required.has(key) ? "" : "?"}`,
    type: typeOf(value, depth + 1),
  });
  return [...props.filter(([k]) => required.has(k)), ...props.filter(([k]) => !required.has(k))].map(field);
}

function typeOf(schema: unknown, depth: number): string {
  if (!schema || typeof schema !== "object") return "unknown";
  const s = schema as Record<string, any>;
  if (Array.isArray(s.enum) && s.enum.length > 0) {
    const literal = s.enum.map((v: unknown) => JSON.stringify(v)).join(" | ");
    return s.enum.length <= 8 && literal.length <= 80 ? literal : typeof s.enum[0] === "string" ? "string" : "unknown";
  }
  if ("const" in s) { const literal = JSON.stringify(s.const); return literal.length <= 40 ? literal : typeof s.const; }
  const variants = s.anyOf ?? s.oneOf;
  if (Array.isArray(variants) && variants.length > 0) return [...new Set(variants.map((v: unknown) => typeOf(v, depth)))].join(" | ");
  if (Array.isArray(s.type)) {
    const types = s.type.filter((t: unknown) => typeof t === "string" && t !== "null");
    if (types.length > 1) return [...new Set(types.map((t: string) => typeOf({ ...s, type: t }, depth)))].join(" | ");
  }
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
      return `{ ${fieldsOf(s, depth)!.map((f) => `${f.key}: ${f.type}`).join("; ")} }`;
    }
    default: return "unknown";
  }
}
