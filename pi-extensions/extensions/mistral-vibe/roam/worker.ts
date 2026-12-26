// Worker facet (one per Roam session worker): contributes the provider code and prewarms a
// vibe-acp session as soon as the session's settings pick one of our models.
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { SessionSettings, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { VibeModels } from "./contract.ts";
import { vibePlugin } from "./plugin.ts";
import { createRoamRuntime, type RoamRuntime, type SettingsLike } from "./runtime.ts";

export default defineFacet((host, self) => {
  let ours: ReadonlySet<string> = new Set();
  let runtime: RoamRuntime | undefined;
  let latest: SettingsLike | null | undefined;
  // Which held things are ours: a ModelChoice names its provider by thing id.
  thingHarness(self, VibeModels, (things) => {
    ours = new Set(things.map((held) => String(held.thing)));
    runtime?.follow(latest, ours);
    return {};
  });
  contribute(host, vibePlugin.id("runtime"), (object) => {
    const settings = object.registry(SessionSettings);
    const created = createRoamRuntime();
    runtime = created;
    const follow = () => {
      latest = (settings.value ?? null) as SettingsLike | null;
      created.follow(latest, ours);
    };
    object.on(settings, follow);
    object.open(async () => {
      follow();
      return created;
    }, (value) => value.close());
    object.contribute(ModelProviderCode, [{ kind: VibeModels.name, load: async () => created.provider }]);
  });
});
