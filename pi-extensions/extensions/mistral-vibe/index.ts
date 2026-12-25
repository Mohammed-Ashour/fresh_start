/**
 * mistral-vibe: Mistral Vibe models in Pi's model picker over ACP (vibe-acp), built for speed.
 *
 * - Provider id `mistral-vibe` (does not clash with pi-vibe-acp's `vibe`).
 * - Prewarms a vibe-acp process with a configured session on session start, model and thinking
 *   changes, and keeps a spare, so turns skip Vibe's 2.5-10 s start-up.
 * - Every Vibe action runs as a Pi tool call (bridge-only), and messages typed while Vibe works are
 *   delivered at its next step.
 *
 * The host-agnostic engine lives in ./core and is shared with the Pi Roam plugin in ./roam.
 */

import * as ai from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  BASE_URL, createVibeCore, discoverModels, findVibeAcp, knownModels, toHostModel,
  type HostApi, type ModelLike, type Stage, type ThinkingLevel, type VibeCore,
} from "./core/index.ts";

export const PROVIDER_ID = "mistral-vibe";
const STATUS_KEY = "mistral-vibe";

const STAGE_TEXT: Partial<Record<Stage, string>> = {
  starting: "vibe · starting",
  thinking: "vibe · thinking",
  replying: "vibe · replying",
  tool: "vibe · tool",
};

export default function mistralVibe(pi: ExtensionAPI): void {
  let core: VibeCore | undefined;
  let ctxRef: ExtensionContext | undefined;
  let sessionKey: string | undefined;
  let shownStage: string | undefined;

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
    prewarm(ctx, ctx.model as ModelLike | undefined);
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
