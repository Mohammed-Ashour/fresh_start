import { obj } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { vibePlugin } from "./plugin.ts";

/** One seeded provider per Pi: the local vibe-acp's models. */
export const VibeModels = vibePlugin.thing("models", {
  implements: ModelProvider,
  version: 1,
  ticks: {},
  input: obj({}),
  seed: { name: "Mistral Vibe (fast ACP)", input: {} },
});
