import { vibePlugin } from "./plugin.ts";

export const messages = vibePlugin.messages({
  en: {
    title: "Mistral Vibe (fast ACP)",
    discoveryFailed: "No Mistral Vibe models found. Install Mistral Vibe and sign in with `vibe`, then refresh models.",
    signIn: "Sign in by running `vibe` in a terminal, then refresh models here.",
  },
});
