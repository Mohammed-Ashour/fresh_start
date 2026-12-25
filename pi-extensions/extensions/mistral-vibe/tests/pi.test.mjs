// The Pi adapter: provider registration, lifecycle hooks, and a real Pi AgentSession end to end
// (Pi's agent loop places a steer typed during a tool after its result; Vibe must see it).
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  writeFileSync(join(cache, "models.json"), JSON.stringify({ at: Date.now(), source: "test", models: [
    { id: "fake-one", name: "Fake One", levels: ["off", "low", "high"], contextWindow: 128000 },
    { id: "fake-two", name: "Fake Two", levels: ["low", "high", "max"], contextWindow: 128000 },
  ] }));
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
  assert.deepEqual(provider.getModels().map((m) => m.id), ["fake-one", "fake-two"]);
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

/** A real Pi AgentSession on the fake vibe-acp. `manager` lets a test reopen the same session. */
async function piSession(t, box, { manager, tools = [], systemPrompt = "Test system prompt" } = {}) {
  const root = process.env.PI_CODING_AGENT_DIR;
  const pi = await import(pathToFileURL(join(packageDir, "dist/index.js")));
  let extensions;
  const loader = {
    getExtensions: () => extensions,
    getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt, getSystemPromptSource: () => undefined, getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
    extendResources() {},
    reload: async () => { extensions = await pi.discoverAndLoadExtensions([extDir], root, root); },
  };
  await loader.reload();
  const runtime = await pi.ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "models-cache.json"), refreshOnCreate: false });
  for (const { provider } of extensions.runtime.pendingNativeProviderRegistrations) runtime.registerNativeProvider(provider);
  await runtime.refresh({ allowNetwork: false });
  const sessionManager = manager ?? pi.SessionManager.inMemory(root);
  const { session } = await pi.createAgentSession({
    cwd: root, agentDir: root, modelRuntime: runtime, model: runtime.getModel("mistral-vibe", "fake-one"), resourceLoader: loader,
    sessionManager,
    settingsManager: pi.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }),
    tools: tools.map((tool) => tool.name), customTools: tools, sessionStartEvent: { type: "session_start", reason: manager ? "resume" : "startup" },
  });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: "print", onError: () => {} });
  return { pi, session, runtime, sessionManager };
}

test("real Pi AgentSession: a model switch mid-conversation reaches Vibe as a system prompt update", async (t) => {
  const box = setup(t);
  const { session, runtime } = await piSession(t, box);
  await session.prompt("first", { source: "rpc" });
  await session.setModel(runtime.getModel("mistral-vibe", "fake-two"));
  await session.prompt("second", { source: "rpc" });
  const prompts = box.events("prompt");
  assert.equal(prompts.length, 2);
  // Pi 1.11 patches the <model> section on a switch; 1.7 sends no patch. Whatever Pi added must reach Vibe.
  const patches = session.messages.filter((m) => m.role === "system").slice(1);
  const version = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
  if (!version.startsWith("1.7.")) assert.ok(patches.length > 0, `Pi ${version} patched the system prompt`);
  for (const patch of patches) {
    for (const [name, value] of Object.entries(patch.sections ?? {})) {
      assert.match(prompts[1].text, new RegExp(`<system_update>[\\s\\S]*Updated system prompt section "${name}"`));
      if (value) assert.ok(prompts[1].text.includes(value.trim()), `section ${name} content`);
    }
  }
  if (patches.length > 0) assert.match(prompts[1].text, /Fake Two[\s\S]*second/);
  assert.equal(box.events("sessionNew").length, 1, "no rebuild");
  assert.deepEqual(box.events("config").filter((e) => e.id === "model").map((e) => e.value), ["fake-two"]);
});

test("real Pi AgentSession: reopening the session (restart, /resume) resumes the Vibe session instead of replaying", async (t) => {
  const box = setup(t);
  const first = await piSession(t, box);
  await first.session.prompt("remember PURPLE", { source: "rpc" });
  const entries = first.sessionManager.getEntries().filter((e) => e.type === "custom" && e.customType === "mistral-vibe.session");
  assert.equal(entries.length, 1, "the resume point is stored as a custom session entry");
  first.session.dispose();
  const second = await piSession(t, box, { manager: first.sessionManager });
  await second.session.prompt("what colour?", { source: "rpc" });
  assert.equal(box.events("sessionResume").length, 1);
  const last = box.events("prompt").at(-1).text;
  assert.match(last, /what colour/);
  assert.doesNotMatch(last, /conversation_so_far/, "no replay");
});
