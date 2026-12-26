// The provider as Roam loads it: pi-ai from @earendil-works/pi-roam/v1/worker, the fake vibe-acp,
// and Durable's steering order (writes, then steers in id order, after the step's tool results).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, AssistantMessageEvent, Message, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";
import { cacheFile, writeCache } from "../../core/index.ts";
import { createRoamRuntime, warmChoice } from "../runtime.ts";

const agent = fileURLToPath(new URL("../../tests/fake-agent.mjs", import.meta.url));

function sandbox(t: { after(fn: () => void | Promise<void>): void }) {
  const root = mkdtempSync(join(tmpdir(), "mistral-vibe-roam-"));
  const source = join(root, "vibe-home");
  mkdirSync(source);
  writeFileSync(join(source, "config.toml"), "");
  const log = join(root, "fake.log");
  const closers: (() => Promise<void>)[] = [];
  // Runtimes close first (their vibe-acp processes write session logs into the sandbox).
  t.after(async () => {
    await Promise.allSettled(closers.map((close) => close()));
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const env = { ...process.env, HOME: root, VIBE_HOME: source, MISTRAL_VIBE_CACHE_DIR: join(root, "cache"), FAKE_LOG: log };
  const events = (kind: string) => existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === kind)
    : [];
  return { env, events, closers };
}

const model = {
  id: "fake-one", name: "Fake", api: "vibe-acp", provider: "thing-123", baseUrl: "process://vibe-acp", reasoning: true,
  thinkingLevelMap: { off: "off", low: "low", high: "high" }, input: ["text", "image"] as ("text" | "image")[],
  contextWindow: 128000, maxTokens: 32000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const user = (content: string): Message => ({ role: "user", content, timestamp: Date.now() });
const system: Message = {
  role: "system", content: "Use the tools.", timestamp: Date.now(),
  toolsAdded: [{ name: "codemode", description: "Run code", parameters: { type: "object", properties: { n: { type: "number" } } } }],
};

async function done(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessage> {
  let last: AssistantMessageEvent | undefined;
  for await (const event of stream) last = event;
  assert.equal(last?.type, "done", JSON.stringify(last));
  return (last as Extract<AssistantMessageEvent, { type: "done" }>).message;
}

async function steered(t: { after(fn: () => void | Promise<void>): void }, tail: (result: Message) => Message[]) {
  const box = sandbox(t);
  const runtime = createRoamRuntime({ command: process.execPath, args: [agent], env: box.env, spare: false, persistHints: false });
  box.closers.push(() => runtime.close());
  const p = runtime.provider;
  const input = user("run USE_TOOL:codemode");
  const ctx = (messages: Message[]) => ({ messages }) as TranscriptContext;
  const first = await done(p.streamSimple(model as never, ctx([system, input]), { sessionId: "conv-1" }));
  assert.equal(first.stopReason, "toolUse");
  const call = first.content.find((b) => b.type === "toolCall");
  assert.ok(call && call.type === "toolCall");
  const result: Message = { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "42" }], isError: false, timestamp: Date.now() };
  // Roam persists the transcript: every message comes back as a new object (structured clone).
  const persisted = structuredClone([system, input, first, ...tail(result)]);
  const second = await done(p.streamSimple(model as never, ctx(persisted), { sessionId: "conv-1" }));
  return { box, second };
}

test("Roam postTools order: steering after the tool result reaches Vibe in the same prompt", async (t) => {
  const { box, second } = await steered(t, (result) => [result, user("STEER-TOKEN")]);
  assert.match(box.events("toolResult")[0].text, /^42[\s\S]*STEER-TOKEN/);
  assert.ok(second.content.some((b) => b.type === "text" && b.text.includes("STEER-TOKEN")));
});

test("Roam steeringMode all: several steers after a write arrive together, in order", async (t) => {
  const write: Message = { role: "system", content: "The user renamed the file.", timestamp: Date.now() };
  const { box } = await steered(t, (result) => [result, write, user("STEER-1"), user("STEER-2")]);
  const text = box.events("toolResult")[0].text;
  assert.match(text, /renamed the file[\s\S]*STEER-1[\s\S]*STEER-2/);
  assert.equal(box.events("sessionNew").length, 1);
  assert.equal(box.events("prompt").length, 1, "the cloned transcript continued the live prompt: no rebuild");
});

test("prewarm follows the session settings only for our providers", () => {
  const ours = new Set(["thing-123"]);
  const choice = { provider: "thing-123", model: "fake-one", thinking: "high" };
  assert.deepEqual(warmChoice({ known: true, model: choice }, ours), choice);
  assert.equal(warmChoice({ known: true, model: { ...choice, provider: "anthropic" } }, ours), undefined);
  assert.equal(warmChoice({ known: false }, ours), undefined);
  assert.equal(warmChoice({ known: true, ended: true, model: choice }, ours), undefined);
  const conversations = new Map([["c1", { model: choice }]]);
  assert.deepEqual(warmChoice({ known: true, model: null, conversations }, ours), choice);
});

test("follow() prewarms a configured session before the first request", async (t) => {
  const box = sandbox(t);
  const runtime = createRoamRuntime({ command: process.execPath, args: [agent], env: box.env, spare: false, persistHints: false });
  box.closers.push(() => runtime.close());
  // Roam stores host levels; the cached catalog maps them to Vibe values.
  writeCache(cacheFile(box.env), { at: Date.now(), source: "test", models: [{ id: "fake-two", name: "Fake Two", levels: ["low", "high", "max"] }] });
  runtime.follow({ known: true, model: { provider: "thing-123", model: "fake-two", thinking: "max" } }, new Set(["thing-123"]));
  const end = Date.now() + 5000;
  while (box.events("config").length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(box.events("config").map((e: { id: string; value: string }) => [e.id, e.value]), [["model", "fake-two"], ["thinking", "max"]]);
  assert.equal(box.events("sessionNew").length, 1);
});

test("Roam shows Vibe-internal steps and refused Vibe tools as thinking notes; host tools still run", async (t) => {
  const box = sandbox(t);
  const runtime = createRoamRuntime({ command: process.execPath, args: [agent], env: box.env, spare: false, persistHints: false });
  box.closers.push(() => runtime.close());
  const p = runtime.provider;
  const ctx = (messages: Message[]) => ({ messages }) as TranscriptContext;
  const thinking = (m: AssistantMessage) => m.content.map((b) => (b.type === "thinking" ? b.thinking : "")).join("");
  const a = user("go SEARCH");
  const first = await done(p.streamSimple(model as never, ctx([system, a]), { sessionId: "conv-n" }));
  assert.match(thinking(first), /Vibe: Searching for relevant tools/);
  const b = user("go NATIVE:read_file");
  const second = await done(p.streamSimple(model as never, ctx([system, a, first, b]), { sessionId: "conv-n" }));
  assert.match(thinking(second), /Vibe: refused its own tool/);
  assert.equal(box.events("permission")[0].outcome, "reject_once");
  const c = user("go PERMIT:codemode");
  const third = await done(p.streamSimple(model as never, ctx([system, a, first, b, second, c]), { sessionId: "conv-n" }));
  assert.equal(third.stopReason, "toolUse", "the bridged call reached Roam as a tool call");
  assert.equal(box.events("permission")[1].outcome, "allow_once");
});
