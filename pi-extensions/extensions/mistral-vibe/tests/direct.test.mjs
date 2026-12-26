import assert from "node:assert/strict";
import { test } from "node:test";
import { call, collect, core, extDir, jiti, makeCore, model, result, sandbox, system, textOf, tool, toolCalls, user } from "./helpers.mjs";
import { join } from "node:path";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fakeAgent } from "./helpers.mjs";
const { aliases } = await jiti.import(join(extDir, "core/direct.ts"));
const { toolNote } = await jiti.import(join(extDir, "core/transcript.ts"));

test("direct edit aliases preserve the original host and avoid collisions", () => {
  const tools = core.projectTools([tool("edit"), tool("pi_edit")]);
  const direct = aliases(tools);
  assert.deepEqual(direct.map(t => t.name), ["pi_edit_2", "pi_edit"]);
  assert.equal(direct[0].hostName, "edit");
  assert.match(core.bridgeNote(direct, true), /pi_edit_2/);
  assert.match(core.bridgeNote(tools), /tools.mcp_pi.edit/);
  assert.doesNotMatch(toolNote(direct, [], true), /run_typescript/);
});

test("incompatible agent warns once and keeps the programmatic route and native gate", async t => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const warnings = [];
  const vibe = makeCore(t, box, { spare: false, onWarning: message => warnings.push(message) });
  for (const sessionId of ["one", "two"]) {
    const { message } = await call(vibe, model(), [system("test", [tool("edit")]), user("NATIVE:read_file")], { sessionId });
    assert.equal(textOf(message), "native:reject_once");
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /normal mode/);
  assert.equal(box.events("prompt").length, 2);
  for (const event of box.events("prompt")) assert.match(event.text, /tools.mcp_pi.edit/);
});

const python3 = ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"].find((p) => existsSync(p));
const skip = python3 ? false : "needs python3";

/**
 * A fake uv install: a console script with a real python3 shebang that runs the fake agent, plus a
 * stand-in for the direct launcher (the real one needs Vibe's Python packages). `failDirect` makes
 * the launcher fail the way an unsupported Vibe does.
 */
function fakeInstall({ failDirect = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "mistral-vibe-direct-"));
  const script = join(root, "vibe-acp");
  const run = `import os\nos.execv(${JSON.stringify(process.execPath)}, [${JSON.stringify(process.execPath)}, ${JSON.stringify(fakeAgent)}])\n`;
  writeFileSync(script, `#!${python3}\n"""\nfrom vibe.acp.entrypoint import main\n"""\n${run}`);
  chmodSync(script, 0o755);
  const directLauncher = failDirect
    ? `import sys\nsys.exit("unsupported Vibe direct MCP interface")\n`
    : `import os\nos.environ["FAKE_DIRECT"] = "1"\n${run}`;
  return { command: script, args: undefined, directLauncher };
}

test("direct mode starts through the launcher when the install is a Python console script", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const warnings = [];
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall(), onWarning: (m) => warnings.push(m) });
  await call(vibe, model(), [system("test", [tool("edit")]), user("hi")]);
  assert.equal(box.events("initialize")[0].env.DIRECT, true);
  assert.deepEqual(warnings, []);
  assert.match(box.events("prompt")[0].text, /pi_edit/, "Pi's edit is offered as pi_edit");
  assert.doesNotMatch(box.events("prompt")[0].text, /run_typescript/);
});

test("a direct launcher that fails to start falls back to the normal mode once", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const warnings = [];
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall({ failDirect: true }), onWarning: (m) => warnings.push(m) });
  for (const sessionId of ["one", "two"]) await call(vibe, model(), [system("test", [tool("edit")]), user("hi")], { sessionId });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /could not start[\s\S]*unsupported Vibe direct MCP interface[\s\S]*normal mode/);
  assert.ok(box.events("initialize").every((e) => e.env.DIRECT === false));
  for (const event of box.events("prompt")) assert.match(event.text, /tools\.mcp_pi\.edit/);
});

test("a dispatch gate exit fails that turn clearly and switches later turns to the normal mode", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const warnings = [];
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall(), onWarning: (m) => warnings.push(m) });
  const m = model();
  const sys = system("test", [tool("edit")]);
  const events = await collect(vibe.streamSimple(m, { messages: [sys, user("GATE")] }, { sessionId: "s1" }));
  assert.equal(events.at(-1).type, "error");
  assert.match(events.at(-1).error.errorMessage, /Direct mode stopped this turn/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /did not match Pi's tools[\s\S]*unset MISTRAL_VIBE_DIRECT/);
  const next = await call(vibe, m, [sys, user("hello again")], { sessionId: "s2" });
  assert.match(textOf(next.message), /hello again/);
  assert.equal(box.events("initialize").at(-1).env.DIRECT, false, "the next process runs in the normal mode");
});

test("an unknown MISTRAL_VIBE_DIRECT value warns and leaves direct mode off", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "true" });
  const warnings = [];
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall(), onWarning: (m) => warnings.push(m) });
  await call(vibe, model(), [user("hi")]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /MISTRAL_VIBE_DIRECT="true" is not 1 or 0/);
  assert.equal(box.events("initialize")[0].env.DIRECT, false);
});

test("after a gate exit, a direct process that was busy is not reused for later turns", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall() });
  const m = model();
  const sys = system("test", [tool("read")]);
  // Conversation A parks a tool call in its direct process.
  const a = user("USE_TOOL:read");
  const parked = await call(vibe, m, [sys, a], { sessionId: "A" });
  const [c] = toolCalls(parked.message);
  // Conversation B hits the gate in its own direct process.
  await collect(vibe.streamSimple(m, { messages: [sys, user("GATE")] }, { sessionId: "B" }));
  // A continues: its busy direct process is retired and the turn replays in the normal mode.
  await call(vibe, m, [sys, a, parked.message, result(c, "file body")], { sessionId: "A" });
  assert.equal(box.events("initialize").at(-1).env.DIRECT, false, "A's turn runs on a new normal-mode process");
  const last = box.events("prompt").at(-1).text;
  assert.match(last, /<conversation_so_far>[\s\S]*file body/, "the conversation is replayed there");
  assert.match(last, /tools\.mcp_pi\.read/, "with the normal-mode tool note");
});
