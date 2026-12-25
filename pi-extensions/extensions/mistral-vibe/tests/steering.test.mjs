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

// The oracle check: every steering scenario above, run on the old logic ("off" drops steering after
// tool results and still counts it as synced, exactly what pi-vibe-acp's resume path did) must lose
// the steer, and the fixed logic must deliver it exactly once. If the fix regressed to the old
// behaviour, these scenarios would detect it.
const scenarios = {
  "Pi order": (done) => [done, user("STEER-TOKEN")],
  "Roam postTools order with a system patch": (done) => [done, { role: "system", content: "", toolsAdded: [tool("grep")], timestamp: Date.now() }, user("STEER-TOKEN")],
  "Roam steeringMode all": (done) => [done, user("STEER-TOKEN"), user("STEER-TOKEN-2")],
};
for (const [name, tail] of Object.entries(scenarios)) {
  test(`old logic loses the steer and the fix delivers it once: ${name}`, async (t) => {
    const old = await steeredRun(t, { steer: "off" }, tail);
    assert.doesNotMatch(received(old.box), /STEER-TOKEN/, "the old logic drops it");
    assert.match(received(old.box), /NEXT-TOKEN/);
    const fixed = await steeredRun(t, {}, tail);
    const all = received(fixed.box);
    assert.equal(all.match(/STEER-TOKEN(?!-)/g)?.length, 1, "delivered exactly once");
  });
}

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

test("steering survives an Esc while Vibe works after the tool result (abort inside the pool)", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { steer: "followup", spare: false });
  const m = model();
  const input = user("go TOOL_WAIT:codemode");
  const first = await call(vibe, m, [sys, input]);
  const [c] = toolCalls(first.message);
  const steer = user("STEER-LATE");
  const controller = new AbortController();
  const events = [];
  // The tool result is delivered and Vibe keeps streaming; Esc comes while the turn waits for it.
  for await (const e of vibe.streamSimple(m, { messages: [sys, input, first.message, result(c, "7"), steer] }, { sessionId: "s1", signal: controller.signal })) {
    events.push(e);
    if (e.type === "text_delta") controller.abort();
  }
  assert.equal(events.at(-1).type, "error");
  assert.equal(events.at(-1).reason, "aborted");
  assert.equal(box.events("toolResult").length, 1, "the abort happened after delivery, inside the pool");
  assert.doesNotMatch(received(box), /STEER-LATE/, "follow-up steering had not been sent yet");
  await call(vibe, m, [sys, input, first.message, result(c, "7"), steer, events.at(-1).error, user("NEXT")]);
  assert.match(box.events("prompt").at(-1).text, /STEER-LATE[\s\S]*NEXT/, "the queued steer goes out with the next prompt");
  assert.equal(box.events("sessionNew").length, 1);
  assert.equal(vibe.pool.stats.replaced, 0, "the cancel settled; the session was kept");
});
