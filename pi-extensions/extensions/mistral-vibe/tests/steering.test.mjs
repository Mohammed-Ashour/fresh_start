// Regression tests for the lost-steering bug (port of /tmp/vibe-research/steer.test.ts).
// Old logic: a user message the host placed after the delivered tool results was never sent to
// Vibe and was then counted as synced. Both Pi (agent-loop) and Pi Roam (Durable applyBoundary at
// postTools) place steering after the tool results, so both orderings are covered here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { call, makeCore, model, result, sandbox, system, textOf, tool, toolCalls, user } from "./helpers.mjs";

const sys = system("Use the tools.", [tool("codemode")]);

async function steeredRun(t, options, buildTail) {
  const box = sandbox(t);
  const vibe = makeCore(t, box, options);
  const m = model();
  const input = user("run it USE_TOOL:codemode");
  const first = await call(vibe, m, [sys, input]);
  assert.equal(first.message.stopReason, "toolUse");
  const [callBlock] = toolCalls(first.message);
  assert.equal(callBlock.name, "codemode");
  assert.deepEqual(callBlock.arguments, { n: 1 });
  const done = result(callBlock, "42");
  const tail = buildTail(done);
  const second = await call(vibe, m, [sys, input, first.message, ...tail]);
  const third = await call(vibe, m, [sys, input, first.message, ...tail, second.message, user("NEXT-TOKEN")]);
  return { box, vibe, first, second, third };
}

/** Everything Vibe received: prompts and tool results. */
function received(box) {
  return [...box.events("prompt").map((e) => e.text), ...box.events("toolResult").map((e) => e.text)].join("\n");
}

test("steering after a tool result reaches Vibe inside the same prompt (Pi order)", async (t) => {
  const { box, second } = await steeredRun(t, {}, (done) => [done, user("STEER-TOKEN: actually use port 9000")]);
  const results = box.events("toolResult");
  assert.equal(results.length, 1);
  assert.match(results[0].text, /^42/);
  assert.match(results[0].text, /<user_message_sent_while_you_were_working>[\s\S]*STEER-TOKEN/);
  assert.match(textOf(second.message), /tool-result:42/);
  assert.match(textOf(second.message), /STEER-TOKEN/, "Vibe saw the steer at its next step");
  // Delivered once: the next turn sends only NEXT-TOKEN, not the steer again.
  const prompts = box.events("prompt");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].text, /NEXT-TOKEN/);
  assert.doesNotMatch(prompts[1].text, /STEER-TOKEN/);
});

test("steering after a tool-set change and a system patch (Roam postTools order) is delivered", async (t) => {
  const patch = { role: "system", content: "", toolsAdded: [tool("grep")], timestamp: Date.now() };
  const { box } = await steeredRun(t, {}, (done) => [done, patch, user("STEER-A"), user("STEER-B")]);
  const delivered = box.events("toolResult")[0].text;
  assert.match(delivered, /STEER-A[\s\S]*STEER-B/, "all queued steers (Roam steeringMode all) arrive in order");
  assert.match(delivered, /tools_changed[\s\S]*grep/, "the tool change rides along");
  assert.equal(box.events("sessionNew").length, 1, "no rebuild");
});

test("follow-up mode sends steering as a second prompt in the same host call", async (t) => {
  const { box, second } = await steeredRun(t, { steer: "followup" }, (done) => [done, user("STEER-TOKEN")]);
  const prompts = box.events("prompt").map((e) => e.text);
  assert.equal(prompts.length, 3);
  assert.match(prompts[1], /STEER-TOKEN/);
  assert.match(prompts[2], /NEXT-TOKEN/);
  assert.doesNotMatch(box.events("toolResult")[0].text, /STEER-TOKEN/);
  assert.match(textOf(second.message), /tool-result:42[\s\S]*reply 2/, "both outputs stream into one assistant message");
});

test("the regression check fails on the old logic (steering dropped and marked synced)", async (t) => {
  const { box } = await steeredRun(t, { steer: "off" }, (done) => [done, user("STEER-TOKEN")]);
  const all = received(box);
  assert.match(all, /NEXT-TOKEN/);
  assert.doesNotMatch(all, /STEER-TOKEN/, "the old behaviour loses the steer; the tests above would fail on it");
});

test("steering after a text-only answer (final boundary) is sent with the next prompt", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box);
  const m = model();
  const a = user("hello");
  const first = await call(vibe, m, [sys, a]);
  await call(vibe, m, [sys, a, first.message, user("STEER-1"), user("FOLLOW-2")]);
  const prompts = box.events("prompt");
  assert.match(prompts[1].text, /STEER-1[\s\S]*FOLLOW-2/);
});

test("steering survives an aborted resume: it is sent on the next call, not lost", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { steer: "followup" });
  const m = model();
  const input = user("go USE_TOOL:codemode");
  const first = await call(vibe, m, [sys, input]);
  const [c] = toolCalls(first.message);
  const steer = user("STEER-LATE");
  const controller = new AbortController();
  controller.abort();
  const events = [];
  for await (const e of vibe.streamSimple(m, { messages: [sys, input, first.message, result(c, "7"), steer] }, { sessionId: "s1", signal: controller.signal })) events.push(e);
  assert.equal(events.at(-1).type, "error");
  await call(vibe, m, [sys, input, first.message, result(c, "7"), steer, user("NEXT")]);
  assert.match(received(box), /STEER-LATE/);
});
