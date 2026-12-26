/**
 * Transcript bookkeeping and prompt rendering.
 *
 * The host sends the whole transcript on every call; Vibe keeps its own history. A session stores
 * the fingerprints of the host messages Vibe already has (in host order), so a call is either a
 * continuation (that list is a prefix of the new transcript: send only the tail) or a divergence
 * (edit, retry, branch, compaction: rebuild). Fingerprints are cached per message object, so a
 * long transcript is not re-hashed on every call.
 */

import type { AcpContent } from "./acp.ts";
import { CALL_TOOL, toolRef, type BridgeTool, type McpContent } from "./bridge.ts";
import { bridgeNote } from "./profile.ts";
import type { ImageContent, Msg, SystemMsg, TextContent, ToolResultMsg } from "./types.ts";

const cache = new WeakMap<object, string>();

function contentKey(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block: any) => {
    if (block?.type === "text") return `t${block.text}`;
    if (block?.type === "image") return `i${block.mimeType}:${String(block.data).length}:${String(block.data).slice(0, 64)}${String(block.data).slice(-64)}`;
    if (block?.type === "toolCall") return `c${block.id}`;
    return "";
  }).join("\u0000");
}

/** A stable fingerprint of what a message says (timestamps, usage and thinking ignored). */
export function fingerprint(message: Msg): string {
  const cached = cache.get(message);
  if (cached !== undefined) return cached;
  let fp: string;
  switch (message.role) {
    case "assistant":
      fp = `a\u0001${contentKey(message.content.filter((b) => b.type !== "thinking"))}`;
      break;
    case "toolResult":
      fp = `r\u0001${message.toolCallId}\u0001${message.isError ? 1 : 0}\u0001${contentKey(message.content)}`;
      break;
    case "system":
      fp = `s\u0001${contentKey(message.content)}\u0001${JSON.stringify(message.sections ?? null)}\u0001${(message.toolsAdded ?? []).map((t) => t.name).join(",")}\u0001${(message.toolsRemoved ?? []).map((t) => t.name).join(",")}`;
      break;
    default:
      fp = `u\u0001${contentKey(message.content)}`;
  }
  cache.set(message, fp);
  return fp;
}

/** Aborted or failed assistant replies never count for sync; their text may or may not be in Vibe's history. */
export function ignorable(message: Msg): boolean {
  return message.role === "assistant" && (message.stopReason === "aborted" || message.stopReason === "error");
}

/** True when `synced` is a prefix of `fps`. */
export function isPrefix(synced: readonly string[], fps: readonly string[]): boolean {
  if (synced.length > fps.length) return false;
  for (let i = synced.length - 1; i >= 0; i--) if (synced[i] !== fps[i]) return false;
  return true;
}

export function textOf(content: string | readonly (TextContent | ImageContent | { type: string })[]): string {
  if (typeof content === "string") return content;
  return content.filter((b): b is TextContent => b.type === "text").map((b) => b.text).join("\n");
}

/** Vibe 3.2.9 refuses an ACP prompt with more images than this (`MAX_IMAGES_PER_MESSAGE`, "Too many images"). */
export const MAX_PROMPT_IMAGES = 8;
/** Vibe 3.2.9's other per-image checks (vibe/acp/image_blocks.py): type, base64 and decoded size. */
const VIBE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_IMAGE_BYTES = 7.5 * 1024 * 1024;

/** Why Vibe would refuse this image block, or undefined when it accepts it. */
function imageProblem(block: { mimeType: string; data: string }): string | undefined {
  if (!VIBE_IMAGE_TYPES.has(block.mimeType)) return `its type ${block.mimeType} is not supported`;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(block.data) || block.data.length % 4 !== 0) return "its data is not valid base64";
  const bytes = (block.data.length / 4) * 3 - (block.data.endsWith("==") ? 2 : block.data.endsWith("=") ? 1 : 0);
  if (bytes > MAX_IMAGE_BYTES) return "it is larger than 7.5 MB";
  return undefined;
}

/**
 * Make a prompt acceptable to Vibe: an image Vibe would refuse (type, base64, size) becomes a short
 * note, and of the rest only the `max` most recent are kept, older ones noted. Without this, one bad
 * or one-too-many image in a replayed conversation failed every turn ("Too many images: 17 > 8").
 */
export function capImages(blocks: readonly AcpContent[], max = MAX_PROMPT_IMAGES): AcpContent[] {
  const notes = new Map<number, string>();
  const valid: number[] = [];
  blocks.forEach((block, i) => {
    if (block.type !== "image") return;
    const problem = imageProblem(block);
    if (problem) notes.set(i, `[image left out: ${problem}]`);
    else valid.push(i);
  });
  for (const i of valid.slice(0, Math.max(0, valid.length - max))) {
    notes.set(i, `[earlier image left out: Vibe accepts at most ${max} images per message]`);
  }
  if (notes.size === 0) return [...blocks];
  const out: AcpContent[] = [];
  blocks.forEach((block, i) => {
    const note = notes.get(i);
    if (note) {
      const last = out.at(-1);
      if (last?.type === "text") last.text += `\n${note}\n`;
      else out.push({ type: "text", text: `${note}\n` });
      return;
    }
    out.push(block.type === "text" ? { ...block } : block);
  });
  return out;
}

/** Builds ACP prompt content: consecutive text is merged, images become real image blocks when allowed. */
export class PromptBuilder {
  readonly blocks: AcpContent[] = [];
  private readonly images: boolean;
  private omitted = 0;

  constructor(images: boolean) {
    this.images = images;
  }

  text(value: string): this {
    if (!value) return this;
    const last = this.blocks.at(-1);
    if (last?.type === "text") last.text += value;
    else this.blocks.push({ type: "text", text: value });
    return this;
  }

  content(content: string | readonly (TextContent | ImageContent)[]): this {
    if (typeof content === "string") return this.text(content);
    for (const block of content) {
      if (block.type === "text") this.text(block.text);
      else if (block.type === "image") this.image(block);
    }
    return this;
  }

  image(image: ImageContent): this {
    if (this.images) this.blocks.push({ type: "image", mimeType: image.mimeType, data: image.data });
    else { this.omitted++; this.text("[image omitted: this agent does not accept images]"); }
    return this;
  }

  get empty(): boolean {
    return this.blocks.every((b) => b.type === "text" && !b.text.trim());
  }
}

function toolCallsOf(message: Msg): string {
  if (message.role !== "assistant") return "";
  return message.content
    .filter((b) => b.type === "toolCall")
    .map((b: any) => `<tool_call id="${b.id}" name="${b.name}">${JSON.stringify(b.arguments ?? {})}</tool_call>`)
    .join("\n");
}

function resultTag(message: ToolResultMsg): string {
  return `<tool_result id="${message.toolCallId}" name="${message.toolName}"${message.isError ? ' is_error="true"' : ""}>`;
}

/**
 * The first prompt of a rebuilt session: the host's system prompt and the conversation so far,
 * with tool calls and results kept as structured tags and images as real image blocks. `tools` are
 * the host tools Vibe can call directly (the ones it listed from the bridge).
 */
export function renderReplay(builder: PromptBuilder, messages: readonly Msg[], systemPrompt: string, trailing: readonly Msg[], tools: readonly BridgeTool[], render: SystemRenderer = renderSystemUpdate, composed = false, direct = false): void {
  builder.text(bridgeNote(tools, direct));
  if (systemPrompt.trim()) {
    builder.text(`<system_instructions>\n${systemPrompt.trim()}\n</system_instructions>\n\n`);
  }
  const history = messages.filter((m) => m.role !== "system" && !ignorable(m));
  if (history.length > 0) {
    builder.text("<conversation_so_far>\nThis conversation started earlier; continue it. Tool calls and results are shown as tags.\n");
    for (const message of history) {
      if (message.role === "user") {
        builder.text("<user>\n").content(message.content).text("\n</user>\n");
      } else if (message.role === "assistant") {
        const text = textOf(message.content as TextContent[]);
        const calls = toolCallsOf(message);
        builder.text(`<assistant>\n${text}${text && calls ? "\n" : ""}${calls}\n</assistant>\n`);
      } else if (message.role === "toolResult") {
        builder.text(`${resultTag(message)}\n`).content(message.content).text("\n</tool_result>\n");
      }
    }
    builder.text("</conversation_so_far>\n\n");
  }
  // A composed prompt already holds every system message's current state, so none is sent again
  // (an older patch sent after it would look like the latest value). Without a composer the prompt is
  // only the first message's text: skip what it contains and send later updates in order.
  const fresh = trailing.filter((m) => !(m.role === "system" && (composed || reflectedIn(m, systemPrompt))));
  renderDelta(builder, fresh, render);
}

/**
 * For a host without a composed prompt: whether a system message is already in the prompt (its
 * first message is). Without this, the first prompt of every new session carried the system prompt
 * twice: once inside <system_instructions> and again as <system_update>. A message with only
 * removed (null) sections has no text to match and is still sent.
 */
function reflectedIn(message: SystemMsg, systemPrompt: string): boolean {
  const prompt = systemPrompt.trim();
  if (!prompt) return false;
  const parts = [textOf(message.content), ...Object.values(message.sections ?? {}).filter((v): v is string => typeof v === "string")]
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every((part) => prompt.includes(part));
}

/** Renders a mid-conversation system message (content plus changed or removed prompt sections). */
export type SystemRenderer = (message: SystemMsg) => string;

/**
 * The fallback for hosts without pi-ai's `renderSystemMessageUpdate` (same output). Pi patches the
 * prompt with `{content: "", sections: {...}}` on model, tool, skill and context changes, so the
 * sections must be rendered, not just the content.
 */
export const renderSystemUpdate: SystemRenderer = (message) => {
  const parts: string[] = [];
  const text = textOf(message.content);
  if (text.length > 0) parts.push(text);
  for (const [name, value] of Object.entries(message.sections ?? {})) {
    parts.push(value === null ? `Removed system prompt section "${name}".` : `Updated system prompt section "${name}":\n\n${value}`);
  }
  return parts.join("\n\n");
};

/** True when a message has something to tell Vibe (a system message may be only tool bookkeeping). */
export function hasContent(message: Msg, render: SystemRenderer = renderSystemUpdate): boolean {
  return message.role !== "system" || render(message).trim().length > 0;
}

/**
 * New host messages for a live session: user text and images as they are, tool results that no
 * longer have a pending Vibe call as tags, and later system messages as an update note.
 */
export function renderDelta(builder: PromptBuilder, messages: readonly Msg[], render: SystemRenderer = renderSystemUpdate): void {
  for (const message of messages) {
    if (message.role === "user") {
      builder.content(message.content).text("\n");
    } else if (message.role === "toolResult") {
      builder.text(`${resultTag(message)}\n`).content(message.content).text("\n</tool_result>\n");
    } else if (message.role === "system") {
      const text = render(message).trim();
      if (text) builder.text(`<system_update>\n${text}\n</system_update>\n`);
    }
  }
}

export const STEER_NOTE =
  "The user sent this while you were working. Read it now and adjust your plan before continuing.";

/** Text and images appended to a tool result so Vibe sees steering at its very next step. */
export function steeringContent(messages: readonly Msg[], images: boolean, render: SystemRenderer = renderSystemUpdate): McpContent[] {
  const builder = new PromptBuilder(images);
  if (messages.every((m) => m.role === "system")) {
    // Only a system prompt update arrived (a model or tool change): no user framing.
    builder.text("\n\n");
    renderDelta(builder, messages, render);
  } else {
    builder.text("\n\n<user_message_sent_while_you_were_working>\n");
    renderDelta(builder, messages, render);
    builder.text(`</user_message_sent_while_you_were_working>\n${STEER_NOTE}`);
  }
  return builder.blocks.map((b) => (b.type === "text" ? { type: "text", text: b.text } : { type: "image", data: b.data, mimeType: b.mimeType }));
}

export function resultContent(message: ToolResultMsg): McpContent[] {
  const out: McpContent[] = [];
  for (const block of message.content) {
    if (block.type === "text") out.push({ type: "text", text: block.text });
    else if (block.type === "image") out.push({ type: "image", data: block.data, mimeType: block.mimeType });
  }
  if (out.length === 0) out.push({ type: "text", text: message.isError ? "(error with no output)" : "(no output)" });
  return out;
}

/** A note telling Vibe about tools that changed since it listed them. Empty when nothing changed. */
export function toolNote(added: readonly BridgeTool[], removed: readonly string[], direct = false): string {
  if (added.length === 0 && removed.length === 0) return "";
  const lines = ["<tools_changed>"];
  if (added.length > 0) {
    lines.push(`New tools are available. Call them ${direct ? "through " + CALL_TOOL : "inside run_typescript through " + toolRef(CALL_TOOL)}({ name: ..., arguments: {...} }):`);
    for (const tool of added) lines.push(`- ${tool.hostName}: ${tool.description.replace(/\s+/g, " ").replace(/</g, "‹").replace(/>/g, "›").slice(0, 300)}\n  schema: ${JSON.stringify(tool.inputSchema)}`);
  }
  if (removed.length > 0) lines.push(`These tools are no longer available; do not call them: ${removed.join(", ")}`);
  lines.push("</tools_changed>\n");
  return lines.join("\n");
}
