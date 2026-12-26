import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { VibeModels } from "../contract.ts";
import { vibePlugin } from "../plugin.ts";
import { createServer, type Discovery } from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const fake = { id: "fake-one", name: "Fake One", levels: ["low", "high", "max"], contextWindow: 128000 };

test("the cached catalog is served at once and discovery runs in the background", async () => {
  let refreshes = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const discovery: Discovery = {
    initial: () => ({ models: [fake], at: 1 }),
    refresh: async () => { refreshes++; await gate; return [fake, { ...fake, id: "fake-two", name: "Fake Two" }]; },
  };
  const k = await kindServer({ name: vibePlugin.name, root: ROOT, server: createServer(discovery) }, VibeModels, context);
  try {
    const owner = await k.person("Owner");
    const thing = await k.thingIn(k.pi);
    await k.holding(owner, k.pi, thing, async (ref, ctx) => {
      await until(ref.models, (value) => value.rows.length === 1, within("cached models", ctx));
      assert.equal(ref.models.value.rows[0]?.model, "fake-one");
      assert.equal(ref.models.value.rows[0]?.reasoning, true);
      assert.equal(ref.promptCache.value.warm, false);
      assert.equal(ref.info.value.status, "signedIn");
      assert.equal(refreshes, 1, "discovery started but did not block start-up");
      release();
      await until(ref.models, (value) => value.rows.length === 2, within("refreshed models", ctx));
    });
  } finally { await k.close(); }
});

test("an empty cache plus failed discovery is a failed catalog without the raw error", async () => {
  const discovery: Discovery = { initial: () => ({ models: [] }), refresh: async () => { throw new Error("secret-sentinel"); } };
  const k = await kindServer({ name: vibePlugin.name, root: ROOT, server: createServer(discovery) }, VibeModels, context);
  try {
    const owner = await k.person("Owner");
    const thing = await k.thingIn(k.pi);
    await k.holding(owner, k.pi, thing, async (ref, ctx) => {
      await until(ref.info, (value) => value.catalog.kind === "failed", within("failed catalog", ctx));
      assert.equal(ref.models.value.rows.length, 0);
      assert.ok(!JSON.stringify(ref.info.value).includes("secret-sentinel"));
    });
  } finally { await k.close(); }
});
