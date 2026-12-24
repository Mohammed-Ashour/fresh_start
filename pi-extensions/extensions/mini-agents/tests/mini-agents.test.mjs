import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { getEventListeners } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, mock, test } from "node:test";
import { pathToFileURL } from "node:url";

// Standalone Pi binaries do not contain importable SDK files. Point PI_PACKAGE_DIR
// at an npm SDK installation when testing alongside a standalone binary.
const binary = process.env.PI_BIN || (process.env.PATH || "").split(":")
  .map((directory) => join(directory, "pi")).find(existsSync);
if (!process.env.PI_PACKAGE_DIR && !binary) throw new Error("Set PI_PACKAGE_DIR to Pi's npm package or PI_BIN to its CLI.");
let host = process.env.PI_PACKAGE_DIR || dirname(realpathSync(binary));
while (!existsSync(join(host, "dist/index.js"))) {
  const parent = dirname(host);
  if (parent === host) throw new Error("Cannot locate Pi's SDK. Set PI_PACKAGE_DIR to an npm installation of @earendil-works/pi-coding-agent.");
  host = parent;
}
const temporary = mkdtempSync(join(tmpdir(), "mini-agents-test-"));
after(() => rmSync(temporary, { recursive: true, force: true }));
const corePath = join(host, "dist/index.js");
const core = await import(pathToFileURL(corePath));
const requirePi = createRequire(join(host, "package.json"));
// Resolve from Pi's dependency search paths, including npm's hoisted layout.
const dependencyPath = (name) => {
  const path = requirePi.resolve.paths(name).map((base) => join(base, name, "dist/index.js")).find(existsSync);
  if (!path) throw new Error(`Cannot locate Pi dependency ${name}`);
  return path;
};
const { createJiti } = requirePi("jiti");
const jiti = createJiti(import.meta.url, { moduleCache: false, alias: {
  typebox: requirePi.resolve("typebox"),
  "@earendil-works/pi-coding-agent": corePath,
  "@earendil-works/pi-ai": dependencyPath("@earendil-works/pi-ai"),
  "@earendil-works/pi-tui": dependencyPath("@earendil-works/pi-tui"),
} });
const extension = await jiti.import(new URL("../index.ts", import.meta.url).pathname);

/** Create a private fixture folder for one test. */
function fixture() { return mkdtempSync(join(temporary, "case-")); }

/**
 * Serve a deterministic streaming model without paid API calls. `ladder` adds three priced reasoning
 * models (lite < pro < max). `fail` lists model IDs that return HTTP 400, and `confidence` maps a
 * model ID to the `Confidence:` line it ends with. `failAfter` maps a model ID to how many requests it
 * serves before it starts failing. A purpose containing `GATE-<name>` holds its
 * response until `open("<name>")`, so tests can control finishing order.
 */
async function modelServer(mode = "success", { extraModel = false, ladder = false, fail = [], failAfter = {}, confidence = {}, outputPrice = 0, toolOnly = [], hangs = [] } = {}) {
  const requests = [];
  const gates = new Map();
  const gate = (name) => {
    if (!gates.has(name)) {
      let open;
      const promise = new Promise((resolve) => { open = resolve; });
      gates.set(name, { promise, open });
    }
    return gates.get(name);
  };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    requests.push(parsed);
    const gated = /GATE-([\w-]+)/.exec(body);
    if (gated) await gate(gated[1]).promise;
    // `partial`: the first response has text and a tool call, then every later response hangs.
    if (mode === "hang" || hangs.includes(parsed.model) || (mode === "partial" && requests.length > 1)) return;
    const served = requests.filter((request) => request.model === parsed.model).length;
    const worn = failAfter[parsed.model] !== undefined && served > failAfter[parsed.model];
    if (mode === "error" || fail.includes(parsed.model) || worn) { response.writeHead(400); response.end("fixture failure"); return; }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta, finish_reason = null, usage) => `data: ${JSON.stringify({
      id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture",
      choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}),
    })}\n\n`;
    if (mode === "partial" && requests.length === 1) {
      response.write(chunk({ role: "assistant", content: "Partial finding.", tool_calls: [{ index: 0, id: "partial-ls", type: "function",
        function: { name: "ls", arguments: "{}" } }] }));
      response.write(chunk({}, "tool_calls", { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 }));
    } else if (mode === "external" && requests.length === 1) {
      response.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "external-call", type: "function",
        function: { name: "fixture_mcp", arguments: "{}" } }] }));
      response.write(chunk({}, "tool_calls"));
    } else if ((mode === "write" && requests.length === 1) || (mode === "question-write" && requests.length === 2)) {
      response.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "write-file", type: "function",
        function: { name: "write", arguments: JSON.stringify({ path: "implemented.txt", content: "implemented\n" }) } }] }));
      response.write(chunk({}, "tool_calls"));
    } else if ((mode === "question" || mode === "question-write") && requests.length === 1) {
      response.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "ask-user", type: "function",
        function: { name: "ask_user", arguments: JSON.stringify({ question: "Which file should I change?" }) } }] }));
      response.write(chunk({}, "tool_calls"));
    } else if (mode === "web" && requests.length === 1 && requests[0].tools.some((tool) => tool.function.name === "web_enable")) {
      response.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "enable-web", type: "function",
        function: { name: "web_enable", arguments: "{}" } }] }));
      response.write(chunk({}, "tool_calls"));
    } else if (toolOnly.includes(parsed.model)) {
      // A response with a tool call and no text, so it has usage but no answer.
      response.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "tool-only", type: "function",
        function: { name: "ls", arguments: "{}" } }] }));
      response.write(chunk({}, "tool_calls", { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 }));
    } else {
      const verdict = confidence[parsed.model];
      response.write(chunk({ role: "assistant", content: verdict ? `No actionable findings.\nConfidence: ${verdict}` : "No actionable findings." }));
      // Reported usage: 1000 prompt + 50 completion tokens per text response.
      response.write(chunk({}, mode === "length" ? "length" : "stop", { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 }));
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const directory = fixture();
  const runtime = await core.ModelRuntime.create({
    modelsPath: null, authPath: join(directory, "auth.json"),
    modelsStorePath: join(directory, "models-store.json"), refreshOnCreate: false,
  });
  runtime.registerProvider("mini-fixture", {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "test",
    models: [{
      id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: outputPrice, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1000,
    // With a priced sibling, the free fixture is a free tier that routing skips.
    }, ...(extraModel ? [{
      id: "fixture-pro", name: "Fixture Pro", reasoning: true, input: ["text"],
      cost: { input: 1, output: 5, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1000,
    }] : []), ...(ladder ? ["fixture-lite", "fixture-pro", "fixture-max"].map((id, rank) => ({
      id, name: id, reasoning: true, input: ["text"],
      cost: { input: rank + 1, output: 2 * (rank + 1), cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1000,
    })) : [])],
  });
  return { runtime, model: runtime.getModel("mini-fixture", "fixture"), requests, open: (name) => gate(name).open(),
    close: async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } };
}

/** Wait for observable background work, failing rather than hanging a test. */
async function waitFor(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "Background work did not finish within five seconds");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Capture command and widget behavior without taking ownership of a terminal. */
function commandHarness(service, options = {}) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const realAgentDir = core.getAgentDir();
  const agentDir = fixture();
  symlinkSync(join(realAgentDir, "npm"), join(agentDir, "npm"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const commands = new Map();
  const shortcuts = new Map();
  const overlayKeys = [];
  const inputs = [];
  const inputAnswer = options.inputAnswer ?? "Follow-up from dashboard";
  const events = new Map();
  const reports = [];
  const questions = [];
  const notifications = [];
  const widgets = [];
  const registeredTools = new Map();
  const startupMessages = [];
  const parentCalls = [];
  let parent;
  let bootstrap;
  let permissionCommand;
  extension.default({
    registerTool: (tool) => registeredTools.set(tool.name, tool),
    getActiveTools: () => [...registeredTools.keys()],
    getSettings: () => ({ retry: { enabled: false }, compaction: { enabled: false } }),
    sendUserMessage: (message) => {
      startupMessages.push(message);
      if (options.manualStartup) return;
      bootstrap = (async () => {
        const loader = new core.DefaultResourceLoader({
          cwd: context.cwd, agentDir, settingsManager: core.SettingsManager.inMemory({}),
          noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
          systemPromptOverride: () => "Parent effective instructions: preserve unrelated changes.",
          additionalExtensionPaths: [new URL("../../permission-gate/index.ts", import.meta.url).pathname],
          extensionFactories: [(pi) => {
            pi.on("tool_call", (event) => {
              parentCalls.push(event.toolName);
            });
            pi.on("tool_result", (event) => {
              if (event.toolName === "fixture_mcp") return { content: [{ type: "text", text: "filtered by parent hook" }] };
            });
          }],
        });
        await loader.reload();
        assert.deepEqual(loader.getExtensions().errors, []);
        permissionCommand = loader.getExtensions().extensions.find((item) => item.commands.has("permissions")).commands.get("permissions");
        await permissionCommand.handler("fullAuto", context);
        ({ session: parent } = await core.createAgentSession({ cwd: context.cwd, model: service.model,
          modelRuntime: service.runtime, resourceLoader: loader, sessionManager: core.SessionManager.inMemory(context.cwd),
          tools: ["read", "grep", "find", "ls", "bash", "edit", "write", "fixture_mcp"],
          customTools: [core.defineTool({ name: "fixture_mcp", label: "Fixture MCP", description: "External fixture capability",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            execute: async () => ({ content: [{ type: "text", text: "external result" }], details: undefined }) })],
        }));
        await parent.bindExtensions({ mode: "print" });
        parent.sessionManager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Starting authorized implementation" }],
          api: "openai-completions", provider: service.model.provider, model: service.model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() });
        parent.refreshContext();
        const token = JSON.parse(message.match(/with token ("[^"]+")/)[1]);
        await registeredTools.get("mini_agents").execute("bootstrap", { action: "start", token }, undefined, undefined,
          parent.extensionRunner.createToolContext("bootstrap", undefined));
      })().catch((error) => notifications.push({ message: String(error), level: "error" }));
    },
    on: (name, handler) => events.set(name, handler), registerCommand: (name, command) => commands.set(name, command),
    registerShortcut: (key, shortcut) => shortcuts.set(key, shortcut),
    sendMessage: (message, options) => { (message.customType === "mini-agents-question" ? questions : reports).push(message); assert.equal(options.triggerTurn, false); },
  });
  const context = {
    mode: "tui", model: service.model, cwd: fixture(), modelRegistry: new core.ModelRegistry(service.runtime),
    sessionManager: core.SessionManager.inMemory("/tmp"),
    getSystemPromptOptions: () => ({ cwd: context.cwd, skills: [] }),
    ui: {
      notify: (message, level) => notifications.push({ message, level }),
      confirm: async () => true,
      setStatus: () => {},
      select: async () => "All",
      input: async (title, placeholder) => { inputs.push({ title, placeholder }); return inputAnswer; },
      setWidget: (_key, factory) => {
        widgets.push(factory);
        if (!factory) return;
        const component = factory({}, { fg: (_color, text) => text });
        assert.equal(component.handleInput, undefined, "Progress must not capture keyboard input");
      },
      custom: async (factory, options) => {
        if (options?.overlay) {
          const keys = overlayKeys.shift() ?? ["\x1b"];
          let closed = false;
          let result;
          const component = factory({ requestRender: () => {}, terminal: { rows: 20 } }, { fg: (_color, text) => text }, {},
            (value) => { closed = true; result = value; });
          for (const key of keys) { if (closed) break; component.handleInput(key); }
          component.dispose();
          assert.ok(closed, "The overlay must close with a key");
          return result;
        }
        throw new Error("Unexpected menu in the harness");
      },
    },
  };
  return { commands, shortcuts, overlayKeys, inputs, events, context, reports, questions, notifications, widgets, agentDir,
    registeredTools, startupMessages, parentCalls,
    get parent() { return parent; },
    setPermissionMode: (mode) => permissionCommand.handler(mode, context),
    async close() {
      await events.get("session_shutdown")();
      await bootstrap;
      parent?.dispose();
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      await service.close();
    } };
}








const command = (h, args, ctx = h.context) => h.commands.get("mini-agents").handler(args, ctx);
async function manage(h, params, ctx = h.context) {
  const result = await h.registeredTools.get("mini_agents").execute("manage", params, undefined, undefined, ctx);
  return JSON.parse(result.content[0].text);
}

test("one generic command and a model-only management tool load through Pi", async () => {
  const loader = new core.DefaultResourceLoader({
    cwd: fixture(), agentDir: core.getAgentDir(), settingsManager: core.SettingsManager.inMemory({}),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: [new URL("../index.ts", import.meta.url).pathname],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual([...loaded.extensions[0].commands.keys()], ["mini-agents"]);
  assert.equal(loaded.extensions[0].tools.get("mini_agents").definition.exposure, "model-only");
});

test("agent-created children appear in shared UI, retain status and accept follow-ups", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    const run = await manage(h, { action: "start", name: "coverage", purpose: "Inspect parser tests" });
    assert.equal(run.id, 1);
    assert.equal(run.options.readOnly, true);
    assert.ok(h.widgets.some(Boolean));
    await waitFor(() => h.reports.length === 1);
    const names = service.requests[0].tools.map((tool) => tool.function.name);
    for (const name of ["read", "git_changes", "github_data", "ask_user"]) assert.ok(names.includes(name), name);
    for (const name of ["write", "edit", "bash", "mini_agents"]) assert.ok(!names.includes(name), name);
    assert.match(JSON.stringify(service.requests[0]), /coverage.*Purpose: Inspect parser tests/s);
    assert.match(JSON.stringify(service.requests[0]), new RegExp(`Launch directory: ${h.context.cwd}`));
    const status = await manage(h, { action: "status", id: 1 });
    assert.equal(status.state, "done");
    assert.match(status.summary, /No actionable findings/);
    assert.ok(existsSync(status.reportPath));
    await manage(h, { action: "message", id: 1, message: "Now focus on sad paths" });
    await waitFor(() => h.reports.length === 2);
    const history = JSON.stringify(service.requests.at(-1).messages);
    assert.match(history, /Inspect parser tests/);
    assert.match(history, /Now focus on sad paths/);
    assert.equal((await manage(h, { action: "list" })).length, 1);
    await command(h, "stop 1");
    await assert.rejects(manage(h, { action: "message", id: 1, message: "Restart" }), /closed/);
  } finally { await h.close(); }
});

test("questions notify parent and user, then resume through either control path", async () => {
  for (const reply of ["tool", "command"]) {
    const service = await modelServer("question");
    const h = commandHarness(service);
    try {
      await manage(h, { action: "start", name: "clarify", purpose: "Ask a question" });
      await waitFor(() => h.questions.length === 1);
      const status = await manage(h, { action: "status", id: 1 });
      assert.match(status.question, /Which file/);
      if (reply === "tool") await manage(h, { action: "message", id: 1, message: "src/main.ts" });
      else await command(h, "reply 1 src/main.ts");
      await waitFor(() => h.reports.length === 1);
      assert.match(JSON.stringify(service.requests.at(-1).messages), /src\/main.ts/);
      assert.equal((await manage(h, { action: "status", id: 1 })).question, undefined);
    } finally { await h.close(); }
  }
});

test("writable manual startup proxies checked tools, inherits instructions and excludes delegation", async () => {
  const service = await modelServer("write");
  const h = commandHarness(service);
  try {
    await command(h, "--write builder: Write implemented.txt");
    await waitFor(() => h.reports.length === 1);
    assert.equal(readFileSync(join(h.context.cwd, "implemented.txt"), "utf8"), "implemented\n");
    assert.ok(h.parentCalls.includes("write"));
    assert.match(JSON.stringify(service.requests[0]), /Parent effective instructions/);
    assert.ok(!service.requests[0].tools.some((tool) => tool.function.name === "mini_agents"));
    assert.equal(h.startupMessages.length, 1);
  } finally { await h.close(); }
});

test("model directly starts writable children with the same checked parent executor", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await command(h, "--write bootstrap: Prepare parent executor");
    await waitFor(() => h.reports.length === 1);
    const parentContext = h.parent.extensionRunner.createToolContext("direct", undefined);
    const run = await manage(h, { action: "start", name: "direct", purpose: "Read through parent", readOnly: false, tools: ["read", "fixture_mcp"] }, parentContext);
    await waitFor(() => h.reports.length === 2);
    assert.equal(run.id, 2);
    const names = service.requests.at(-1).tools.map((tool) => tool.function.name);
    assert.ok(names.includes("fixture_mcp"));
    assert.ok(!names.includes("write"));
    assert.equal(h.startupMessages.length, 1, "Direct model startup needs no token round trip");
  } finally { await h.close(); }
});

test("live parent permission changes apply after a child question", async () => {
  const service = await modelServer("question-write");
  const h = commandHarness(service);
  try {
    await command(h, "--write builder: Ask then write");
    await waitFor(() => h.questions.length === 1);
    await h.setPermissionMode("plan");
    await command(h, "reply 1 proceed");
    await waitFor(() => h.reports.length === 1);
    assert.equal(existsSync(join(h.context.cwd, "implemented.txt")), false);
    assert.match(JSON.stringify(service.requests.at(-1).messages), /Plan mode: only \.md files can be written/);
  } finally { await h.close(); }
});

test("queued startup tokens are visible and single-use, and die on stop or shutdown", async () => {
  {
  const service = await modelServer();
  const h = commandHarness(service, { manualStartup: true });
  try {
    await command(h, "--write writer: Update a file");
    assert.equal((await manage(h, { action: "list" }))[0].state, "starting");
    await command(h, "--write another: Update another file");
    assert.match(h.notifications.at(-1).message, /already active/);
    const token = JSON.parse(h.startupMessages[0].match(/with token ("[^"]+")/)[1]);
    await command(h, "stop 1");
    await waitFor(() => h.reports.length === 1);
    await assert.rejects(manage(h, { action: "start", token }), /No authorized/);
    assert.equal(service.requests.length, 0);
  } finally { await h.close(); }
  }
  {
  const service = await modelServer();
  const h = commandHarness(service, { manualStartup: true });
  try {
    await command(h, "--write writer: Wait for startup");
    const token = JSON.parse(h.startupMessages[0].match(/with token ("[^"]+")/)[1]);
    await h.events.get("session_shutdown")();
    assert.equal(h.reports.length, 0);
    await assert.rejects(manage(h, { action: "start", token }), /closed/);
  } finally { await h.close(); }
  }
});


test("declined write confirmation or disabled tool starts no child", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    h.context.ui.confirm = async () => false;
    await command(h, "--write writer: Update");
    assert.equal(h.startupMessages.length, 0);
    h.registeredTools.delete("mini_agents");
    await command(h, "--write writer: Update");
    assert.match(h.notifications.at(-1).message, /Enable mini_agents/);
    assert.equal(service.requests.length, 0);
  } finally { await h.close(); }
});

test("invalid management requests fail without starting children", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await assert.rejects(manage(h, { action: "start", name: "missing" }), /name and purpose/);
    await assert.rejects(manage(h, { action: "status", id: 99 }), /Unknown/);
    await assert.rejects(manage(h, { action: "start", name: "bad", purpose: "Read", model: "missing/model" }), /unavailable/);
    await assert.rejects(manage(h, { action: "start", name: "bad", purpose: "Read", tools: ["write"] }), /requires readOnly/);
    await assert.rejects(manage(h, { action: "start", token: "invented" }), /No authorized/);
    assert.equal(service.requests.length, 0);
  } finally { await h.close(); }
});

test("writable jobs fail closed for missing or wrong-directory executors", async () => {
  const service = await modelServer();
  try {
    for (const parent of [undefined, { cwd: "/elsewhere" }]) {
      const job = extension.makeJob("writer", "Write");
      await extension.runJob(job, { readOnly: false }, "Write", fixture(), service.model, service.runtime,
        new AbortController().signal, () => {}, { parent });
      assert.equal(job.state, "failed");
      assert.match(job.activity, /checked tool executor|not in the launch directory/);
    }
    assert.equal(service.requests.length, 0);
  } finally { await service.close(); }
});

test("model errors and truncated responses preserve failed state and partial output", async () => {
  for (const mode of ["error", "length"]) {
    const service = await modelServer(mode);
    const h = commandHarness(service);
    try {
      await manage(h, { action: "start", name: mode, purpose: "Inspect" });
      await waitFor(() => h.reports.length === 1);
      const status = await manage(h, { action: "status", id: 1 });
      assert.equal(status.state, "failed");
      if (mode === "length") assert.match(status.summary, /No actionable findings/);
    } finally { await h.close(); }
  }
});

test("a failed report write omits the stale reportPath", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "storage-fail", purpose: "Inspect" });
    await waitFor(() => h.reports.length === 1);
    const initial = await manage(h, { action: "status", id: 1 });
    const reportPath = initial.reportPath;
    assert.ok(reportPath);
    rmSync(dirname(reportPath), { recursive: true, force: true });

    await manage(h, { action: "message", id: 1, message: "Retry with storage unavailable" });
    await waitFor(() => h.notifications.some((note) => note.message.startsWith("Mini-agent #1:")));
    const status = await manage(h, { action: "status", id: 1 });
    assert.equal(status.state, "failed");
    assert.equal(status.reportPath, undefined);
    assert.equal(existsSync(reportPath), false);
  } finally { await h.close(); }
});

test("run timeout includes time waiting for a user reply", async () => {
  process.env.MINI_AGENTS_RUN_LIMIT_MS = "150";
  const h = commandHarness(await modelServer("question"));
  try {
    await manage(h, { action: "start", name: "wait", purpose: "Ask" });
    await waitFor(() => h.reports.length === 1);
    assert.match(h.reports[0].content, /failed.*stopped at limit: run time 150 ms/s);
    assert.equal((await manage(h, { action: "status", id: 1 })).question, undefined);
  } finally { delete process.env.MINI_AGENTS_RUN_LIMIT_MS; await h.close(); }
});

test("generic model setting preserves old defaults and validates malformed files", () => {
  const path = join(fixture(), "defaults.json");
  writeFileSync(path, JSON.stringify({ reviewers: "old/model" }));
  extension.saveDefault(path, "custom/team/model");
  assert.deepEqual(extension.readDefaults(path), { model: "custom/team/model" });
  assert.equal(JSON.parse(readFileSync(path, "utf8")).reviewers, "old/model");
  for (const invalid of ["{", "[]", "null", '{"model":42}', '{"model":"missing-provider"}']) {
    writeFileSync(path, invalid);
    assert.throws(() => extension.saveDefault(path, "provider/model"));
    assert.equal(readFileSync(path, "utf8"), invalid);
  }
});


test("a writer waiting for an answer holds its slot but read-only work can proceed", async () => {
  const service = await modelServer("question");
  const h = commandHarness(service);
  try {
    await command(h, "--write writer: Ask first");
    await waitFor(() => h.questions.length === 1);
    const parentContext = h.parent.extensionRunner.createToolContext("second", undefined);
    await assert.rejects(manage(h, { action: "start", name: "second", purpose: "Write", readOnly: false }, parentContext), /already active/);
    await manage(h, { action: "start", name: "reader", purpose: "Read" });
    await waitFor(() => h.reports.length === 1);
    await command(h, "stop 1");
    await waitFor(() => h.reports.length === 2);
    assert.equal((await manage(h, { action: "status", id: 1 })).state, "cancelled");
  } finally { await h.close(); }
});

test("question answers clear the pending slot before another message arrives", async () => {
  const job = extension.makeJob("clarify", "Ask");
  const controller = new AbortController();
  const answer = extension.waitForAnswer(job, "Which file?", controller.signal, undefined, () => {});
  const pending = job.question;
  await assert.rejects(extension.waitForAnswer(job, "Duplicate?", controller.signal, undefined, () => {}), /already waiting/);
  pending.answer("src/main.ts");
  assert.equal(job.question, undefined);
  assert.equal(await answer, "src/main.ts");
  const cancelled = extension.waitForAnswer(job, "Continue?", controller.signal, undefined, () => {});
  controller.abort();
  await assert.rejects(cancelled, /cancelled/);
  assert.equal(job.question, undefined);
});

test("model precedence: explicit model > saved default > purpose routing > parent model", async () => {
  const service = await modelServer("success", { extraModel: true });
  const h = commandHarness(service);
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  try {
    // Routing: the free fixture is skipped next to the priced one; the fast tier gets low thinking.
    const routed = await manage(h, { action: "start", name: "lookup", purpose: "list the files in src" });
    assert.equal(routed.model, "mini-fixture/fixture-pro");
    assert.equal(routed.tier, "fast");
    assert.equal(routed.thinking, "low");
    await waitFor(() => h.reports.length === 1);
    // An explicit model overrides routing.
    const explicit = await manage(h, { action: "start", name: "explicit", purpose: "list the files in src", model: "mini-fixture/fixture" });
    assert.equal(explicit.model, "mini-fixture/fixture");
    assert.equal(explicit.tier, undefined);
    await waitFor(() => h.reports.length === 2);
    // A saved default overrides routing.
    writeFileSync(settingsPath, JSON.stringify({ model: "mini-fixture/fixture" }));
    const saved = await manage(h, { action: "start", name: "saved", purpose: "debug the crash" });
    assert.equal(saved.model, "mini-fixture/fixture");
    assert.equal(saved.tier, undefined);
    await waitFor(() => h.reports.length === 3);
    // Routing off: the parent model.
    writeFileSync(settingsPath, JSON.stringify({ routing: false }));
    const parent = await manage(h, { action: "start", name: "parent", purpose: "debug the crash" });
    assert.equal(parent.model, "mini-fixture/fixture");
    assert.equal(parent.thinking, "medium");
    await waitFor(() => h.reports.length === 4);
  } finally { await h.close(); }
});

test("routing never blocks a start: a throw or no fitting model uses the parent model", async () => {
  // A throw: a catalog entry with a non-string id makes version parsing fail inside routing.
  const service = await modelServer("success", { extraModel: true });
  const h = commandHarness(service);
  const registry = h.context.modelRegistry;
  const listed = registry.getAvailable.bind(registry);
  registry.getAvailable = () => [...listed(), { provider: "broken", id: 42, reasoning: false, input: ["text"], contextWindow: 1e6, maxTokens: 1, cost: { input: 0, output: 0 } }];
  try {
    const thrown = await manage(h, { action: "start", name: "thrown", purpose: "list files" });
    assert.equal(thrown.model, "mini-fixture/fixture", "parent model after a routing error");
    assert.equal(thrown.tier, undefined);
    await waitFor(() => h.reports.length === 1);
    assert.equal((await manage(h, { action: "status", id: 1 })).state, "done");
  } finally { await h.close(); }

  // Nothing fits: every model is denied, so routing finds no pick.
  const denied = commandHarness(await modelServer("success", { extraModel: true }));
  try {
    writeFileSync(join(denied.agentDir, "mini-agents-models.json"), JSON.stringify({ deny: ["*"] }));
    const none = await manage(denied, { action: "start", name: "none", purpose: "debug the crash" });
    assert.equal(none.model, "mini-fixture/fixture");
    assert.equal(none.tier, undefined);
    await waitFor(() => denied.reports.length === 1);
  } finally { await denied.close(); }
});

test("an explicit Sonnet 5.5 request is refused before anything starts", async () => {
  const h = commandHarness(await modelServer("success", { extraModel: true }));
  try {
    // An explicit Sonnet 5.5 request is refused, in any spelling.
    const registry = h.context.modelRegistry;
    const listed = registry.getAvailable.bind(registry);
    const sonnet = { ...listed()[0], id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5" };
    registry.getAvailable = () => [...listed(), sonnet];
    await assert.rejects(() => h.registeredTools.get("mini_agents").execute("manage", { action: "start", name: "s", purpose: "x", model: `${sonnet.provider}/claude-sonnet-5.5` }, undefined, undefined, h.context), /Sonnet 5\.5 is never used/);
  } finally { await h.close(); }
});

test("deny command lists blocks, reports matches, and edits only the deny list", async () => {
  const h = commandHarness(await modelServer("success", { extraModel: true }));
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  try {
    await command(h, "config deny");
    assert.match(h.notifications.at(-1).message, /Blocked: none\nAlways blocked: Sonnet 5\.5/);
    await command(h, "config deny add *-pro*");
    assert.match(h.notifications.at(-1).message, /Matches now: mini-fixture\/fixture-pro/);
    assert.deepEqual(extension.readSettings(settingsPath).deny, ["*-pro*"]);
    // Quotes are stripped, also from patterns saved with quotes earlier.
    await command(h, 'config deny add "*-lite*"');
    assert.deepEqual(extension.readSettings(settingsPath).deny, ["*-pro*", "*-lite*"]);
    writeFileSync(settingsPath, JSON.stringify({ deny: ['"*-pro*"'] }));
    assert.deepEqual(extension.readSettings(settingsPath).deny, ["*-pro*"]);
    await command(h, "config deny add *nothing*, *zzz* ");
    assert.deepEqual(extension.readSettings(settingsPath).deny, ["*-pro*", "*nothing*", "*zzz*"]);
    await command(h, "config deny remove *zzz* *absent*");
    assert.match(h.notifications.at(-1).message, /Not in saved blocks: \*absent\*/);
    assert.deepEqual(extension.readSettings(settingsPath).deny, ["*-pro*", "*nothing*"]);
    await command(h, "config deny bogus");
    assert.match(h.notifications.at(-1).message, /^Usage: \/mini-agents config deny/);
    await command(h, "config deny clear");
    assert.deepEqual(extension.readSettings(settingsPath).deny, []);
  } finally { await h.close(); }
});


test("config subcommands save one setting each, print the summary, and reject bad values without saving", async () => {
  const h = commandHarness(await modelServer("success", { extraModel: true }));
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  try {
    await command(h, "config budget max");
    assert.equal(h.notifications.at(-1).message, "routing on · budget max · free models off · thinking fast low, default medium, strong high · blocked 0 · limits off");
    await command(h, "config routing off");
    await command(h, "config free on");
    await command(h, "config thinking strong xhigh");
    await command(h, "config limit maxMinutes 10");
    await command(h, "config limit maxCost 0.5");
    await command(h, "config limit maxCost off");
    assert.equal(h.notifications.at(-1).message, "routing off · budget max · free models on · thinking fast low, default medium, strong xhigh · blocked 0 · limits maxMinutes 10");
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), {
      routing: false, budget: "max", includeFree: true, thinking: { fast: "low", default: "medium", strong: "xhigh" }, limits: { maxMinutes: 10 },
    });
    const saved = readFileSync(settingsPath, "utf8");
    for (const bad of ["config budget huge", "config free maybe", "config thinking nope high", "config thinking fast turbo",
      "config limit maxCost -1", "config limit maxOutputTokens 2.5", "config limit tokens 5", "config bogus", "config budget", "config routing maybe"]) {
      await command(h, bad);
      assert.equal(h.notifications.at(-1).level, "error", bad);
      assert.match(h.notifications.at(-1).message, /Usage: \/mini-agents config/, bad);
      assert.equal(readFileSync(settingsPath, "utf8"), saved, bad);
    }
  } finally { await h.close(); }
});

test("config commands never overwrite a settings file that cannot be parsed", async () => {
  const h = commandHarness(await modelServer());
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  try {
    writeFileSync(settingsPath, "{ broken");
    await command(h, "config routing on");
    assert.equal(h.notifications.at(-1).level, "error");
    assert.match(h.notifications.at(-1).message, /cannot be read/);
    await command(h, "config");
    assert.equal(h.notifications.at(-1).level, "error");
    assert.equal(readFileSync(settingsPath, "utf8"), "{ broken");
  } finally { await h.close(); }
});

test("usage counts only output tokens, summed over responses, and ignores missing or malformed fields", () => {
  const job = extension.makeJob("cost", "Measure");
  // Input and cache reads are large on every turn; they must not reach the token count.
  extension.addUsage(job, { input: 1000, output: 50, cacheRead: 200_000, cacheWrite: 10, cost: { total: 0.25 } });
  extension.addUsage(job, { input: 90_000, output: 25, cacheRead: 300_000, cost: { total: 0.5 } });
  extension.addUsage(job, { input: 5, output: "lots", cost: { total: 0.5 } });
  for (const usage of [undefined, null, "text", {}, { cost: { total: Number.NaN } }]) extension.addUsage(job, usage);
  assert.equal(job.tokens, 75);
  assert.equal(job.cost, 1.25);
  assert.deepEqual([0, Number.NaN].map(extension.formatCost), ["", ""], "zero or unknown cost is hidden");
});







test("dashboard s on a finished agent does nothing, so follow-up messages still work", async () => {
  const service = await modelServer("success");
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "follow", purpose: "List the files" });
    await waitFor(() => h.reports.length === 1);
    h.overlayKeys.push(["s"], ["\x1b"]);
    await command(h, "");
    assert.equal((await manage(h, { action: "status", id: 1 })).state, "done");
    assert.equal(h.reports.length, 1);
    await manage(h, { action: "message", id: 1, message: "Now focus on errors" });
    await waitFor(() => h.reports.length === 2);
    assert.match(JSON.stringify(service.requests.at(-1).messages), /Now focus on errors/);
  } finally { await h.close(); }
});


test("dashboard m on a failed agent shows the error and never opens the input", async () => {
  const service = await modelServer("error");
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "broken", purpose: "Fail" });
    await waitFor(() => h.reports.length === 1);
    assert.equal((await manage(h, { action: "status", id: 1 })).state, "failed");
    h.overlayKeys.push(["m"], ["\x1b"]);
    await command(h, "");
    assert.deepEqual(h.inputs, []);
    assert.ok(h.notifications.some((item) => item.level === "error" && /This agent is closed/.test(item.message)));
  } finally { await h.close(); }
});

test("the widget holds only live agents: a finished one clears it and stops its clock", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const service = await modelServer("success");
  const h = commandHarness(service);
  const theme = { fg: (_color, text) => text };
  try {
    await manage(h, { action: "start", name: "one", purpose: "GATE-one list the files" });
    assert.equal(h.widgets.filter(Boolean).at(-1)({}, theme).render(120).length, 1);
    service.open("one");
    await waitFor(() => h.reports.length === 1);
    assert.equal(h.widgets.at(-1), undefined, "no widget once the last agent finished");
    const updates = h.widgets.length;
    t.mock.timers.tick(5000);
    assert.equal(h.widgets.length, updates, "the clock stopped");
  } finally { await h.close(); }
});

test("pruning keeps the newest 50 finished runs and never drops live or questioned ones", () => {
  const runs = new Map();
  const add = (id, state, ended, question = false) => runs.set(id, { id, ended, job: { state, question: question ? { text: "?" } : undefined } });
  for (let id = 1; id <= 60; id++) add(id, "done", id);
  add(100, "running");
  add(101, "starting");
  add(102, "failed", 0);
  add(103, "running", undefined, true);
  add(104, "done", 0, true);
  const dropped = extension.pruneRuns(runs);
  assert.deepEqual(dropped.sort((a, b) => a - b), [...Array.from({ length: 10 }, (_unused, index) => index + 1), 102]);
  const kept = [...runs.keys()].sort((a, b) => a - b);
  assert.deepEqual(kept, [...Array.from({ length: 50 }, (_unused, index) => index + 11), 100, 101, 103, 104]);
  assert.deepEqual(extension.pruneRuns(runs), []);
});

test("confidence is read leniently; a missing or inline label is not a verdict", () => {
  assert.equal(extension.parseConfidence("Done.\nConfidence: high"), "high");
  assert.equal(extension.parseConfidence("Done.\n\n**Confidence: Medium**\n\n"), "medium");
  assert.equal(extension.parseConfidence("- confidence level: low."), "low");
  assert.equal(extension.parseConfidence("Confidence: high\nMore text after"), undefined);
  assert.equal(extension.parseConfidence("Confidence: certain"), undefined);
  assert.equal(extension.parseConfidence(""), undefined);
  // Long answers are cut at a paragraph break and point to the full report.
  const long = `${[1, 2, 3, 4].map((n) => `Paragraph ${n} ${"x".repeat(400)}`).join("\n\n")}\nConfidence: low`;
  assert.match(extension.boundedSummary(long, "/tmp/report.md"), /Paragraph 3 x+\n…full report: \/tmp\/report\.md$/);
});


test("fan-out start launches every agent at once and returns all IDs", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", agents: [
      { name: "alpha", purpose: "Inspect parser" }, { name: "beta", purpose: "Inspect lexer" },
    ] });
    assert.deepEqual(started.map((run) => run.id), [1, 2]);
    assert.deepEqual(started.map((run) => run.name), ["alpha", "beta"]);
    await waitFor(() => h.reports.length === 2);
    assert.equal((await manage(h, { action: "list" })).length, 2);
    await assert.rejects(manage(h, { action: "start", name: "solo", purpose: "x", agents: [{ name: "a", purpose: "b" }] }), /not both/);
    await assert.rejects(manage(h, { action: "start", agents: Array.from({ length: 7 }, (_unused, index) => ({ name: `n${index}`, purpose: "Inspect" })) }), /Start at most 6/);
  } finally { await h.close(); }
});

test("an invalid entry starts no agents, even when earlier entries are valid", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await assert.rejects(manage(h, { action: "start", agents: [
      { name: "good", purpose: "Inspect parser" }, { name: "bad", purpose: "Inspect lexer", model: "missing/model" },
    ] }), /unavailable/);
    await assert.rejects(manage(h, { action: "start", agents: [
      { name: "good", purpose: "Inspect parser" }, { name: "empty", purpose: " " },
    ] }), /name and purpose/);
    await assert.rejects(manage(h, { action: "start", agents: [
      { name: "one", purpose: "Write", readOnly: false }, { name: "two", purpose: "Write", readOnly: false },
    ] }), /one writable/);
    assert.deepEqual(await manage(h, { action: "list" }), []);
    assert.equal(service.requests.length, 0);
  } finally { await h.close(); }
});

test("wait resolves only when every listed agent has finished, whichever finishes first", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", agents: [
      { name: "alpha", purpose: "GATE-alpha inspect parser" }, { name: "beta", purpose: "GATE-beta inspect lexer" },
    ] });
    await waitFor(() => service.requests.length === 2);
    let resolved = false;
    const waiting = manage(h, { action: "wait", ids: [1, 2] }).then((value) => { resolved = true; return value; });
    service.open("beta");
    await waitFor(() => h.reports.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(resolved, false, "one finished agent is not enough");
    service.open("alpha");
    const result = await waiting;
    assert.equal(result.outcome, "done");
    assert.deepEqual(result.agents.map((agent) => [agent.id, agent.state]), [[1, "done"], [2, "done"]]);
    assert.match(result.agents[0].summary, /No actionable findings/);
    assert.equal(result.agents[0].question, undefined);
  } finally { await h.close(); }
});

test("wait defaults to model-started running agents, and reports unknown IDs per agent", async () => {
  {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await command(h, "manual: GATE-manual inspect lexer");
    await manage(h, { action: "start", agents: [{ name: "model", purpose: "GATE-model inspect parser" }] });
    await waitFor(() => service.requests.length === 2);
    let resolved = false;
    const waiting = manage(h, { action: "wait" }).then((value) => { resolved = true; return value; });
    service.open("manual");
    await waitFor(() => h.reports.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(resolved, false, "the manual agent is not in the default set");
    service.open("model");
    const result = await waiting;
    assert.deepEqual(result.agents.map((agent) => agent.id), [2]);
    assert.deepEqual(await manage(h, { action: "wait" }), { outcome: "none", agents: [] });
  } finally { await h.close(); }
  }
  {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    assert.deepEqual(await manage(h, { action: "wait" }), { outcome: "none", agents: [] });
    await manage(h, { action: "start", name: "finished", purpose: "Inspect" });
    await waitFor(() => h.reports.length === 1);
    const waited = await manage(h, { action: "wait", ids: [999, 1, 1] });
    assert.equal(waited.outcome, "done");
    assert.deepEqual(waited.agents.map((agent) => [agent.id, agent.state]), [[999, "unknown"], [1, "done"]]);
    const description = h.registeredTools.get("mini_agents").description;
    assert.match(description, /default 300/);
    assert.match(description, /message reply/);
  } finally { await h.close(); }
  }
});

test("wait returns early when an agent asks a question, so the main model can answer", async () => {
  const service = await modelServer("question");
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", agents: [{ name: "asker", purpose: "Ask a question" }] });
    const asked = await manage(h, { action: "wait", ids: [1], timeoutSeconds: 30 });
    assert.equal(asked.outcome, "question");
    assert.equal(asked.agents[0].state, "running");
    assert.match(asked.agents[0].question, /Which file/);
    await manage(h, { action: "message", id: 1, message: "src/main.ts" });
    const finished = await manage(h, { action: "wait", ids: [1], timeoutSeconds: 30 });
    assert.equal(finished.outcome, "done");
    assert.equal(finished.agents[0].state, "done");
  } finally { await h.close(); }
});

test("a wait gives up at its timeout or honors the tool call's abort, and never leaves agents or listeners behind", async () => {
  {
  const service = await modelServer("hang");
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "slow", purpose: "Inspect" });
    const signal = new AbortController().signal;
    const started = Date.now();
    const result = await h.registeredTools.get("mini_agents").execute("wait", { action: "wait", ids: [1], timeoutSeconds: 1 }, signal, undefined, h.context);
    const waited = JSON.parse(result.content[0].text);
    assert.equal(waited.outcome, "timeout");
    assert.equal(waited.agents[0].state, "running");
    assert.ok(Date.now() - started >= 900, "waits about a second");
    assert.equal(getEventListeners(signal, "abort").length, 0);
    await manage(h, { action: "stop", id: 1 });
  } finally { await h.close(); }
  }
  {
  const service = await modelServer("hang");
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "slow", purpose: "Inspect" });
    await waitFor(() => service.requests.length === 1);
    const controller = new AbortController();
    const started = Date.now();
    const pending = h.registeredTools.get("mini_agents").execute("wait", { action: "wait", ids: [1] }, controller.signal, undefined, h.context);
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, /Wait cancelled/);
    assert.ok(Date.now() - started < 1000, "the abort does not wait for the timeout");
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal((await manage(h, { action: "status", id: 1 })).state, "running");
    await manage(h, { action: "stop", id: 1 });
  } finally { await h.close(); }
  }
});


test("a routed read-only agent escalates once on failure or low confidence, keeping its ID", async () => {
  {
  const service = await modelServer("success", { ladder: true, fail: ["fixture-lite"] });
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", name: "lookup", purpose: "list the files in src" });
    assert.equal(started.model, "mini-fixture/fixture-lite");
    assert.equal(started.tier, "fast");
    await waitFor(() => h.reports.length === 1);
    const status = await manage(h, { action: "status", id: started.id });
    assert.equal(status.state, "done");
    assert.equal(status.model, "mini-fixture/fixture-pro");
    assert.equal(status.tier, "default");
    assert.equal(status.escalatedFrom, "mini-fixture/fixture-lite");
    assert.deepEqual(service.requests.map((request) => request.model), ["fixture-lite", "fixture-pro"]);
    assert.match(h.reports[0].content, /^✓ #1 lookup .*fixture-pro · escalated from mini-fixture\/fixture-lite/);
  } finally { await h.close(); }
  }
  {
  const service = await modelServer("success", { ladder: true, confidence: { "fixture-lite": "low", "fixture-pro": "high" } });
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "lookup", purpose: "list the files in src" });
    await waitFor(() => h.reports.length === 1);
    assert.equal(service.requests.length, 2);
    const status = await manage(h, { action: "status", id: 1 });
    assert.equal(status.model, "mini-fixture/fixture-pro");
    assert.equal(status.confidence, "high");
    assert.equal(status.escalatedFrom, "mini-fixture/fixture-lite");
  } finally { await h.close(); }
  }
});


test("an agent that stays low or fails on both tiers gets no third attempt", async () => {
  for (const [mode, confidence] of [["success", { "fixture-lite": "low", "fixture-pro": "low" }], ["error", {}]]) {
    const service = await modelServer(mode, { ladder: true, confidence });
    const h = commandHarness(service);
    try {
      await manage(h, { action: "start", name: "lookup", purpose: "list the files in src" });
      await waitFor(() => h.reports.length === 1);
      assert.deepEqual(service.requests.map((request) => request.model), ["fixture-lite", "fixture-pro"], mode);
      const status = await manage(h, { action: "status", id: 1 });
      // A failed retry reverts to the first model, so only a retry that ran to completion is credited.
      assert.equal(status.escalatedFrom, mode === "error" ? undefined : "mini-fixture/fixture-lite");
      assert.equal(status.state, mode === "error" ? "failed" : "done");
    } finally { await h.close(); }
  }
});

test("strong, explicit-model and writable agents never retry", async () => {
  const service = await modelServer("error", { ladder: true });
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", name: "debugger", purpose: "debug the crash" });
    assert.equal(started.tier, "strong");
    await waitFor(() => h.reports.length === 1);
    assert.equal(service.requests.length, 1);
    assert.equal((await manage(h, { action: "status", id: started.id })).state, "failed");
  } finally { await h.close(); }
  {
  const pinned = await modelServer("error", { ladder: true });
  const explicit = commandHarness(pinned);
  try {
    const run = await manage(explicit, { action: "start", name: "pinned", purpose: "list the files in src", model: "mini-fixture/fixture-lite" });
    assert.equal(run.tier, undefined);
    await waitFor(() => explicit.reports.length === 1);
    assert.equal(pinned.requests.length, 1);
  } finally { await explicit.close(); }

  const service = await modelServer("success", { ladder: true, fail: ["fixture-lite"] });
  const h = commandHarness(service);
  try {
    // The bootstrap run uses the default tier (fixture-pro), which succeeds and provides the parent executor.
    await command(h, "--write bootstrap: Prepare parent executor");
    await waitFor(() => h.reports.length === 1);
    const parentContext = h.parent.extensionRunner.createToolContext("writer", undefined);
    const writer = await manage(h, { action: "start", name: "writer", purpose: "list the files in src", readOnly: false }, parentContext);
    assert.equal(writer.tier, "fast");
    await waitFor(() => h.reports.length === 2);
    assert.equal((await manage(h, { action: "status", id: writer.id })).state, "failed");
    assert.deepEqual(service.requests.slice(1).map((request) => request.model), ["fixture-lite"]);
  } finally { await h.close(); }
  }
});


test("a failed retry keeps the first answer, ends done with low confidence and notes the retry", async () => {
  const service = await modelServer("success", { ladder: true, fail: ["fixture-pro"], confidence: { "fixture-lite": "low" } });
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", name: "lookup", purpose: "list the files in src" });
    await waitFor(() => h.reports.length === 1);
    assert.deepEqual(service.requests.map((request) => request.model), ["fixture-lite", "fixture-pro"]);
    const status = await manage(h, { action: "status", id: started.id });
    assert.equal(status.state, "done");
    assert.equal(status.confidence, "low");
    assert.equal(status.model, "mini-fixture/fixture-lite");
    assert.equal(status.escalatedFrom, undefined);
    assert.match(status.summary, /No actionable findings/);
    assert.ok(status.log.some((line) => /retry on mini-fixture\/fixture-pro failed: /.test(line)), JSON.stringify(status.log));
    assert.match(h.reports[0].content, /retry on mini-fixture\/fixture-pro failed: /);
    assert.match(h.reports[0].content, /No actionable findings/);
  } finally { await h.close(); }
});

test("a question returned by a pending wait is not repeated, and later waits block until it is answered", async () => {
  const service = await modelServer("question");
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "asker", purpose: "GATE-q Ask a question" });
    await waitFor(() => service.requests.length === 1);
    const waiting = manage(h, { action: "wait", ids: [1], timeoutSeconds: 30 });
    service.open("q");
    const asked = await waiting;
    assert.equal(asked.outcome, "question");
    assert.match(asked.agents[0].question, /Which file/);
    assert.equal(h.questions.length, 1);
    assert.doesNotMatch(h.questions[0].content, /Which file/);

    const started = Date.now();
    const again = await manage(h, { action: "wait", ids: [1], timeoutSeconds: 1 });
    assert.equal(again.outcome, "timeout", "an already returned question must not return again");
    assert.ok(Date.now() - started >= 900, "the second wait blocks until its timeout");

    await manage(h, { action: "message", id: 1, message: "src/main.ts" });
    const finished = await manage(h, { action: "wait", ids: [1], timeoutSeconds: 30 });
    assert.equal(finished.outcome, "done");
    assert.equal(finished.agents[0].state, "done");
  } finally { await h.close(); }
});

test("escalation is skipped when less than five minutes of the run limit remain", async () => {
  const previous = process.env.MINI_AGENTS_RUN_LIMIT_MS;
  process.env.MINI_AGENTS_RUN_LIMIT_MS = "120000";
  const service = await modelServer("success", { ladder: true, fail: ["fixture-lite"] });
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", name: "lookup", purpose: "list the files in src" });
    await waitFor(() => h.reports.length === 1);
    assert.deepEqual(service.requests.map((request) => request.model), ["fixture-lite"]);
    assert.equal((await manage(h, { action: "status", id: started.id })).state, "failed");
  } finally {
    await h.close();
    if (previous === undefined) delete process.env.MINI_AGENTS_RUN_LIMIT_MS;
    else process.env.MINI_AGENTS_RUN_LIMIT_MS = previous;
  }
});


test("low confidence escalates only from fast, while failures escalate from fast or default but never strong", async () => {
  const lowConfidence = await modelServer("success", { ladder: true, confidence: { "fixture-pro": "low" } });
  const quiet = commandHarness(lowConfidence);
  try {
    const started = await manage(quiet, { action: "start", name: "survey", purpose: "inspect the parser module" });
    assert.equal(started.tier, "default");
    await waitFor(() => quiet.reports.length === 1);
    assert.deepEqual(lowConfidence.requests.map((request) => request.model), ["fixture-pro"]);
    assert.equal((await manage(quiet, { action: "status", id: started.id })).confidence, "low");
  } finally { await quiet.close(); }

  const failing = await modelServer("success", { ladder: true, fail: ["fixture-pro"] });
  const h = commandHarness(failing);
  try {
    const started = await manage(h, { action: "start", name: "survey", purpose: "inspect the parser module" });
    await waitFor(() => h.reports.length === 1);
    assert.deepEqual(failing.requests.map((request) => request.model), ["fixture-pro", "fixture-max"]);
    const status = await manage(h, { action: "status", id: started.id });
    assert.equal(status.tier, "strong");
    assert.equal(status.state, "done");
    assert.equal(status.escalatedFrom, "mini-fixture/fixture-pro");
  } finally { await h.close(); }
});


test("preset fills defaults, explicit fields override, and a preset tier forces routing only", async () => {
  const service = await modelServer("success", { ladder: true });
  const h = commandHarness(service);
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  try {
    const explore = await manage(h, { action: "start", name: "finder", purpose: "list the files in src", preset: "explore" });
    assert.deepEqual([explore.preset, explore.tier, explore.options.readOnly], ["explore", "fast", true]);
    await waitFor(() => h.reports.length === 1);
    // A strong preset forces the strong tier even for a purpose that routes fast.
    const reviewed = await manage(h, { action: "start", name: "quick", purpose: "list the files in src", preset: "review" });
    assert.deepEqual([reviewed.tier, reviewed.thinking, reviewed.model], ["strong", "high", "mini-fixture/fixture-max"]);
    await waitFor(() => h.reports.length === 2);
    // An explicit field wins over the preset; the preset tier still applies to what remains.
    const overridden = await manage(h, { action: "start", name: "reader", purpose: "inspect the parser", preset: "review", readOnly: true });
    assert.equal(overridden.options.readOnly, true);
    await waitFor(() => h.reports.length === 3);
    // An explicit model wins over the preset tier.
    const pinned = await manage(h, { action: "start", name: "pinned", purpose: "list the files in src", preset: "review", model: "mini-fixture/fixture" });
    assert.deepEqual([pinned.model, pinned.tier], ["mini-fixture/fixture", undefined]);
    await waitFor(() => h.reports.length === 4);
    // A saved model also beats the preset tier.
    writeFileSync(settingsPath, JSON.stringify({ model: "mini-fixture/fixture-lite" }));
    const saved = await manage(h, { action: "start", name: "saved", purpose: "list the files in src", preset: "review" });
    assert.deepEqual([saved.model, saved.tier], ["mini-fixture/fixture-lite", undefined]);
    await waitFor(() => h.reports.length === 5);
    // The preset's instructions reach the child's prompt (request 1 is the review agent).
    assert.match(JSON.stringify(service.requests[1]), /Preset instructions: Order findings by severity/);
  } finally { await h.close(); }
});

test("a user preset overrides the built-in, bad entries warn once and never break a start", async () => {
  const service = await modelServer("success", { ladder: true });
  const h = commandHarness(service);
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  writeFileSync(settingsPath, JSON.stringify({ presets: {
    review: { tier: "fast", readOnly: true }, broken: { tier: "huge" }, "bad name": {}, plain: "text",
  } }));
  try {
    const started = await manage(h, { action: "start", name: "mine", purpose: "inspect the parser", preset: "review" });
    assert.equal(started.tier, "fast", "the user's review replaces the built-in tier");
    await waitFor(() => h.reports.length === 1);
    const warnings = h.notifications.filter((item) => item.level === "warning").map((item) => item.message);
    assert.equal(warnings.filter((message) => /preset "broken" ignored: tier must be/.test(message)).length, 1);
    assert.equal(warnings.filter((message) => /preset "bad name" ignored/.test(message)).length, 1);
    assert.equal(warnings.filter((message) => /preset "plain" ignored: it must be an object/.test(message)).length, 1);
    await manage(h, { action: "start", name: "again", purpose: "inspect the parser", preset: "explore" });
    assert.equal(h.notifications.filter((item) => /preset "broken"/.test(item.message)).length, 1, "a bad entry warns once");
    await waitFor(() => h.reports.length === 2);
  } finally { await h.close(); }
});

test("--preset selects a preset in the command, and presets lists built-in and user presets", async () => {
  const service = await modelServer("success", { ladder: true });
  const h = commandHarness(service);
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  writeFileSync(settingsPath, JSON.stringify({ presets: { mine: { readOnly: true, limits: { maxCost: 3 } } } }));
  try {
    await command(h, "--preset explore finder: list the files in src");
    const [run] = await manage(h, { action: "list" });
    assert.deepEqual([run.preset, run.tier, run.options.readOnly], ["explore", "fast", true]);
    await waitFor(() => h.reports.length === 1);
    await command(h, "--preset nope x: inspect");
    assert.match(h.notifications.at(-1).message, /Unknown preset nope/);
    await command(h, "config presets");
    const listing = h.notifications.at(-1).message.split("\n");
    assert.ok(listing.includes("review · built-in · read-only · strong tier"));
    assert.ok(listing.includes("tests · built-in · writer · default tier · tools read,edit,write,bash"));
    assert.ok(listing.includes("mine · user · read-only · maxCost 3"));
    assert.equal(listing.length, 5);
    // The tool lists the presets known when it loaded; a settings change shows after /reload.
    assert.match(h.registeredTools.get("mini_agents").description, /Presets: review, research, explore, tests\./);
  } finally { await h.close(); }
});

test("a manual writer preset from the command asks first and keeps the writer and its tools", async () => {
  const service = await modelServer("success");
  const h = commandHarness(service, { manualStartup: true });
  try {
    await command(h, "--preset tests fixer: run the parser suite");
    const [run] = await manage(h, { action: "list" });
    assert.equal(run.preset, "tests");
    assert.equal(run.options.readOnly, false);
    assert.deepEqual(run.options.tools, ["read", "edit", "write", "bash"]);
    await command(h, "stop 1");
  } finally { await h.close(); }
});

test("a cost limit stops the run after the response that reaches it, keeps the output and ends done", async () => {
  const service = await modelServer("success", { outputPrice: 1_000_000 });
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", name: "costly", purpose: "Inspect the parser", limits: { maxCost: 10 } });
    await waitFor(() => h.reports.length === 1);
    const status = await manage(h, { action: "status", id: started.id });
    assert.equal(status.state, "done");
    assert.equal(status.note, "stopped at limit: cost $10");
    assert.match(status.summary, /No actionable findings/);
    assert.equal(service.requests.length, 1);
    assert.match(h.reports[0].content, /^✓ #1 costly · .*stopped at limit: cost \$10/);
    assert.match(h.reports[0].content, /No actionable findings\./);
  } finally { await h.close(); }
});

test("an output token limit stops the run and keeps the answer in the dashboard and status", async () => {
  const service = await modelServer("success");
  const h = commandHarness(service);
  try {
    await command(h, "config limit maxOutputTokens 100");
    const started = await manage(h, { action: "start", name: "wordy", purpose: "Inspect the parser", limits: { maxOutputTokens: 50 } });
    await waitFor(() => h.reports.length === 1);
    assert.equal((await manage(h, { action: "status", id: started.id })).state, "done");
    assert.equal(service.requests.length, 1);
    assert.match((await manage(h, { action: "status", id: started.id })).note, /stopped at limit: output tokens 50/);
  } finally { await h.close(); }
});

test("a minutes limit during a tool-call response keeps the partial text, but the run fails with the reason", async () => {
  const service = await modelServer("partial");
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", name: "slow", purpose: "Inspect the parser", limits: { maxMinutes: 0.02 } });
    const waited = await manage(h, { action: "wait", ids: [started.id], timeoutSeconds: 30 });
    assert.equal(waited.outcome, "done");
    assert.equal(waited.agents[0].state, "failed");
    assert.equal(waited.agents[0].note, "stopped at limit: minutes 0.02");
    assert.equal(waited.agents[0].summary, "Partial finding.");
    assert.equal(service.requests.length, 2);
  } finally { await h.close(); }
});

test("a minutes limit with no answer ends failed with the reason, and a limit stop is never retried", async () => {
  const service = await modelServer("hang", { ladder: true });
  const h = commandHarness(service);
  try {
    // Routed to the fast tier, so a failure would normally escalate to a stronger model.
    const started = await manage(h, { action: "start", name: "lookup", purpose: "list the files in src", limits: { maxMinutes: 0.02 } });
    assert.equal(started.tier, "fast");
    const waited = await manage(h, { action: "wait", ids: [started.id], timeoutSeconds: 30 });
    assert.equal(waited.agents[0].state, "failed");
    assert.equal(waited.agents[0].summary, "stopped at limit: minutes 0.02");
    assert.equal(waited.agents[0].escalatedFrom, undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(service.requests.map((request) => request.model), ["fixture-lite"]);
    assert.match(h.reports[0].content, /^✗ #1 lookup .*stopped at limit: minutes 0.02/);
  } finally { await h.close(); }
});

test("global limits apply to every start, and a call can lower but not raise them", async () => {
  const service = await modelServer("success");
  const h = commandHarness(service);
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  writeFileSync(settingsPath, JSON.stringify({ limits: { maxOutputTokens: 50 } }));
  try {
    const capped = await manage(h, { action: "start", name: "global", purpose: "Inspect the parser" });
    await waitFor(() => h.reports.length === 1);
    assert.equal((await manage(h, { action: "status", id: capped.id })).note, "stopped at limit: output tokens 50");
    const loose = await manage(h, { action: "start", name: "loose", purpose: "Inspect the parser", limits: { maxOutputTokens: 1000 } });
    await waitFor(() => h.reports.length === 2);
    assert.equal((await manage(h, { action: "status", id: loose.id })).note, "stopped at limit: output tokens 50", "the ceiling holds");
  } finally { await h.close(); }
});

test("turning output tokens off ignores preset and per-call caps on subsequent starts", async () => {
  const service = await modelServer("success");
  const h = commandHarness(service);
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  writeFileSync(settingsPath, JSON.stringify({
    limits: { maxOutputTokens: 50, maxCost: 10 },
    presets: { capped: { limits: { maxOutputTokens: 25 } } },
  }));
  try {
    await command(h, "config limit maxOutputTokens off");
    const saved = JSON.parse(readFileSync(settingsPath, "utf8"));
    assert.deepEqual(saved.limits, { maxCost: 10 });
    const started = await manage(h, { action: "start", agents: [
      { name: "preset", purpose: "Inspect the parser", preset: "capped" },
      { name: "call", purpose: "Inspect the parser", limits: { maxOutputTokens: 25 } },
    ] });
    await waitFor(() => h.reports.length === 2);
    for (const agent of started) {
      const status = await manage(h, { action: "status", id: agent.id });
      assert.equal(status.state, "done");
      assert.equal(status.note, undefined);
      assert.match(status.summary, /No actionable findings/);
    }
    assert.equal(service.requests.length, 2);
  } finally { await h.close(); }
});

test("an unparseable settings file warns once, says presets and limits are off, and never repeats per start", async () => {
  const service = await modelServer("success", { ladder: true });
  const h = commandHarness(service);
  writeFileSync(join(h.agentDir, "mini-agents-models.json"), "{ not json");
  try {
    await manage(h, { action: "start", name: "one", purpose: "list the files in src" });
    await waitFor(() => h.reports.length === 1);
    await manage(h, { action: "start", name: "two", purpose: "list the files in src" });
    await waitFor(() => h.reports.length === 2);
    const warnings = h.notifications.filter((item) => item.level === "warning" && /cannot be parsed/.test(item.message));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].message, /user presets and limits are off/);
    assert.equal(h.notifications.filter((item) => /ignoring .*mini-agents-models\.json/.test(item.message)).length, 0, "no second warning about the saved model");
  } finally { await h.close(); }
});

test("a limit that stops an escalated retry before any answer keeps the first answer done with the limit note", async () => {
  // The fast answer costs about $0.0011, under the $0.002 cap. The retry's text-less response pushes the run past it.
  const service = await modelServer("success", { ladder: true, confidence: { "fixture-lite": "low" }, toolOnly: ["fixture-pro"] });
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", name: "lookup", purpose: "list the files in src", limits: { maxCost: 0.002 } });
    await waitFor(() => h.reports.length === 1);
    assert.deepEqual(service.requests.map((request) => request.model), ["fixture-lite", "fixture-pro"]);
    const status = await manage(h, { action: "status", id: started.id });
    assert.equal(status.state, "done");
    assert.equal(status.confidence, "low");
    assert.equal(status.model, "mini-fixture/fixture-lite");
    assert.match(status.summary, /No actionable findings/);
    assert.match(status.note, /stopped at limit: cost \$0\.002 · retry on mini-fixture\/fixture-pro failed/);
    assert.match(h.reports[0].content, /^✓ #1 lookup/);
  } finally { await h.close(); }
});

test("a run cap that stops an escalated retry keeps the first answer done with the limit note", async () => {
  // Escalation needs five minutes of the cap left, so the cap is six minutes and the clock is mocked.
  // The stronger model hangs, and the cap fires once its request has arrived.
  const previous = process.env.MINI_AGENTS_RUN_LIMIT_MS;
  process.env.MINI_AGENTS_RUN_LIMIT_MS = String(6 * 60_000);
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const service = await modelServer("success", { ladder: true, confidence: { "fixture-lite": "low" }, hangs: ["fixture-pro"] });
  const h = commandHarness(service);
  // Startup timers are mocked too, so each turn of the loop advances the clock a little and yields to I/O.
  const pump = async (done) => {
    const stop = process.hrtime.bigint() + 20_000_000_000n;
    while (!done() && process.hrtime.bigint() < stop) {
      mock.timers.tick(10);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(done(), "the run reached the expected step");
  };
  try {
    const started = await manage(h, { action: "start", name: "lookup", purpose: "list the files in src" });
    await pump(() => service.requests.length >= 2);
    assert.deepEqual(service.requests.map((request) => request.model), ["fixture-lite", "fixture-pro"]);
    mock.timers.tick(6 * 60_000);
    await pump(() => h.reports.length >= 1);
    const status = await manage(h, { action: "status", id: started.id });
    assert.equal(status.state, "done");
    assert.equal(status.confidence, "low");
    assert.equal(status.model, "mini-fixture/fixture-lite");
    assert.match(status.summary, /No actionable findings/);
    assert.match(status.note, /stopped at limit: run time 6 minutes · retry on mini-fixture\/fixture-pro failed/);
    assert.match(h.reports[0].content, /^✓ #1 lookup/);
  } finally {
    mock.timers.reset();
    await h.close();
    if (previous === undefined) delete process.env.MINI_AGENTS_RUN_LIMIT_MS;
    else process.env.MINI_AGENTS_RUN_LIMIT_MS = previous;
  }
});

test("a preset tool name the parent cannot call fails the start before anything launches", async () => {
  const service = await modelServer("write");
  const h = commandHarness(service);
  writeFileSync(join(h.agentDir, "mini-agents-models.json"), JSON.stringify({
    presets: { writer: { readOnly: false, tools: ["read", "no_such_tool"] } },
  }));
  try {
    await command(h, "--write bootstrap: Prepare parent executor");
    await waitFor(() => h.reports.length === 1);
    const parentContext = h.parent.extensionRunner.createToolContext("direct", undefined);
    await assert.rejects(manage(h, { action: "start", name: "fixer", purpose: "Fix it", preset: "writer" }, parentContext), /Preset tools not callable.*no_such_tool/);
    assert.equal((await manage(h, { action: "list" })).length, 1, "no agent was started");
  } finally { await h.close(); }
});

test("maxMinutes never raises the run limit: the 30-minute cap still stops the run", async () => {
  const previous = process.env.MINI_AGENTS_RUN_LIMIT_MS;
  process.env.MINI_AGENTS_RUN_LIMIT_MS = "1200";
  const service = await modelServer("hang");
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", name: "capped", purpose: "Inspect", limits: { maxMinutes: 999 } });
    const waited = await manage(h, { action: "wait", ids: [started.id], timeoutSeconds: 30 });
    assert.equal(waited.agents[0].state, "failed");
    assert.equal(waited.agents[0].note, "stopped at limit: run time 1200 ms");
  } finally {
    await h.close();
    if (previous === undefined) delete process.env.MINI_AGENTS_RUN_LIMIT_MS;
    else process.env.MINI_AGENTS_RUN_LIMIT_MS = previous;
  }
});
