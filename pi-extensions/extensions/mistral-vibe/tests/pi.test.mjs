// The Pi adapter: provider registration, lifecycle hooks, and a real Pi AgentSession end to end
// (Pi's agent loop places a steer typed during a tool after its result; Vibe must see it).
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { extDir, fakeAgent, jiti, packageDir, sandbox } from "./helpers.mjs";

chmodSync(fakeAgent, 0o755);

function useEnv(t, values) {
  const saved = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function setup(t) {
  const box = sandbox(t);
  const cache = join(box.root, "cache");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "models.json"), JSON.stringify({ at: Date.now(), source: "test", models: [{ id: "fake-one", name: "Fake One", levels: ["off", "low", "high"], contextWindow: 128000 }] }));
  useEnv(t, {
    VIBE_ACP_BIN: fakeAgent, VIBE_HOME: box.source, MISTRAL_VIBE_CACHE_DIR: cache, FAKE_LOG: box.log, MISTRAL_VIBE_SPARE: "0",
    PI_CODING_AGENT_DIR: join(box.root, "agent"),
  });
  mkdirSync(join(box.root, "agent"), { recursive: true });
  return box;
}

test("registers the mistral-vibe provider with cached models and never lets Pi warm its cache", async (t) => {
  setup(t);
  const extension = (await jiti.import(join(extDir, "index.ts"))).default;
  const handlers = new Map();
  let provider;
  extension({
    registerProvider: (p) => { provider = p; },
    on: (name, handler) => handlers.set(name, handler),
    getActiveTools: () => [],
    getAllTools: () => [],
    getThinkingLevel: () => "high",
  });
  assert.equal(provider.id, "mistral-vibe");
  assert.deepEqual(provider.getModels().map((m) => m.id), ["fake-one"]);
  for (const name of ["session_start", "model_select", "thinking_level_select", "session_shutdown", "cache_warming_decision"]) {
    assert.ok(handlers.has(name), name);
  }
  assert.deepEqual(handlers.get("cache_warming_decision")({}, { model: { provider: "mistral-vibe" } }), { action: "stop" });
  assert.equal(handlers.get("cache_warming_decision")({}, { model: { provider: "openai" } }), undefined);
});

test("session_start prewarms a vibe-acp process for a Vibe model, and shutdown stops it", async (t) => {
  const box = setup(t);
  const extension = (await jiti.import(join(extDir, "index.ts"))).default;
  const handlers = new Map();
  let provider;
  extension({
    registerProvider: (p) => { provider = p; },
    on: (name, handler) => handlers.set(name, handler),
    getActiveTools: () => ["read"],
    getAllTools: () => [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }],
    getThinkingLevel: () => "medium",
  });
  const ctx = { hasUI: false, model: provider.getModels()[0], sessionManager: { getSessionId: () => "pi-session" } };
  handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
  const end = Date.now() + 5000;
  while (box.events("config").length < 1 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  // The fake starts on fake-one/high: only thinking changes (medium rounds down to low).
  assert.deepEqual(box.events("config").map((e) => [e.id, e.value]), [["thinking", "low"]]);
  assert.equal(box.events("sessionNew").length, 1, "the session exists before any prompt");
  assert.deepEqual(box.events("listed")[0].tools[0], "read");
  await handlers.get("session_shutdown")({ type: "session_shutdown" }, ctx);
});

test("real Pi AgentSession: a steer typed while a Vibe-requested tool runs reaches Vibe", async (t) => {
  const box = setup(t);
  const root = process.env.PI_CODING_AGENT_DIR;
  const pi = await import(pathToFileURL(join(packageDir, "dist/index.js")));
  const { Type } = await import(pathToFileURL(join(packageDir, "node_modules/typebox/build/index.mjs"))).catch(() => ({ Type: undefined }));
  let extensions;
  const loader = {
    getExtensions: () => extensions,
    getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => "Test system prompt", getSystemPromptSource: () => undefined, getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
    extendResources() {},
    reload: async () => { extensions = await pi.discoverAndLoadExtensions([extDir], root, root); },
  };
  await loader.reload();
  assert.deepEqual(extensions.errors, []);
  const runtime = await pi.ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "models-cache.json"), refreshOnCreate: false });
  for (const { provider } of extensions.runtime.pendingNativeProviderRegistrations) runtime.registerNativeProvider(provider);
  await runtime.refresh({ allowNetwork: false });
  const model = runtime.getModel("mistral-vibe", "fake-one");
  assert.ok(model, "the model is in Pi's registry");
  let session;
  const probe = {
    name: "probe", label: "Probe", description: "A test tool.",
    parameters: Type ? Type.Object({ n: Type.Optional(Type.Number()) }) : { type: "object", properties: { n: { type: "number" } } },
    async execute() {
      await session.steer("STEER-TOKEN: use port 9000");
      return { content: [{ type: "text", text: "probe-ok" }], details: {} };
    },
  };
  ({ session } = await pi.createAgentSession({
    cwd: root, agentDir: root, modelRuntime: runtime, model, resourceLoader: loader,
    sessionManager: pi.SessionManager.inMemory(root),
    settingsManager: pi.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }),
    tools: ["probe"], customTools: [probe], sessionStartEvent: { type: "session_start", reason: "startup" },
  }));
  t.after(() => session.dispose());
  const errors = [];
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
  await session.prompt("please USE_TOOL:probe", { source: "rpc" });
  const last = session.messages.at(-1);
  assert.equal(last.role, "assistant");
  assert.equal(last.stopReason, "stop", last.errorMessage);
  const results = box.events("toolResult");
  assert.equal(results.length, 1);
  assert.match(results[0].text, /^probe-ok[\s\S]*STEER-TOKEN/, "the steer rode on the tool result into the running Vibe prompt");
  assert.deepEqual(errors, []);
});
