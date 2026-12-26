/**
 * Structural types shared by the core and both host adapters.
 *
 * The core never imports pi-ai, Pi or Pi Roam (not even for types), so it can be copied into a
 * Roam facet bundle and loaded by Pi's jiti unchanged. These are the slices of pi-ai's types the
 * core reads or writes; the host's real objects satisfy them structurally.
 */

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface TextContent { type: "text"; text: string }
export interface ImageContent { type: "image"; data: string; mimeType: string }
export interface ThinkingContent { type: "thinking"; thinking: string }
export interface ToolCall { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }

export interface ToolDef { name: string; description?: string; parameters?: unknown }

export interface SystemMsg {
  role: "system";
  content: string | TextContent[];
  sections?: Record<string, string | null>;
  toolsAdded?: ToolDef[];
  toolsRemoved?: { name: string }[];
  timestamp?: number;
}
export interface UserMsg { role: "user"; content: string | (TextContent | ImageContent)[]; timestamp?: number }
export interface AssistantMsg {
  role: "assistant";
  content: (TextContent | ThinkingContent | ToolCall)[];
  api: string;
  provider: string;
  model: string;
  usage: Usage;
  stopReason: string;
  errorMessage?: string;
  timestamp: number;
}
export interface ToolResultMsg {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: (TextContent | ImageContent)[];
  isError: boolean;
  timestamp?: number;
}
export type Msg = SystemMsg | UserMsg | AssistantMsg | ToolResultMsg;

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

export interface ModelLike {
  id: string;
  name: string;
  api: string;
  provider: string;
  baseUrl: string;
  reasoning: boolean;
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface StreamOptionsLike {
  signal?: AbortSignal;
  sessionId?: string;
  reasoning?: ThinkingLevel;
  /** "none" marks a one-off call (Pi's compaction and branch summaries): no process is kept for it. */
  cacheRetention?: string;
}

/** The host's assistant-message event stream: push events, then end. Also async-iterable. */
export interface EventStreamLike extends AsyncIterable<unknown> {
  push(event: unknown): void;
  end(result?: unknown): void;
}

/**
 * Functions the host passes in. Pi passes its own pi-ai, Roam passes `@earendil-works/pi-roam/v1/worker`
 * (which re-exports pi-ai), so the core never bundles a second pi-ai.
 */
export interface HostApi {
  createAssistantMessageEventStream(): EventStreamLike;
  getCurrentTools(messages: readonly { role: string }[]): readonly ToolDef[];
  getCurrentSystemPrompt?(messages: readonly { role: string }[]): string;
  /** pi-ai's renderer for mid-conversation system messages (content plus prompt section changes). */
  renderSystemMessageUpdate?(message: SystemMsg): string;
  /** Returns an unregister function (pi-ai 1.7+). */
  registerSessionResourceCleanup?(cleanup: (sessionId?: string) => void): unknown;
}

export const ZERO_USAGE: Usage = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
