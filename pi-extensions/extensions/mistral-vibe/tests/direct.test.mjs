import assert from "node:assert/strict";
import { test } from "node:test";
import { call, core, extDir, jiti, makeCore, model, sandbox, system, textOf, tool, user } from "./helpers.mjs";
import { join } from "node:path";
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
  assert.match(warnings[0], /programmatic MCP/);
  assert.equal(box.events("prompt").length, 2);
  for (const event of box.events("prompt")) assert.match(event.text, /tools.mcp_pi.edit/);
});
