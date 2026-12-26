/**
 * mistral-vibe: Mistral Vibe models in Pi's model picker over ACP (vibe-acp), built for speed.
 *
 * - Provider id `mistral-vibe` (does not clash with pi-vibe-acp's `vibe`).
 * - Prewarms a vibe-acp process with a configured session on session start, model and thinking
 *   changes, and keeps a spare, so turns skip Vibe's 2.5-10 s start-up.
 * - Every Vibe action runs as a Pi tool call (bridge-only), and messages typed while Vibe works are
 *   delivered at its next step.
 *
 * - Remembers each conversation's Vibe session in a small custom session entry, so a Pi restart,
 *   /reload or /resume continues the same Vibe session (session/resume) instead of replaying.
 *
 * The host-agnostic engine lives in ./core and is shared with the Pi Roam plugin in ./roam.
 */

import * as ai from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  BASE_URL, createVibeCore, discoverModels, findVibeAcp, knownModels, toHostModel,
  type HostApi, type ModelLike, type ResumePoint, type Stage, type ThinkingLevel, type VibeCore,
} from "./core/index.ts";

export const PROVIDER_ID = "mistral-vibe";
const STATUS_KEY = "mistral-vibe";
/** Custom session entry holding a conversation's Vibe resume point. Not sent to any model. */
export const RESUME_ENTRY = "mistral-vibe.session";

interface ResumeEntryData extends ResumePoint { v: 1; piSession: string }

interface EntryLike { type?: string; customType?: string; data?: unknown }

function resumeData(entry: EntryLike): ResumeEntryData | undefined {
  if (entry.type !== "custom" || entry.customType !== RESUME_ENTRY) return undefined;
  const data = entry.data as Partial<ResumeEntryData> | undefined;
  if (!data || data.v !== 1 || typeof data.sessionId !== "string" || typeof data.hash !== "string" || typeof data.count !== "number" || typeof data.piSession !== "string") return undefined;
  return data as ResumeEntryData;
}

/**
 * The resume point for this Pi session: the newest entry on the current branch, written by this
 * same Pi session (a /fork gets a new id and replays: the original may still be using that Vibe
 * session), and still the furthest point of its Vibe session anywhere in the file.
 */
export function findResumePoint(branch: readonly EntryLike[], all: readonly EntryLike[], piSession: string): ResumePoint | undefined {
  let latest: ResumeEntryData | undefined;
  for (let i = branch.length - 1; i >= 0 && !latest; i--) latest = resumeData(branch[i]!);
  if (!latest || latest.piSession !== piSession) return undefined;
  for (const entry of all) {
    const other = resumeData(entry);
    if (other && other.sessionId === latest.sessionId && other.count > latest.count) return undefined;
  }
  return { ...(latest.direct === true ? { direct: true } : {}), sessionId: latest.sessionId, count: latest.count, hash: latest.hash };
}

const STAGE_TEXT: Partial<Record<Stage, string>> = {
  starting: "vibe · starting",
  thinking: "vibe · thinking",
  replying: "vibe · replying",
  tool: "vibe · tool",
  blocked: "vibe · refused a Vibe tool",
  compacting: "vibe · compacting",
};

export default function mistralVibe(pi: ExtensionAPI): void {
  let core: VibeCore | undefined;
  let ctxRef: ExtensionContext | undefined;
  let sessionKey: string | undefined;
  let shownStage: string | undefined;
  let lastSaved: string | undefined;

  const status = (stage: Stage) => {
    const text = STAGE_TEXT[stage];
    if (text === shownStage || !ctxRef?.hasUI) return;
    shownStage = text;
    try { ctxRef.ui.setStatus(STATUS_KEY, text); } catch { /* UI gone */ }
  };

  // No process starts in the factory (Pi's rule); the core is made at first use.
  const getCore = (): VibeCore => {
    core ??= createVibeCore(ai as unknown as HostApi, {
      clientName: "pi",
      clientVersion: "mistral-vibe",
      defaultKey: () => sessionKey,
      onStage: status,
      onNotice: (message) => {
        if (ctxRef?.hasUI) { try { ctxRef.ui.notify(message, "info"); } catch { /* UI gone */ } }
      },
      onWarning: (message) => {
        if (ctxRef?.hasUI) { try { ctxRef.ui.notify(message, "warning"); return; } catch { /* UI gone */ } }
        process.emitWarning(message, { code: "MISTRAL_VIBE_CONFIG" });
      },
    });
    return core;
  };

  const activeTools = () => {
    const active = new Set(pi.getActiveTools());
    return pi.getAllTools().filter((tool) => active.has(tool.name));
  };

  const prewarm = (ctx: ExtensionContext, model: ModelLike | undefined, reasoning?: ThinkingLevel) => {
    if (process.env.MISTRAL_VIBE_NO_PREWARM === "1") return;
    if (!model || model.provider !== PROVIDER_ID) return;
    ctxRef = ctx;
    void getCore().prewarm({
      model,
      reasoning: reasoning ?? (pi.getThinkingLevel() as ThinkingLevel),
      tools: activeTools(),
      key: sessionKey,
    }).catch(() => undefined);
  };

  const toModels = (infos: ReturnType<typeof knownModels>) => infos.map((info) => toHostModel(info, PROVIDER_ID));

  const streamSimple = (model: unknown, context: unknown, options?: unknown) =>
    getCore().streamSimple(model as ModelLike, context as { messages: never[] }, options as never);

  const provider = ai.createProvider({
    id: PROVIDER_ID,
    name: "Mistral Vibe (fast ACP)",
    baseUrl: BASE_URL,
    auth: {
      apiKey: {
        name: "Mistral Vibe CLI",
        async check() {
          return findVibeAcp() ? { type: "api_key" as const, source: "Mistral Vibe CLI (vibe-acp)" } : undefined;
        },
        async resolve({ signal }) {
          signal?.throwIfAborted();
          return { auth: { apiKey: "external-process" }, source: "Mistral Vibe CLI (vibe-acp)" };
        },
      },
    },
    // The disk-cached catalog shows models immediately; fetchModels refreshes in the background.
    models: toModels(knownModels()) as never,
    async fetchModels({ signal, force }) {
      return toModels(await discoverModels({ signal, force: force === true })) as never;
    },
    api: { stream: streamSimple as never, streamSimple: streamSimple as never },
  });
  pi.registerProvider(provider);

  pi.on("session_start", (_event, ctx) => {
    ctxRef = ctx;
    sessionKey = ctx.sessionManager.getSessionId();
    lastSaved = undefined;
    const manager = ctx.sessionManager as unknown as { getBranch?: () => EntryLike[]; getEntries?: () => EntryLike[] };
    if (typeof manager.getBranch === "function" && typeof manager.getEntries === "function") {
      try {
        const point = findResumePoint(manager.getBranch(), manager.getEntries(), sessionKey);
        if (point) {
          getCore().pool.seed(sessionKey, point);
          lastSaved = `${point.sessionId}:${point.count}:${point.hash}`;
        }
      } catch { /* an unreadable session only costs a replay */ }
    }
    prewarm(ctx, ctx.model as ModelLike | undefined);
  });
  // After each run, remember where the Vibe session stands (only when it moved).
  pi.on("agent_end", () => {
    if (!core || !sessionKey || typeof pi.appendEntry !== "function") return;
    const point = core.pool.resumePoint(sessionKey);
    if (!point) return;
    const signature = `${point.sessionId}:${point.count}:${point.hash}`;
    if (signature === lastSaved) return;
    lastSaved = signature;
    try {
      pi.appendEntry<ResumeEntryData>(RESUME_ENTRY, { v: 1, piSession: sessionKey, ...point });
    } catch { /* persistence is an optimisation */ }
  });
  pi.on("model_select", (event, ctx) => {
    prewarm(ctx, event.model as ModelLike);
  });
  pi.on("thinking_level_select", (event, ctx) => {
    prewarm(ctx, ctx.model as ModelLike | undefined, event.level as ThinkingLevel);
  });
  pi.on("session_shutdown", async () => {
    const current = core;
    core = undefined;
    shownStage = undefined;
    if (ctxRef?.hasUI) { try { ctxRef.ui.setStatus(STATUS_KEY, undefined); } catch { /* UI gone */ } }
    await current?.close();
  });
  // Pi's cache warmer replays the last request, which would cost a Vibe turn: never warm these models.
  pi.on("cache_warming_decision", (_event, ctx) => (ctx.model?.provider === PROVIDER_ID ? { action: "stop" } : undefined));
}
