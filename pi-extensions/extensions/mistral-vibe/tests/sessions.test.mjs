// No needless replays: cancel keeps the session, tool-set changes need no rebuild, rebuilds prefer
// fork/resume, a real replay keeps tool calls structured. Plus images and Vibe compaction.
import assert from "node:assert/strict";
import { test } from "node:test";
import { call, collect, core, host, makeCore, model, result, sandbox, system, textOf, tool, toolCalls, user } from "./helpers.mjs";

const until = async (check, ms = 10000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function abortAfterFirstDelta(vibe, m, messages) {
  const controller = new AbortController();
  const events = [];
  for await (const e of vibe.streamSimple(m, { messages }, { sessionId: "s1", signal: controller.signal })) {
    events.push(e);
    if (e.type === "text_delta") controller.abort();
  }
  return events;
}

test("Esc during a reply cancels the ACP prompt and keeps the session", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const a = user("SLOW please");
  const events = await abortAfterFirstDelta(vibe, m, [a]);
  const last = events.at(-1);
  assert.equal(last.type, "error");
  assert.equal(last.reason, "aborted");
  await until(() => box.events("cancel").length === 1);
  // Pi keeps the aborted reply in the transcript; it must not count as a divergence.
  const next = await call(vibe, m, [a, last.error, user("try again")]);
  assert.match(textOf(next.message), /try again/);
  assert.equal(box.events("initialize").length, 1, "same process");
  assert.equal(box.events("sessionNew").length, 1, "same session");
  assert.equal(vibe.pool.stats.replays, 0);
  assert.match(box.events("prompt").at(-1).text, /interrupted/);
});

test("Esc during a host tool (no tool result) keeps the session too", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const until = async (check, ms = 10000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const sys = system("sys", [tool("bash")]);
  const input = user("USE_TOOL:bash");
  const parked = await call(vibe, m, [sys, input]);
  assert.equal(parked.message.stopReason, "toolUse");
  // The host never answered the call and the user typed something new.
  const next = await call(vibe, m, [sys, input, parked.message, user("never mind")]);
  assert.match(textOf(next.message), /never mind/);
  assert.equal(box.events("sessionNew").length, 1);
  assert.equal(vibe.pool.stats.replays, 0);
});

test("a tool-set change updates the bridge without rebuilding; new tools work through call_tool", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const sys = system("sys", [tool("read")]);
  const a = user("hello");
  const r1 = await call(vibe, m, [sys, a]);
  const patch = { role: "system", content: "", toolsAdded: [tool("grep", "search files")], toolsRemoved: [{ name: "read" }], timestamp: Date.now() };
  const b = user("USE_TOOL:call_tool");
  const parked = await call(vibe, m, [sys, a, r1.message, patch, b]);
  assert.equal(box.events("sessionNew").length, 1, "no new session");
  assert.equal(vibe.pool.stats.replays, 0);
  const prompt = box.events("prompt").at(-1).text;
  assert.match(prompt, /tools_changed[\s\S]*run_typescript through tools\.mcp_pi\.call_tool\([\s\S]*grep[\s\S]*no longer available[\s\S]*read/);
  // The fake calls call_tool with {n:1} (no name): the bridge answers with the available list, not a park.
  assert.equal(parked.message.stopReason, "stop");
  assert.match(textOf(parked.message), /Available: grep/);
});

test("call_tool routes a newly added tool to the host by name", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const sys = system("sys", [tool("read")]);
  const a = user("hello");
  const r1 = await call(vibe, m, [sys, a]);
  const patch = { role: "system", content: "", toolsAdded: [tool("grep")], timestamp: Date.now() };
  const b = user("CALL_TOOL:grep");
  const parked = await call(vibe, m, [sys, a, r1.message, patch, b]);
  const [c] = toolCalls(parked.message);
  assert.equal(c.name, "grep", "the host runs its own tool name");
  assert.deepEqual(c.arguments, { n: 5 });
  const done = await call(vibe, m, [sys, a, r1.message, patch, b, parked.message, result(c, "found")]);
  assert.match(textOf(done.message), /meta-result:found/);
  assert.equal(box.events("sessionNew").length, 1);
});

test("a branch of a conversation forks its Vibe session instead of replaying", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box);
  const m = model();
  const sys = system("sys");
  const a = user("one");
  const r1 = await call(vibe, m, [sys, a], { sessionId: "main" });
  const b = user("two");
  const r2 = await call(vibe, m, [sys, a, r1.message, b], { sessionId: "main" });
  // A fork of `main` at its latest message, as a new host session (Roam fork, Pi /fork at the end).
  const forked = await call(vibe, m, [sys, a, r1.message, b, r2.message, user("branch")], { sessionId: "fork" });
  assert.match(textOf(forked.message), /branch/);
  assert.equal(box.events("sessionFork").length, 1);
  assert.equal(vibe.pool.stats.replays, 0);
  assert.doesNotMatch(box.events("prompt").at(-1).text, /conversation_so_far/);
  assert.doesNotMatch(box.events("prompt").at(-1).text, /<tool_rules>/, "a fork keeps the note from its parent session");
  // A branch from the middle cannot be forked (Vibe forks at the end): it is replayed instead.
  await call(vibe, m, [sys, a, r1.message, user("middle")], { sessionId: "mid" });
  assert.equal(vibe.pool.stats.replays, 1);
});

test("an edited transcript is replayed once, with tool calls and results kept structured", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const sys = system("SYSTEM-PROMPT", [tool("read")]);
  const a = user("USE_TOOL:read");
  const parked = await call(vibe, m, [sys, a]);
  const [c] = toolCalls(parked.message);
  const done = await call(vibe, m, [sys, a, parked.message, result(c, "file body")]);
  // Edit: same history, a different last user message after a different prefix (retry of an edited turn).
  const edited = { ...done.message, content: [{ type: "text", text: "something else" }] };
  await call(vibe, m, [sys, a, parked.message, result(c, "file body"), edited, user("continue")]);
  const replay = box.events("prompt").at(-1).text;
  assert.match(replay, /<system_instructions>\nSYSTEM-PROMPT/);
  assert.match(replay, new RegExp(`<tool_call id="${c.id}" name="read">\\{"n":1\\}</tool_call>`));
  assert.match(replay, new RegExp(`<tool_result id="${c.id}" name="read">\\nfile body`));
  assert.match(replay, /continue/);
  assert.equal(vibe.pool.stats.replays, 1);
});

test("user images go to Vibe as ACP image blocks when it supports them", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const png = { type: "image", mimeType: "image/png", data: Buffer.from("fake-png").toString("base64") };
  await call(vibe, model(), [{ role: "user", content: [{ type: "text", text: "what is this" }, png], timestamp: Date.now() }]);
  assert.equal(box.events("prompt")[0].images, 1);
});

test("without image support, images become a text placeholder", async (t) => {
  const box = sandbox(t, { FAKE_NO_IMAGES: "1" });
  const vibe = makeCore(t, box, { spare: false });
  const png = { type: "image", mimeType: "image/png", data: "AAAA" };
  await call(vibe, model(), [{ role: "user", content: [{ type: "text", text: "look" }, png], timestamp: Date.now() }]);
  const prompt = box.events("prompt")[0];
  assert.equal(prompt.images, 0);
  assert.match(prompt.text, /image omitted/);
});

test("tool-result images go back to Vibe as MCP image content", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const sys = system("sys", [tool("screenshot")]);
  const input = user("USE_TOOL:screenshot");
  const parked = await call(vibe, m, [sys, input]);
  const [c] = toolCalls(parked.message);
  const withImage = result(c, "here", { content: [{ type: "text", text: "here" }, { type: "image", mimeType: "image/png", data: "AAAA" }] });
  await call(vibe, m, [sys, input, parked.message, withImage]);
  assert.equal(box.events("toolResult")[0].images, 1);
});

test("Vibe starting its own compaction ends the turn with a context-overflow error", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const events = await collect(vibe.streamSimple(model(), { messages: [user("COMPACT")] }, { sessionId: "s1" }));
  const last = events.at(-1);
  assert.equal(last.type, "error");
  assert.match(last.error.errorMessage, /context window exceeded/i);
});

test("text and thinking stream as balanced blocks with usage", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const { events, message } = await call(vibe, model(), [user("hello")], { reasoning: "high" });
  const types = events.map((e) => e.type);
  assert.deepEqual(types, ["start", "thinking_start", "thinking_delta", "thinking_end", "text_start", "text_delta", "text_end", "done"]);
  assert.equal(message.content[0].thinking, "thinking about it");
  assert.equal(message.usage.input, 60);
  assert.equal(message.usage.cacheRead, 40);
  assert.equal(message.usage.output, 10);
});

test("call_tool accepts a name copied with the tools.mcp_pi. prefix", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const sys = system("sys", [tool("read")]);
  const a = user("hello");
  const r1 = await call(vibe, m, [sys, a]);
  const patch = { role: "system", content: "", toolsAdded: [tool("grep")], timestamp: Date.now() };
  const b = user("CALL_TOOL:tools.mcp_pi.grep");
  const parked = await call(vibe, m, [sys, a, r1.message, patch, b]);
  assert.equal(toolCalls(parked.message)[0].name, "grep");
});

test("a replay lists only tools Vibe listed and that are unchanged", () => {
  const byName = Object.fromEntries(core.projectTools([{ name: "read" }, { name: "grep" }, { name: "edit" }]).map((t) => [t.name, t]));
  const { read, grep, edit } = byName;
  const [readChanged] = core.projectTools([{ name: "read", description: "new description" }]);
  assert.deepEqual(core.directTools(undefined, [read, grep]).map((t) => t.name), ["read", "grep"], "before listing: the registry");
  // Listed read+grep; now grep is gone, read changed, edit is new: nothing stays direct.
  assert.deepEqual(core.directTools([read, grep], [readChanged, edit]).map((t) => t.name), []);
  assert.deepEqual(core.directTools([read, grep], [read, edit]).map((t) => t.name), ["read"]);
});

test("a new session sends the system prompt once, not again as a system update", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  await call(vibe, model(), [system("SYSTEM-PROMPT-ONCE"), user("hi")]);
  const prompt = box.events("prompt")[0].text;
  assert.equal(prompt.split("SYSTEM-PROMPT-ONCE").length - 1, 1, "the system prompt appears exactly once");
  assert.doesNotMatch(prompt, /<system_update>/);
  assert.match(prompt, /<system_instructions>\nSYSTEM-PROMPT-ONCE/);
});

test("a replay does not repeat a system patch that the composed prompt already holds", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const sys = system("BASE-PROMPT");
  const a = user("one");
  const r1 = await call(vibe, m, [sys, a]);
  const patch = { role: "system", content: "", sections: { rules: "<rules>PATCHED-RULE</rules>" }, timestamp: Date.now() };
  // An edited earlier answer forces a rebuild with the patch in the trailing messages.
  const edited = { ...r1.message, content: [{ type: "text", text: "something else" }] };
  await call(vibe, m, [sys, a, edited, patch, user("two")]);
  const replay = box.events("prompt").at(-1).text;
  assert.match(replay, /<system_instructions>[\s\S]*PATCHED-RULE[\s\S]*<\/system_instructions>/);
  assert.equal(replay.split("PATCHED-RULE").length - 1, 1, "the patch is not sent a second time");
});

test("without a composed prompt from the host, later system updates are still sent on a rebuild", async (t) => {
  const box = sandbox(t);
  const { getCurrentSystemPrompt, ...noComposer } = host;
  const vibe = makeCore(t, box, { spare: false }, noComposer);
  const m = model();
  const sys = system("BASE-ONLY");
  const a = user("one");
  const r1 = await call(vibe, m, [sys, a]);
  const patch = { role: "system", content: "", sections: { rules: "<rules>LATE-RULE</rules>" }, timestamp: Date.now() };
  const edited = { ...r1.message, content: [{ type: "text", text: "something else" }] };
  await call(vibe, m, [sys, a, edited, patch, user("two")]);
  const replay = box.events("prompt").at(-1).text;
  assert.equal(replay.split("BASE-ONLY").length - 1, 1);
  assert.match(replay, /<system_update>[\s\S]*LATE-RULE/);
});

test("a section patched twice before a rebuild is not resent with its older value", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const sys = system("BASE-PROMPT");
  const a = user("one");
  const r1 = await call(vibe, m, [sys, a]);
  const first = { role: "system", content: "", sections: { model: "<model>MODEL-A</model>" }, timestamp: Date.now() };
  const second = { role: "system", content: "", sections: { model: "<model>MODEL-B</model>" }, timestamp: Date.now() };
  const edited = { ...r1.message, content: [{ type: "text", text: "something else" }] };
  await call(vibe, m, [sys, a, edited, first, second, user("two")]);
  const replay = box.events("prompt").at(-1).text;
  assert.match(replay, /<system_instructions>[\s\S]*MODEL-B[\s\S]*<\/system_instructions>/);
  assert.doesNotMatch(replay, /MODEL-A/, "the overridden value never reaches Vibe");
  assert.doesNotMatch(replay, /<system_update>/);
});

test("a replay with more images than Vibe accepts keeps the 8 most recent and notes the rest", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const png = (n) => ({ type: "image", mimeType: "image/png", data: Buffer.from(`png-${n}`).toString("base64") });
  // 17 screenshots across earlier turns, as in a long Roam conversation, then a rebuild.
  const history = [];
  for (let i = 0; i < 17; i++) {
    history.push({ role: "user", content: [{ type: "text", text: `shot ${i}` }, png(i)], timestamp: Date.now() });
    history.push({ role: "assistant", content: [{ type: "text", text: `seen ${i}` }], api: "vibe-acp", provider: "mistral-vibe", model: "fake-one", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() });
  }
  const reply = await call(vibe, m, [...history, user("continue")]);
  assert.match(textOf(reply.message), /continue/);
  const prompt = box.events("prompt").at(-1);
  assert.equal(prompt.images, 8);
  assert.equal(prompt.text.split("earlier image left out").length - 1, 9);
});

test("capImages keeps the newest images and notes images Vibe would refuse", () => {
  const png = (n) => ({ type: "image", mimeType: "image/png", data: Buffer.from(`png-${n}`).toString("base64") });
  const kept = core.capImages(Array.from({ length: 17 }, (_, i) => png(i))).filter((b) => b.type === "image");
  assert.deepEqual(kept.map((b) => Buffer.from(b.data, "base64").toString()), Array.from({ length: 8 }, (_, i) => `png-${i + 9}`));
  const bad = [
    { type: "image", mimeType: "image/bmp", data: "eA==" },
    { type: "image", mimeType: "image/png", data: "not base64!" },
    { type: "image", mimeType: "image/png", data: "A".repeat(Math.ceil((7.5 * 1024 * 1024 + 4) / 3) * 4) },
    png("ok"),
  ];
  const out = core.capImages(bad);
  assert.equal(out.filter((b) => b.type === "image").length, 1);
  const text = out.filter((b) => b.type === "text").map((b) => b.text).join("");
  assert.match(text, /image\/bmp is not supported[\s\S]*not valid base64[\s\S]*larger than 7.5 MB/);
});

test("capImages leaves prompts within the limit untouched", () => {
  const png = { type: "image", mimeType: "image/png", data: "eA==" };
  const blocks = [{ type: "text", text: "a" }, png, { type: "text", text: "b" }];
  assert.deepEqual(core.capImages(blocks), blocks);
  const many = Array.from({ length: 10 }, () => png);
  const capped = core.capImages(many, 8);
  assert.equal(capped.filter((b) => b.type === "image").length, 8);
  assert.equal(capped[0].type, "text", "the two oldest images became one note block");
});
