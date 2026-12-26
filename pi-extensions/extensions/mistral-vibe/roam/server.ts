// Server facet: the model catalog. Start-up reads the disk-cached catalog synchronously (no
// process spawned on the critical path); discovery refreshes it in the background.
import {
  constant, defineFacet, invalid, method, obj, unknown,
  type EpochMs, type JsonValue,
} from "@earendil-works/pi-roam/v1";
import {
  type ModelCatalog, ModelId, type ModelInfo, ModelProviderInfo, ModelsRefreshedAt, type ProviderTypeId,
} from "@earendil-works/pi-roam/v1/providers";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions, ModelRows, modelRows } from "@earendil-works/pi-roam/v1/server/providers";
import { cacheFile, discoverModels, knownModels, readCache, toHostModel, type VibeModelInfo } from "../core/index.ts";
import { VibeModels } from "./contract.ts";
import { messages } from "./messages.ts";
import { vibePlugin } from "./plugin.ts";

export const PROVIDER_ID = "mistral-vibe";

const Offered = vibePlugin.local("offered", {
  version: 1,
  params: {},
  members: {
    rows: ModelRows,
    info: ModelProviderInfo,
    refreshedAt: ModelsRefreshedAt,
    definition: method(obj({ model: ModelId }), unknown()),
    refresh: method(obj({})),
  },
});

export interface Discovery {
  /** Synchronous start-up read (disk cache or Vibe's catalog cache). */
  initial(): { models: VibeModelInfo[]; at?: number };
  /** Refresh; `force` skips the disk cache's TTL. */
  refresh(force: boolean): Promise<VibeModelInfo[]>;
}

export const defaultDiscovery: Discovery = {
  initial: () => ({ models: knownModels(), at: readCache(cacheFile())?.at }),
  refresh: (force) => discoverModels({ force }),
};

export function createServer(discovery: Discovery = defaultDiscovery) {
  return defineFacet((host, self) => {
    host.serve(Offered, (_params, object) => {
      const start = discovery.initial();
      const models = object.writable<readonly VibeModelInfo[]>(start.models);
      const catalog = object.writable<ModelCatalog>({ kind: "listed" });
      const refreshedAt = object.writable<ModelsRefreshedAt>(start.at ? { kind: "refreshed", at: start.at as EpochMs } : { kind: "never" });
      let pending: Promise<void> | undefined;
      const refresh = (force: boolean) => {
        if (pending) return pending;
        pending = (async () => {
          try {
            const next = await discovery.refresh(force);
            if (next.length > 0 || models.value.length === 0) models.set(next);
            catalog.set(next.length > 0 || models.value.length > 0 ? { kind: "listed" } : { kind: "failed", message: messages.message("discoveryFailed"), details: "" });
            refreshedAt.set({ kind: "refreshed", at: Date.now() as EpochMs });
          } catch {
            // Keep what the cache had; only an empty catalog is a failure.
            if (models.value.length === 0) {
              catalog.set({ kind: "failed", message: messages.message("discoveryFailed"), details: "Run `vibe` once to sign in, then refresh models." });
            }
          } finally {
            pending = undefined;
          }
        })();
        return pending;
      };
      object.open(async () => {
        // Never block the server's start on discovery.
        void refresh(false);
        return null;
      }, () => undefined);
      return {
        rows: modelRows(object, object.derive([models], ([all]): ModelInfo[] => all.map((m) => {
          const model = toHostModel(m, PROVIDER_ID);
          return {
            model: m.id as ModelId, name: m.name, reasoning: model.reasoning,
            contextWindow: model.contextWindow, cost: model.cost,
          };
        }))),
        info: object.derive([catalog], ([value]): ModelProviderInfo => ({
          providerType: "mistral-vibe" as ProviderTypeId,
          providerName: "Mistral Vibe (fast ACP)",
          method: "oauth",
          status: value.kind === "listed" ? "signedIn" : "signInAgain",
          catalog: value,
        })),
        refreshedAt: object.derive([refreshedAt], ([value]) => value),
        definition: async ({ model }) => {
          const info = models.value.find((m) => m.id === model);
          return info ? (toHostModel(info, PROVIDER_ID) as unknown as JsonValue) : null;
        },
        refresh: async () => {
          await refresh(true);
          return null;
        },
      };
    });

    thingServer(host, VibeModels, {
      implement: ({ self: object }) => {
        const offered = object.get(Offered, {});
        return {
          info: offered.info,
          models: object.list("models", offered.rows).value,
          modelsRefreshedAt: offered.refreshedAt,
          // Roam must never replay a request to keep a cache warm: that would cost a Vibe turn.
          promptCache: constant({ retention: "short" as const, warm: false }),
          authorize: async () => ({ auth: {}, source: "Local vibe-acp (Mistral Vibe CLI sign-in)" }),
          signInAgain: async () => { throw invalid("args", "Sign in by running `vibe` in a terminal, then refresh models here."); },
          refreshModels: async (_args, ctx) => { await offered.refresh({}, ctx); return null; },
          setPromptCache: async () => ({ retention: "short" as const, warm: false }),
        };
      },
    });

    self.contribute(ModelDefinitions, [{
      kind: VibeModels.name,
      definition: async (_thing, model, ctx) => {
        const offered = await ctx.get(Offered, {});
        return ((await offered.definition({ model }, ctx)) ?? undefined) as JsonValue | undefined;
      },
      typed: async () => [],
    }]);
  });
}

export default createServer();
