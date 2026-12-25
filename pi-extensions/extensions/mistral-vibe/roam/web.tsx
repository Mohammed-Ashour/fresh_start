import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { PlugConnectIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { VibeModels } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  thingPage(self, VibeModels, { title: messages.message("title"), icon: PlugConnectIcon, views: [] });
});
