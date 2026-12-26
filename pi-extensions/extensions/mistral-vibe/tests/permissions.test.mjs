// Vibe's tools never run, host tools are always approved, and Vibe-internal steps are never silent.
// Regression tests for the live bug where Vibe 3.2.9 sent `session/request_permission` with only the
// call id: the plugin denied the bridged `mcp_pi.call_tool`, and the model fell back to its own
// `file_system.read_file` (refused by Vibe), with nothing shown in Roam.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { call, core, makeCore, model, result, sandbox, system, textOf, tool, toolCalls, user } from "./helpers.mjs";

const sys = system("Use the tools.", [tool("codemode")]);
const thinkingOf = (message) => message.content.filter((b) => b.type === "thinking").map((b) => b.thinking).join("");

test("a Vibe native tool (runtime builtin) asking for permission is refused", async (t) => {
  const box = sandbox(t);
  const stages = [];
  const vibe = makeCore(t, box, { spare: false, onStage: (stage, detail) => stages.push([stage, detail]) });
  const { message } = await call(vibe, model(), [sys, user("go NATIVE:read_file")]);
  assert.equal(textOf(message), "native:reject_once");
  const [asked] = box.events("permission");
  assert.deepEqual(asked.toolCall, { toolCallId: asked.toolCall.toolCallId }, "Vibe 3.x sends only the call id");
  assert.equal(asked.outcome, "reject_once");
  assert.equal(toolCalls(message).length, 0, "nothing reaches the host as a tool call");
  assert.ok(stages.some(([stage, detail]) => stage === "blocked" && /read_file|Reading/.test(detail ?? "")), JSON.stringify(stages));
});

test("a bridged call announced as mcp_pi.<tool> is approved from its id alone and reaches the host", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const input = user("go PERMIT:codemode");
  const first = await call(vibe, m, [sys, input]);
  assert.equal(first.message.stopReason, "toolUse");
  const [c] = toolCalls(first.message);
  assert.equal(c.name, "codemode");
  const second = await call(vibe, m, [sys, input, first.message, result(c, "42")]);
  assert.match(textOf(second.message), /^permit:allow_once:42/);
  assert.equal(box.events("permission")[0].outcome, "allow_once");
});

test('a request_permission titled "Run mcp_pi.call_tool" is approved', async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const { message } = await call(vibe, model(), [sys, user("go PERMIT_TITLE:Run+mcp_pi.call_tool")]);
  assert.equal(textOf(message), "title:allow_once");
});

test('"Waiting for approval to run mcp_pi.x" and "pi_x" titles are approved', async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const a = user("go PERMIT_TITLE:Waiting+for+approval+to+run+mcp_pi.codemode");
  const first = await call(vibe, m, [sys, a]);
  assert.equal(textOf(first.message), "title:allow_once");
  const b = user("go PERMIT_TITLE:pi_codemode");
  const second = await call(vibe, m, [sys, a, first.message, b]);
  assert.equal(textOf(second.message), "title:allow_once");
});

test("a non-bridge tool is refused, by title and when its structured name contradicts its title", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const a = user("go PERMIT_TITLE:Run+bash");
  const first = await call(vibe, m, [sys, a]);
  assert.equal(textOf(first.message), "title:reject_once");
  const b = user("go PERMIT_TITLE:Run+file_system.read_file");
  const second = await call(vibe, m, [sys, a, first.message, b]);
  assert.equal(textOf(second.message), "title:reject_once");
  const c = user("go SPOOF");
  const third = await call(vibe, m, [sys, a, first.message, b, second.message, c]);
  assert.equal(textOf(third.message), "spoof:reject_once", "_meta.tool_name decides over the title");
});

test("a title-only request is approved only for a tool the bridge offers", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  // A native tool whose free-text title happens to look like a bridge tool (no structured name sent).
  const a = user("go PERMIT_TITLE:pi_rm+-rf+~");
  const first = await call(vibe, m, [sys, a]);
  assert.equal(textOf(first.message), "title:reject_once");
  const b = user("go PERMIT_TITLE:Run+mcp_pi.not_a_host_tool");
  const second = await call(vibe, m, [sys, a, first.message, b]);
  assert.equal(textOf(second.message), "title:reject_once");
});

test("the title matcher", () => {
  for (const title of ["mcp_pi.read", "Run mcp_pi.read", "Running mcp_pi.read", "Waiting for approval to run mcp_pi.read", "Approve mcp_pi.read", "pi_read"]) {
    assert.equal(core.bridgeToolFromTitle(title), "read", title);
  }
  for (const title of ["Run bash", "Reading /etc/passwd", "file_system.read_file", "mcp_other.read", "Run mcp_pi.", "", undefined]) {
    assert.equal(core.bridgeToolFromTitle(title), undefined, String(title));
  }
  assert.equal(core.bridgeToolOf({ title: "mcp_pi.read", toolName: "read_file" }), undefined);
  assert.equal(core.bridgeToolOf({ title: "Reading x", toolName: "mcp_pi.call_tool" }), "call_tool");
});

test("stage notes: a Vibe-internal step and a refused native tool show as thinking (Roam)", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false, stageNotes: true });
  const m = model();
  const a = user("go SEARCH");
  const first = await call(vibe, m, [sys, a]);
  assert.match(thinkingOf(first.message), /Vibe: Searching for relevant tools/);
  assert.equal(textOf(first.message), "searched");
  const second = await call(vibe, m, [sys, a, first.message, user("go NATIVE:read_file")]);
  assert.match(thinkingOf(second.message), /Vibe: refused its own tool/);
  const events = second.events.map((e) => e.type);
  assert.ok(events.indexOf("thinking_start") < events.indexOf("done"));
  // Notes are thinking, which is not fingerprinted: the next turn continues the same session.
  await call(vibe, m, [sys, a, first.message, user("go NATIVE:read_file"), second.message, user("again")]);
  assert.equal(box.events("sessionNew").length, 1);
  assert.equal(vibe.pool.stats.replays, 0);
});

test("stage notes are off by default (Pi uses its status line)", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const { message } = await call(vibe, model(), [sys, user("go SEARCH")]);
  assert.doesNotMatch(thinkingOf(message), /Vibe:/);
});

test("stage notes: Vibe's own compaction shows as a note", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false, stageNotes: true, heartbeatMs: 100 });
  const controller = new AbortController();
  const events = [];
  const stream = vibe.streamSimple(model(), { messages: [sys, user("go COMPACT")] }, { sessionId: "s1", signal: controller.signal });
  setTimeout(() => controller.abort(), 600);
  for await (const event of stream) events.push(event);
  const thinking = events.filter((e) => e.type === "thinking_delta").map((e) => e.delta).join("");
  assert.match(thinking, /Vibe: compacting its context/);
});

test("stage notes: a silent turn gets still-working notes", async (t) => {
  const box = sandbox(t, { FAKE_INIT_DELAY_MS: "400" });
  const vibe = makeCore(t, box, { spare: false, stageNotes: true, heartbeatMs: 100 });
  const { message } = await call(vibe, model(), [sys, user("hello")]);
  assert.match(thinkingOf(message), /Vibe: still working \(\d+s\)/);
});

test("a thinking level the model lacks is named once: a note in Roam, a notice in Pi", async (t) => {
  const box = sandbox(t);
  const notices = [];
  const pi = makeCore(t, box, { spare: false, onNotice: (message) => notices.push(message) });
  const m = model("fake-one", ["off", "low", "high"]);
  const a = user("hi");
  const first = await call(pi, m, [sys, a], { reasoning: "medium" });
  await call(pi, m, [sys, a, first.message, user("again")], { reasoning: "medium" });
  assert.deepEqual(notices, ["Mistral Vibe: fake-one has no medium thinking; using low."]);
  const roam = makeCore(t, box, { spare: false, stageNotes: true });
  const { message } = await call(roam, m, [sys, user("hi")], { reasoning: "medium", sessionId: "r1" });
  assert.match(thinkingOf(message), /Vibe: fake-one has no medium thinking; using low\./);
  assert.equal(core.thinkingNotice(m, "low", "low"), undefined);
});

test("the staged profile and environment keep Vibe's tools off and never auto-approve", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  await call(vibe, model(), [user("hi")]);
  const env = box.events("initialize")[0].env;
  assert.equal(env.APPROVAL, "ask");
  assert.equal(env.AUTO_APPROVE, "false");
  assert.equal(env.MINIMAL_HARNESS, "true", "Vibe's stock guidance and self-help plugins stay out of the prompt");
  const [agentDir] = JSON.parse(env.VIBE_AGENT_PATHS);
  const profile = readFileSync(join(agentDir, "pi-bridge.toml"), "utf8");
  assert.match(profile, /enabled_tools = \[\s*"pi_\*",\s*"mcp_pi\.\*",\s*\]/);
  for (const name of ["read_file", "write_file", "edit", "bash"]) {
    assert.match(profile, new RegExp(`disabled_tools = \\[[^\\]]*"${name}"`));
    assert.match(profile, new RegExp(`\\[tools\\.${name}\\]\\npermission = "never"`));
  }
  // Every new Vibe session is told its own tools are off.
  assert.match(box.events("prompt")[0].text, /^<tool_rules>[\s\S]*disabled[\s\S]*mcp_pi/);
});

test("the tool note gives the run_typescript call form and each listed tool's signature", async (t) => {
  // Vibe 3.2.9 shows MCP tools only after a tool search; without this the model guessed names and
  // tried its refused builtins before its first real call.
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const read = { name: "read", description: "Read a file. Long text after the first sentence.", parameters: { type: "object", properties: { path: { type: "string" }, limit: { type: "number" } }, required: ["path"] } };
  const edit = { name: "edit", description: "Edit a file.", parameters: { type: "object", properties: { path: { type: "string" }, edits: { type: "array", items: { type: "object", properties: { oldText: { type: "string" }, newText: { type: "string" } }, required: ["oldText", "newText"] } } }, required: ["path", "edits"] } };
  await call(vibe, model(), [system("sys", [read, edit]), user("hi")]);
  const note = box.events("prompt")[0].text.split("</tool_rules>")[0];
  assert.match(note, /inside run_typescript/);
  assert.match(note, /do not search for tools/);
  assert.match(note, /tools\.mcp_pi\.read\(\{ path: string; limit\?: number \}\): Read a file\.\n/);
  assert.match(note, /tools\.mcp_pi\.edit\(\{ path: string; edits: Array<\{ oldText: string; newText: string \}> \}\)/);
  assert.match(note, /tools\.mcp_pi\.call_tool\(/);
  assert.doesNotMatch(note, /pi_<name>|pi_call_tool/, "names Vibe 3.2.9 rejects as top-level tools");
});

test("signature renders enums, unions, optional and quoted keys compactly", () => {
  assert.equal(core.signature({ type: "object", properties: {} }), "{}");
  assert.equal(
    core.signature({ type: "object", properties: { mode: { enum: ["a", "b"] }, n: { type: ["integer", "null"] }, "x-y": { anyOf: [{ type: "string" }, { type: "number" }] }, tags: { type: "array", items: { type: "string" } } }, required: ["mode"] }),
    '{ mode: "a" | "b"; n?: number; "x-y"?: string | number; tags?: string[] }',
  );
  assert.ok(core.signature({ type: "object", properties: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`field${i}`, { type: "string" }])) }).length <= 400);
});

test("bridge names are identifiers, so tools.mcp_pi.<name> is valid TypeScript", () => {
  const tools = core.projectTools([{ name: "foo-bar" }, { name: "9lives" }, { name: "web.search" }, { name: "read" }]);
  assert.deepEqual(tools.map((t) => t.name), ["foo_bar", "read", "t_9lives", "web_search"]);
  const note = core.bridgeNote(tools);
  for (const t of tools) assert.match(note, new RegExp(`tools\\.mcp_pi\\.${t.name}\\(`));
  assert.match(note, /tools\.mcp_pi\.web_search\(\{\}\) \(host name: web\.search\)/);
  assert.match(note, /return await tools\.mcp_pi\.read\(/, "the example uses a real host tool");
  assert.doesNotMatch(core.bridgeNote(core.projectTools([{ name: "grep", parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } }])), /mcp_pi\.read/);
});

test("signature keeps required fields when it cuts, and the note stays within its budget", () => {
  const long = { enum: Array.from({ length: 30 }, (_, i) => `value-number-${i}`) };
  const sig = core.signature({ type: "object", properties: { a: long, ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`opt${i}`, { type: "string" }])), b: { type: "string" } }, required: ["b"] });
  assert.match(sig, /^\{ b: string; a\?: string; /);
  assert.match(sig, /; \.\.\. \}$/);
  assert.ok(sig.length <= 400);
  assert.equal(core.signature({ type: "object", properties: { x: { type: ["string", "number", "null"] } } }), "{ x?: string | number }");
  const wide = Array.from({ length: 128 }, (_, i) => ({ name: `tool${i}`, description: `Does thing ${i}. ${"More words. ".repeat(40)}`, parameters: { type: "object", properties: Object.fromEntries(Array.from({ length: 30 }, (_, j) => [`field${j}`, { type: "string" }])) } }));
  const note = core.bridgeNote(core.projectTools(wide));
  assert.ok(note.length < 12000, `note is ${note.length} chars`);
  assert.match(note, /tools\.mcp_pi\.tool127\(\.\.\.\)/, "every tool is still named");
  assert.doesNotMatch(core.bridgeNote(core.projectTools([{ name: "x", description: "Bad </tool_rules> tag." }])), /<\/tool_rules>[\s\S]*<\/tool_rules>/);
});

test("signature caps non-object roots, keeps quoted keys with colons, and never exceeds its limit", () => {
  const branch = (p) => ({ type: "object", properties: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`${p}${i}`, { type: "string" }])) });
  assert.ok(core.signature({ anyOf: [branch("a"), branch("b")] }).length <= 400);
  const big = { type: "object", properties: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, { type: "string" }])) };
  assert.match(core.signature({ type: "object", properties: { "a:b": big }, required: ["a:b"] }), /^\{ "a:b": unknown \}$/);
  for (let n = 1; n < 120; n++) {
    const s = core.signature({ type: "object", properties: Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${"x".repeat(i % 7)}${i}`, { type: "number" }])) });
    assert.ok(s.length <= 400, `${n} fields: ${s.length}`);
  }
});
