/**
 * The host-agnostic provider: turns pool turns into pi-ai assistant-message events.
 *
 * Both adapters call `createVibeCore(hostApi, options)` and wrap `streamSimple` in their host's
 * provider object. Event rules follow pi-ai's custom-provider contract: one `start`, balanced
 * `*_start`/`*_end` blocks, exactly one `done` or `error`, then `end()`.
 */

import { appendFileSync } from "node:fs";
import { isAbortError } from "./acp.ts";
import { projectTools, type BridgeTool } from "./bridge.ts";
import { knownModels, resolveThinking, writeHints } from "./discovery.ts";
import { maxCompactThreshold } from "./home.ts";
import { VibePool, type PoolOptions, type Stage } from "./pool.ts";
import { fingerprint, textOf } from "./transcript.ts";
import {
  ZERO_USAGE, type AssistantMsg, type HostApi, type ModelLike, type Msg, type StreamOptionsLike, type ThinkingLevel, type ToolDef,
} from "./types.ts";

/** Deltas inside one block are coalesced for this long; the first delta of a block is sent at once. */
const COALESCE_MS = 24;

export interface CoreOptions extends PoolOptions {
  /** Conversation key when the host passes no `sessionId`. */
  defaultKey?: () => string | undefined;
  /** Vibe agent mode to apply (`MISTRAL_VIBE_MODE`), if any. */
  mode?: string;
  onStage?: (stage: Stage, detail?: string) => void;
  /** Persist last model/thinking/tools for the next start's prewarm. Default on. */
  persistHints?: boolean;
}

export interface WarmInput {
  model?: ModelLike;
  reasoning?: ThinkingLevel;
  tools?: readonly ToolDef[];
  key?: string;
}

export interface VibeCore {
  pool: VibePool;
  streamSimple(model: ModelLike, context: { messages: readonly Msg[] }, options?: StreamOptionsLike): ReturnType<HostApi["createAssistantMessageEventStream"]>;
  prewarm(input?: WarmInput): Promise<void>;
  close(): Promise<void>;
}

function debugSink(env: NodeJS.ProcessEnv): ((event: string, data?: Record<string, unknown>) => void) | undefined {
  const file = env.MISTRAL_VIBE_DEBUG?.trim();
  if (!file) return undefined;
  return (event, data) => {
    try { appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), event, ...data })}\n`); } catch { /* ignore */ }
  };
}

function systemPromptOf(host: HostApi, messages: readonly Msg[]): string {
  if (host.getCurrentSystemPrompt) {
    try { return host.getCurrentSystemPrompt(messages); } catch { /* fall through */ }
  }
  const first = messages.find((m) => m.role === "system");
  return first ? textOf(first.content) : "";
}

export function createVibeCore(host: HostApi, options: CoreOptions = {}): VibeCore {
  const env = options.env ?? process.env;
  const pool = new VibePool({
    ...options,
    debug: options.debug ?? debugSink(env),
    // Stage Vibe's compaction threshold at its maximum for every known model, so the host compacts first.
    compactThresholds: options.compactThresholds ?? (() => knownModels(env)
      .map((m) => [m.id, maxCompactThreshold(m.contextWindow)] as const)
      .filter((pair): pair is readonly [string, number] => pair[1] !== undefined)),
  });
  const mode = options.mode ?? (env.MISTRAL_VIBE_MODE?.trim() || undefined);
  let lastHints = "";

  host.registerSessionResourceCleanup?.((sessionId) => {
    if (sessionId) void pool.release(sessionId);
  });

  const remember = (model: string, thinking: string | undefined, tools: readonly BridgeTool[], raw: readonly ToolDef[]) => {
    if (options.persistHints === false) return;
    const key = JSON.stringify([model, thinking, tools.map((t) => t.hostName)]);
    if (key === lastHints) return;
    lastHints = key;
    writeHints({ model, thinking, tools: raw.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }, env);
  };

  const streamSimple: VibeCore["streamSimple"] = (model, context, streamOptions = {}) => {
    const stream = host.createAssistantMessageEventStream();
    const output: AssistantMsg = {
      role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
      usage: structuredClone(ZERO_USAGE), stopReason: "stop", timestamp: Date.now(),
    };
    let open: { type: "text" | "thinking"; index: number } | undefined;
    let pending = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stage: Stage | undefined;
    const setStage = (next: Stage, detail?: string) => {
      if (next === stage && next !== "tool") return;
      stage = next;
      options.onStage?.(next, detail);
    };

    const flush = () => {
      if (timer) { clearTimeout(timer); timer = undefined; }
      if (!open || !pending) return;
      const delta = pending;
      pending = "";
      const block = output.content[open.index] as { text?: string; thinking?: string };
      if (open.type === "text") block.text += delta;
      else block.thinking += delta;
      stream.push({ type: open.type === "text" ? "text_delta" : "thinking_delta", contentIndex: open.index, delta, partial: output });
    };
    const close = () => {
      flush();
      if (!open) return;
      const block = output.content[open.index] as { text?: string; thinking?: string };
      stream.push({ type: open.type === "text" ? "text_end" : "thinking_end", contentIndex: open.index, content: open.type === "text" ? block.text : block.thinking, partial: output });
      open = undefined;
    };
    const append = (type: "text" | "thinking", delta: string) => {
      if (!delta) return;
      if (open?.type !== type) {
        close();
        output.content.push(type === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
        open = { type, index: output.content.length - 1 };
        stream.push({ type: type === "text" ? "text_start" : "thinking_start", contentIndex: open.index, partial: output });
        setStage(type === "text" ? "replying" : "thinking");
        pending = delta;
        flush();
        return;
      }
      pending += delta;
      if (!timer) timer = setTimeout(flush, COALESCE_MS);
    };

    const run = async () => {
      const messages = context.messages;
      const rawTools = host.getCurrentTools(messages);
      const tools = projectTools(rawTools);
      const thinking = resolveThinking(model, streamOptions.reasoning);
      const key = streamOptions.sessionId ?? options.defaultKey?.() ?? "default";
      stream.push({ type: "start", partial: output });
      const result = await pool.turn({
        key, messages, model: model.id, thinking, mode, tools, systemPrompt: systemPromptOf(host, messages), signal: streamOptions.signal,
        onText: (delta) => append("text", delta),
        onThinking: (delta) => append("thinking", delta),
        onStage: (next, detail) => setStage(next, detail),
      });
      close();
      output.usage = {
        input: result.usage.input, output: result.usage.output, cacheRead: result.usage.cacheRead, cacheWrite: 0,
        totalTokens: result.usage.input + result.usage.output + result.usage.cacheRead,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
      if (result.kind === "parked") {
        for (const park of result.parks) {
          const toolCall = { type: "toolCall" as const, id: park.callId, name: park.hostName, arguments: park.args };
          output.content.push(toolCall);
          const contentIndex = output.content.length - 1;
          stream.push({ type: "toolcall_start", contentIndex, partial: output });
          stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
        }
        output.stopReason = "toolUse";
      } else {
        output.stopReason = result.stopReason === "max_tokens" ? "length" : "stop";
      }
      result.commit(fingerprint(output));
      remember(model.id, thinking, tools, rawTools);
      stream.push({ type: "done", reason: output.stopReason, message: output });
    };

    run().catch((error: unknown) => {
      close();
      const aborted = isAbortError(error) || streamOptions.signal?.aborted === true;
      output.stopReason = aborted ? "aborted" : "error";
      output.errorMessage = aborted ? "Request was aborted" : error instanceof Error ? error.message : String(error);
      stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: output });
    }).finally(() => {
      setStage("idle");
      stream.end();
    });
    return stream;
  };

  return {
    pool,
    streamSimple,
    prewarm: async (input = {}) => {
      const model = input.model;
      await pool.prewarm({
        ...(model ? { model: model.id, thinking: resolveThinking(model, input.reasoning) } : {}),
        ...(mode ? { mode } : {}),
        ...(input.tools ? { tools: projectTools(input.tools) } : {}),
        ...(input.key ? { key: input.key } : {}),
      });
    },
    close: () => pool.close(),
  };
}
