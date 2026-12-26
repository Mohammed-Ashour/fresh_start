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
import { hostLevel, knownModels, resolveThinking, writeHints } from "./discovery.ts";
import { maxCompactThreshold } from "./home.ts";
import { VibePool, type PoolOptions, type Stage } from "./pool.ts";
import { fingerprint, textOf } from "./transcript.ts";
import {
  ZERO_USAGE, type AssistantMsg, type HostApi, type ModelLike, type Msg, type StreamOptionsLike, type ThinkingLevel, type ToolDef,
} from "./types.ts";

/** Deltas inside one block are coalesced for this long; the first delta of a block is sent at once. */
const COALESCE_MS = 24;
/** With stage notes on, a turn that shows nothing for this long gets a "still working" note. */
const HEARTBEAT_MS = 15_000;

export interface CoreOptions extends PoolOptions {
  /** Conversation key when the host passes no `sessionId`. */
  defaultKey?: () => string | undefined;
  /** Vibe agent mode to apply (`MISTRAL_VIBE_MODE`), if any. */
  mode?: string;
  onStage?: (stage: Stage, detail?: string) => void;
  /**
   * Show what happens inside Vibe as short thinking notes in the reply ("Vibe: searching tools"):
   * its own steps, a refused Vibe tool, its compaction, a changed thinking level, and a note when a
   * turn has shown nothing for 15 s. For hosts without a provider status line (Pi Roam). Thinking is
   * not part of the transcript fingerprint, so notes never cause a replay.
   */
  stageNotes?: boolean;
  /** Silence before a "still working" note (with `stageNotes`). Default 15 s. */
  heartbeatMs?: number;
  /** One-time notices for the user when `stageNotes` is off (the thinking level Vibe really uses). */
  onNotice?: (message: string) => void;
  /** Persist last model/thinking/tools for the next start's prewarm. Default on. */
  persistHints?: boolean;
}

/** The note shown for a stage with a detail, or undefined for plain progress stages. */
export function stageNote(stage: Stage, detail?: string): string | undefined {
  const what = detail?.trim().replace(/\s+/g, " ").slice(0, 160);
  if (!what) return undefined;
  if (stage === "tool") return `Vibe: ${what}`;
  if (stage === "blocked") return `Vibe: refused its own tool ${what} (only host tools run)`;
  if (stage === "compacting") return `Vibe: ${what}`;
  return undefined;
}

/** "Vibe uses low thinking" when the model lacks the requested level, else undefined. */
export function thinkingNotice(model: Pick<ModelLike, "name" | "id" | "reasoning">, requested: ThinkingLevel | undefined, value: string | undefined): string | undefined {
  if (!model.reasoning || !requested || value === undefined) return undefined;
  const effective = hostLevel(value) ?? value;
  if (effective === requested) return undefined;
  return `Vibe: ${model.name || model.id} has no ${requested} thinking; using ${effective}.`;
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
    try { appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), event, ...data })}\n`, { mode: 0o600 }); } catch { /* ignore */ }
  };
}

/** One cleanup registration per process: a new core (Pi's /new, /resume, reload) replaces the old one's. */
const CLEANUP_SLOT = Symbol.for("mistral-vibe.session-cleanup");
type CleanupSlot = { pools: Set<VibePool>; registered?: boolean };

/** ACP stop reasons to host stop reasons. A refusal is an error the user should see. */
export function hostStopReason(stopReason: string): "stop" | "length" {
  if (stopReason === "refusal") throw new Error("Mistral Vibe refused to continue this request.");
  return stopReason === "max_tokens" ? "length" : "stop";
}

/** The system prompt to send, and whether the host composed it from every system message. */
function systemPromptOf(host: HostApi, messages: readonly Msg[]): { systemPrompt: string; systemPromptComposed: boolean } {
  if (host.getCurrentSystemPrompt) {
    try { return { systemPrompt: host.getCurrentSystemPrompt(messages), systemPromptComposed: true }; } catch { /* fall through */ }
  }
  const first = messages.find((m) => m.role === "system");
  return { systemPrompt: first ? textOf(first.content) : "", systemPromptComposed: false };
}

export function createVibeCore(host: HostApi, options: CoreOptions = {}): VibeCore {
  const env = options.env ?? process.env;
  const pool = new VibePool({
    ...options,
    debug: options.debug ?? debugSink(env),
    renderSystem: options.renderSystem ?? (host.renderSystemMessageUpdate ? (message) => host.renderSystemMessageUpdate!(message) : undefined),
    // Stage Vibe's compaction threshold at its maximum for every known model, so the host compacts first.
    compactThresholds: options.compactThresholds ?? (() => knownModels(env)
      .map((m) => [m.id, maxCompactThreshold(m.contextWindow)] as const)
      .filter((pair): pair is readonly [string, number] => pair[1] !== undefined)),
  });
  const mode = options.mode ?? (env.MISTRAL_VIBE_MODE?.trim() || undefined);
  let lastHints = "";
  const noticed = new Set<string>();
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;

  // Pi and Roam call this when a session is disposed. Registered once per host module and pointed at
  // the live cores, so callbacks over closed pools do not pile up across /new, /resume and reloads.
  const slots = globalThis as unknown as Record<symbol, WeakMap<object, CleanupSlot> | undefined>;
  const registry = (slots[CLEANUP_SLOT] ??= new WeakMap());
  const hostKey = (host.registerSessionResourceCleanup ?? host) as object;
  let slot = registry.get(hostKey);
  if (!slot) { slot = { pools: new Set() }; registry.set(hostKey, slot); }
  slot.pools.add(pool);
  if (!slot.registered && host.registerSessionResourceCleanup) {
    slot.registered = true;
    const target = slot;
    host.registerSessionResourceCleanup((sessionId) => {
      if (!sessionId) return;
      for (const live of target.pools) if (live.knows(sessionId)) void live.release(sessionId).catch(() => undefined);
    });
  }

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
    let lastNote = "";
    let lastShown = Date.now();
    let finished = false;
    const setStage = (next: Stage, detail?: string) => {
      if (next === stage && next !== "tool" && next !== "blocked") return;
      stage = next;
      options.onStage?.(next, detail);
      const text = options.stageNotes ? stageNote(next, detail) : undefined;
      if (text) note(text);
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
    /** A short thinking line of our own, on a line of its own; repeats in a row are dropped. */
    const note = (text: string) => {
      if (finished || text === lastNote) return;
      let lead = "";
      if (open?.type === "thinking") {
        const block = output.content[open.index] as { thinking?: string };
        const sofar = `${block.thinking ?? ""}${pending}`;
        if (sofar && !sofar.endsWith("\n")) lead = "\n";
      }
      append("thinking", `${lead}${text}\n`);
      lastNote = text;
    };
    const append = (type: "text" | "thinking", delta: string) => {
      if (!delta) return;
      lastShown = Date.now();
      lastNote = "";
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
      const oneShot = streamOptions.cacheRetention === "none";
      const key = streamOptions.sessionId ?? options.defaultKey?.() ?? "default";
      stream.push({ type: "start", partial: output });
      const notice = thinkingNotice(model, streamOptions.reasoning, thinking);
      if (notice && !noticed.has(`${key}\u0000${notice}`)) {
        noticed.add(`${key}\u0000${notice}`);
        if (options.stageNotes) note(notice);
        else options.onNotice?.(notice.replace(/^Vibe: /, "Mistral Vibe: "));
      }
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      if (options.stageNotes && heartbeatMs > 0) {
        const started = Date.now();
        heartbeat = setInterval(() => {
          if (Date.now() - lastShown < heartbeatMs) return;
          note(`Vibe: still working (${Math.round((Date.now() - started) / 1000)}s)`);
        }, Math.max(50, Math.min(heartbeatMs, 1000)));
        (heartbeat as { unref?: () => void }).unref?.();
      }
      const result = await pool.turn({
        key, messages, model: model.id, thinking, mode, tools, ...systemPromptOf(host, messages), signal: streamOptions.signal, oneShot,
        onText: (delta) => append("text", delta),
        onThinking: (delta) => append("thinking", delta),
        onStage: (next, detail) => setStage(next, detail),
      }).finally(() => {
        if (heartbeat) clearInterval(heartbeat);
        finished = true;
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
        output.stopReason = hostStopReason(result.stopReason);
      }
      result.commit(fingerprint(output));
      if (!oneShot) remember(model.id, thinking, tools, rawTools);
      stream.push({ type: "done", reason: output.stopReason, message: output });
    };

    run().catch((error: unknown) => {
      finished = true;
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
    close: async () => {
      slot?.pools.delete(pool);
      await pool.close();
    },
  };
}
