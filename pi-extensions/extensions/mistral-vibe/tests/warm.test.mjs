// Warm path: prewarm, spare process, idle reap with resume, background account check, no fixed sleeps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { call, collect, makeCore, model, result, sandbox, system, textOf, tool, toolCalls, user } from "./helpers.mjs";

const until = async (check, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("prewarm creates and configures a session before the first turn; the turn adopts it", async (t) => {
  const box = sandbox(t, { FAKE_INIT_DELAY_MS: "150" });
  const vibe = makeCore(t, box, { spare: false });
  const m = model("fake-two", ["low", "high", "max"]);
  await vibe.prewarm({ model: m, reasoning: "max", tools: [tool("read")] });
  assert.equal(box.events("sessionNew").length, 1);
  assert.deepEqual(box.events("config").map((e) => [e.id, e.value]), [["model", "fake-two"], ["thinking", "max"]]);
  assert.deepEqual(box.events("listed")[0].tools.slice(0, 1), ["read"], "the prewarmed session already lists host tools");
  const started = Date.now();
  const first = await call(vibe, m, [system("sys", [tool("read")]), user("hi")], { reasoning: "max" });
  const elapsed = Date.now() - started;
  assert.match(textOf(first.message), /reply 1: hi/);
  assert.equal(box.events("initialize").length, 1, "no second process for the first turn");
  assert.equal(box.events("sessionNew").length, 1, "no session/new on the critical path");
  assert.equal(box.events("config").length, 2, "no config writes on the critical path");
  assert.ok(elapsed < 150, `first turn took ${elapsed} ms, less than one start-up`);
});

test("a spare process is ready after the first turn, so a second conversation skips start-up", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box);
  const m = model();
  await call(vibe, m, [user("one")], { sessionId: "a" });
  await until(() => vibe.pool.processCount === 2);
  await until(() => box.events("sessionNew").length === 2, 3000);
  await call(vibe, m, [user("two")], { sessionId: "b" });
  assert.equal(box.events("initialize").length, 2, "conversation b used the spare");
  await until(() => vibe.pool.processCount === 3);
});

test("the account is checked once per process in the background, never per turn", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const a = user("one");
  const r1 = await call(vibe, m, [a]);
  const b = user("two");
  const r2 = await call(vibe, m, [a, r1.message, b]);
  await call(vibe, m, [a, r1.message, b, r2.message, user("three")]);
  assert.equal(box.events("initialize").length, 1);
  assert.equal(box.events("auth").length, 1, "one process, three turns, one account check");
});

test("a signed-out account fails the turn with a sign-in hint", async (t) => {
  const box = sandbox(t, { FAKE_SIGNED_OUT: "1" });
  const vibe = makeCore(t, box, { spare: false });
  await vibe.prewarm({});
  await new Promise((r) => setTimeout(r, 50));
  const events = [];
  for await (const e of vibe.streamSimple(model(), { messages: [user("hi")] }, { sessionId: "s1" })) events.push(e);
  assert.equal(events.at(-1).type, "error");
  assert.match(events.at(-1).error.errorMessage, /not signed in/);
});

test("an idle conversation is reaped and resumed with session/resume, without a replay", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { idleMs: 80, spare: false });
  const m = model();
  const a = user("first");
  const r1 = await call(vibe, m, [system("sys"), a]);
  await until(() => vibe.pool.stats.reaped === 1, 2000);
  assert.equal(vibe.pool.processCount, 0, "the process is gone");
  const r2 = await call(vibe, m, [system("sys"), a, r1.message, user("second")]);
  assert.match(textOf(r2.message), /second/);
  assert.equal(box.events("sessionResume").length, 1);
  assert.equal(vibe.pool.stats.replays, 0);
  const last = box.events("prompt").at(-1).text;
  assert.doesNotMatch(last, /conversation_so_far/, "only the new message is sent");
});

test("parked tool calls return without a fixed collection sleep", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const sys = system("sys", [tool("read")]);
  const input = user("USE_TOOL:read");
  await call(vibe, m, [sys, user("warm up")]);
  const timings = [];
  let messages = [sys, user("warm up")];
  for (let i = 0; i < 5; i++) {
    const prompt = user(`USE_TOOL:read ${i}`);
    const started = performance.now();
    const parked = await call(vibe, m, [...messages, prompt]);
    timings.push(performance.now() - started);
    const [c] = toolCalls(parked.message);
    const done = await call(vibe, m, [...messages, prompt, parked.message, result(c, "x")]);
    messages = [...messages, prompt, parked.message, result(c, "x"), done.message];
  }
  timings.sort((x, y) => x - y);
  assert.ok(timings[2] < 100, `median park latency ${timings[2].toFixed(1)} ms`);
  void input;
});

test("parallel tool calls in one Vibe step come back as one host turn", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const sys = system("sys", [tool("read"), tool("grep")]);
  const input = user("USE_TOOLS:read,grep");
  const parked = await call(vibe, m, [sys, input]);
  const calls = toolCalls(parked.message);
  assert.deepEqual(calls.map((c) => c.name).sort(), ["grep", "read"]);
  const done = await call(vibe, m, [sys, input, parked.message, ...calls.map((c) => result(c, `${c.name}-ok`))]);
  assert.match(textOf(done.message), /tool-results:(read-ok\|grep-ok|grep-ok\|read-ok)/);
});

test("closing the core stops every process", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box);
  await call(vibe, model(), [user("hi")]);
  await vibe.close();
  assert.equal(vibe.pool.processCount, 0);
});

test("closing during start-up spawns nothing later and leaves no temp folders", async (t) => {
  const box = sandbox(t);
  const temp = join(box.root, "tmp");
  mkdirSync(temp);
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = temp; // the pool's staged home and cwd folders land here
  t.after(() => { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; });
  const vibe = makeCore(t, box);
  const warming = vibe.prewarm({ model: model() });
  await vibe.close();
  await warming;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(box.events("initialize").length, 0, "no vibe-acp started after close");
  assert.equal(vibe.pool.processCount, 0);
  assert.deepEqual(readdirSync(temp), []);
  // A turn after close fails cleanly instead of staging a new home.
  const events = await collect(vibe.streamSimple(model(), { messages: [user("hi")] }, { sessionId: "late" }));
  assert.equal(events.at(-1).type, "error");
  assert.deepEqual(readdirSync(temp), []);
});
