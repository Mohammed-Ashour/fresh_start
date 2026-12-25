// The Roam side of the provider: the shared core with pi-ai taken from Roam's worker API (never a
// second bundled pi-ai), plus the prewarm decision from the session's model settings.
import * as ai from "@earendil-works/pi-roam/v1/worker";
import {
  BASE_URL, createVibeCore, discoverModels, findVibeAcp, knownModels, readHints, toHostModel,
  type CoreOptions, type HostApi, type ModelLike, type ThinkingLevel, type VibeCore,
} from "../core/index.ts";

export const PROVIDER_ID = "mistral-vibe";

export interface ModelChoiceLike { provider: string; model: string; thinking: string }
export interface SettingsLike {
  known: boolean;
  ended?: boolean;
  model?: ModelChoiceLike | null;
  conversations?: ReadonlyMap<unknown, { model?: ModelChoiceLike | null }>;
}

/** The Vibe model to prewarm for: the session's (or a conversation's) choice when it is one of our providers. */
export function warmChoice(settings: SettingsLike | null | undefined, ours: ReadonlySet<string>): ModelChoiceLike | undefined {
  if (!settings || !settings.known || settings.ended || ours.size === 0) return undefined;
  if (settings.model && ours.has(settings.model.provider)) return settings.model;
  for (const entry of settings.conversations?.values() ?? []) {
    if (entry.model && ours.has(entry.model.provider)) return entry.model;
  }
  return undefined;
}

export interface RoamRuntime {
  core: VibeCore;
  provider: ReturnType<typeof ai.createProvider>;
  /** Prewarm when the settings name one of our providers. */
  follow(settings: SettingsLike | null | undefined, ours: ReadonlySet<string>): void;
  close(): Promise<void>;
}

export function createRoamRuntime(options: CoreOptions = {}): RoamRuntime {
  // Roam has no provider status line: Vibe-internal steps and long waits show as thinking notes.
  const core = createVibeCore(ai as unknown as HostApi, { clientName: "pi-roam", clientVersion: "mistral-vibe", stageNotes: true, ...options });
  const env = options.env ?? process.env;
  const toModels = () => knownModels(env).map((info) => toHostModel(info, PROVIDER_ID));
  const streamSimple = (model: unknown, context: unknown, streamOptions?: unknown) =>
    core.streamSimple(model as ModelLike, context as { messages: never[] }, streamOptions as never);
  const provider = ai.createProvider({
    id: PROVIDER_ID,
    name: "Mistral Vibe (fast ACP)",
    baseUrl: BASE_URL,
    auth: {
      apiKey: {
        name: "Mistral Vibe CLI",
        async check() {
          return findVibeAcp(env) ? { type: "api_key" as const, source: "Mistral Vibe CLI (vibe-acp)" } : undefined;
        },
        async resolve({ signal }) {
          signal?.throwIfAborted();
          return { auth: { apiKey: "external-process" }, source: "Mistral Vibe CLI (vibe-acp)" };
        },
      },
    },
    models: toModels() as never,
    async fetchModels({ signal, force }) {
      return (await discoverModels({ env, signal, force: force === true })).map((info) => toHostModel(info, PROVIDER_ID)) as never;
    },
    api: { stream: streamSimple as never, streamSimple: streamSimple as never },
  });
  let warmed = "";
  return {
    core,
    provider,
    follow(settings, ours) {
      const choice = warmChoice(settings, ours);
      if (!choice || env.MISTRAL_VIBE_NO_PREWARM === "1") return;
      const key = `${choice.model}\u0000${choice.thinking}`;
      if (key === warmed) return;
      warmed = key;
      const info = knownModels(env).find((m) => m.id === choice.model) ?? { id: choice.model, name: choice.model, levels: [] };
      const hints = readHints(env);
      void core.prewarm({
        model: toHostModel(info, PROVIDER_ID),
        reasoning: choice.thinking as ThinkingLevel,
        // Roam's tools are known only at the first request: start from the last set seen.
        tools: hints.tools,
      }).catch(() => undefined);
    },
    close: () => core.close(),
  };
}
