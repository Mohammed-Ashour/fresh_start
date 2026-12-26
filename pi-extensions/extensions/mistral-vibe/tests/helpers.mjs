// Shared test setup: Pi's jiti loads the TypeScript core, Pi's pi-ai supplies the host functions,
// and tests/fake-agent.mjs stands in for vibe-acp. Nothing touches ~/.vibe or ~/.pi.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const packageDir = process.env.PI_PACKAGE_DIR
  ?? join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent");
const requirePi = createRequire(join(packageDir, "package.json"));
const { createJiti } = requirePi("jiti");
const aiDist = join(packageDir, "node_modules/@earendil-works/pi-ai/dist");
export const jiti = createJiti(import.meta.url, {
  moduleCache: false,
  alias: {
    "@earendil-works/pi-ai": join(aiDist, "compat.js"),
    "@earendil-works/pi-coding-agent": join(packageDir, "dist/index.js"),
  },
});
export const ai = await import(pathToFileURL(join(aiDist, "compat.js")));
export const extDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const core = await jiti.import(join(extDir, "core/index.ts"));
export const fakeAgent = fileURLToPath(new URL("./fake-agent.mjs", import.meta.url));

/** A private sandbox: source VIBE_HOME, cache dir and fake-agent log. Removed after the test. */
export function sandbox(t, extraEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), "mistral-vibe-test-"));
  const source = join(root, "vibe-home");
  mkdirSync(source);
  writeFileSync(join(source, "config.toml"), 'active_model = "fake-one"\n');
  const log = join(root, "fake.log");
  const env = {
    ...process.env,
    HOME: root,
    VIBE_HOME: source,
    MISTRAL_VIBE_CACHE_DIR: join(root, "cache"),
    FAKE_LOG: log,
    ...extraEnv,
  };
  delete env.MISTRAL_VIBE_DEBUG;
  const cores = [];
  // Close every core first (their processes write session logs into the sandbox), then remove it.
  t.after(async () => {
    await Promise.allSettled(cores.map((vibe) => vibe.close()));
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return {
    root, source, env, log, cores,
    events(kind) {
      if (!existsSync(log)) return [];
      const all = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      return kind ? all.filter((e) => e.event === kind) : all;
    },
  };
}

export const host = {
  createAssistantMessageEventStream: ai.createAssistantMessageEventStream,
  getCurrentTools: ai.getCurrentTools,
  getCurrentSystemPrompt: ai.getCurrentSystemPrompt,
};

/** A core wired to the fake agent. `options` go to createVibeCore; `hostApi` replaces the host functions. */
export function makeCore(t, box, options = {}, hostApi = host) {
  const vibe = core.createVibeCore(hostApi, {
    command: process.execPath,
    args: [fakeAgent],
    env: box.env,
    spareDelayMs: 0,
    persistHints: false,
    ...options,
  });
  box.cores.push(vibe);
  t.after(() => vibe.close());
  return vibe;
}

export const model = (id = "fake-one", levels = ["off", "low", "high"]) =>
  core.toHostModel({ id, name: id, levels, contextWindow: 128000 }, "mistral-vibe");

export const user = (content) => ({ role: "user", content, timestamp: Date.now() });
export const system = (content, tools = []) => ({ role: "system", content, timestamp: Date.now(), toolsAdded: tools });
export const tool = (name, description = `the ${name} tool`) => ({
  name, description, parameters: { type: "object", properties: { n: { type: "number" } } },
});
export const result = (call, text, extra = {}) => ({
  role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text }], isError: false, timestamp: Date.now(), ...extra,
});

export async function collect(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

/** Run one host call; returns { events, message } and asserts it ended with done. */
export async function call(vibe, mdl, messages, options = {}) {
  const events = await collect(vibe.streamSimple(mdl, { messages }, { sessionId: "s1", ...options }));
  const last = events.at(-1);
  assert.equal(last?.type, "done", JSON.stringify(last));
  return { events, message: last.message };
}

export function textOf(message) {
  return message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}

export function toolCalls(message) {
  return message.content.filter((b) => b.type === "toolCall");
}
