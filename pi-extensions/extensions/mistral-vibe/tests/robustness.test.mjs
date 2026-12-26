// Regression tests for the code review (/tmp/vibe-review/REVIEW.md, repros A-M): system prompt
// patches, failed reopen, aborts during start-up, one-off calls, lost parks, release races, spare
// priming failures, late cancels, prewarm without spares, the STILL RUNNING poll path, and the nits.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { call, collect, core, fakeAgent, host, makeCore, model, result, sandbox, system, textOf, tool, toolCalls, user } from "./helpers.mjs";

const sys = system("Use the tools.", [tool("codemode")]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, ms = 10000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(10);
  }
};
const received = (box) => [...box.events("prompt").map((e) => e.text), ...box.events("toolResult").map((e) => e.text)].join("\n");

/** Point os.tmpdir() at a private folder for one test, so temp folders can be counted. */
function privateTmp(t, box) {
  const temp = join(box.root, "tmp");
  mkdirSync(temp, { recursive: true });
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  t.after(() => { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; });
  return temp;
}

// ── 1. system prompt patches ────────────────────────────────────────────────

test("A: a sections-only system patch reaches Vibe with the next prompt", async (t) => {
  const box = sandbox(t);
  // No spare: its own session/new could land before the count below.
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const a = user("hello");
  const first = await call(vibe, m, [sys, a]);
  const patch = { role: "system", content: "", sections: { rules: "<rules>NEW-RULE: answer in French</rules>", old: null }, timestamp: Date.now() };
  await call(vibe, m, [sys, a, first.message, patch, user("second")]);
  const prompt = box.events("prompt")[1].text;
  assert.match(prompt, /<system_update>[\s\S]*Updated system prompt section "rules"[\s\S]*NEW-RULE[\s\S]*Removed system prompt section "old"[\s\S]*second/);
  assert.equal(box.events("sessionNew").length, 1);
});

test("A2: a sections-only system patch after a tool result rides on that result", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box);
  const m = model();
  const input = user("go USE_TOOL:codemode");
  const first = await call(vibe, m, [sys, input]);
  const [c] = toolCalls(first.message);
  const patch = { role: "system", content: "", sections: { rules: "NEW-RULE-2" }, timestamp: Date.now() };
  await call(vibe, m, [sys, input, first.message, result(c, "42"), patch]);
  const delivered = box.events("toolResult")[0].text;
  assert.match(delivered, /^42[\s\S]*Updated system prompt section "rules"[\s\S]*NEW-RULE-2/);
  assert.doesNotMatch(delivered, /user_message_sent_while_you_were_working/, "a system update is not framed as a user message");
});

test("the host's renderSystemMessageUpdate is used when it provides one", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, {}, { ...host, renderSystemMessageUpdate: (m) => `HOST-RENDER:${Object.keys(m.sections ?? {}).join(",")}` });
  const m = model();
  const a = user("hello");
  const first = await call(vibe, m, [sys, a]);
  await call(vibe, m, [sys, a, first.message, { role: "system", content: "", sections: { model: "x" } }, user("next")]);
  assert.match(box.events("prompt")[1].text, /HOST-RENDER:model/);
});

// ── 2. failed reopen ────────────────────────────────────────────────────────

test("B: a failed session/resume falls back to the warm spare's session, which is still open", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { idleMs: 300 });
  const m = model();
  const a = user("conversation one");
  const first = await call(vibe, m, [sys, a], { sessionId: "s1" });
  await sleep(150);
  await call(vibe, m, [sys, user("conversation two")], { sessionId: "s2" });
  await until(() => !vibe.pool.hasWorker("s1"));
  assert.equal(vibe.pool.hasWorker("s2"), true);
  // Vibe cannot find the saved session any more.
  const s1Session = box.events("sessionNew")[0].session;
  const saveDir = box.events("initialize")[0].env.SAVE_DIR;
  rmSync(join(saveDir, `${s1Session}.json`), { force: true });
  const events = await collect(vibe.streamSimple(m, { messages: [sys, a, first.message, user("next")] }, { sessionId: "s1" }));
  assert.equal(events.at(-1).type, "done", events.at(-1).error?.errorMessage);
  assert.match(box.events("prompt").at(-1).text, /conversation_so_far[\s\S]*conversation one[\s\S]*next/, "replayed on the spare");
  const closed = box.events("sessionClose").map((e) => e.session);
  assert.ok(!closed.includes(box.events("prompt").at(-1).session), "the prompted session was never closed");
});

// ── 3. abort during a cold start ────────────────────────────────────────────

test("C: Esc during a cold start returns at once, sends no prompt, and keeps the process as the spare", async (t) => {
  const box = sandbox(t, { FAKE_INIT_DELAY_MS: "1500" });
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const started = Date.now();
  const events = await collect(vibe.streamSimple(m, { messages: [sys, user("hello")] }, { sessionId: "s1", signal: controller.signal }));
  assert.equal(events.at(-1).type, "error");
  assert.equal(events.at(-1).reason, "aborted");
  assert.ok(Date.now() - started < 800, `aborted after ${Date.now() - started} ms`);
  await sleep(1700);
  assert.equal(box.events("prompt").length, 0, "no prompt after the abort");
  await call(vibe, m, [sys, user("again")], { sessionId: "s1" });
  assert.equal(box.events("initialize").length, 1, "the started process was reused");
});

// ── 4. one-off calls ────────────────────────────────────────────────────────

test("D: one-off summary calls (cacheRetention none, fresh session ids) do not keep processes", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box);
  const m = model();
  await call(vibe, m, [sys, user("main")], { sessionId: "main" });
  await until(() => vibe.pool.processCount === 2);
  for (let i = 0; i < 3; i++) {
    await call(vibe, m, [system("You summarize."), user(`summarize ${i}`)], { sessionId: `uuid-${i}`, cacheRetention: "none" });
  }
  await sleep(200);
  assert.ok(vibe.pool.processCount <= 2, `processes: ${vibe.pool.processCount}`);
  for (let i = 0; i < 3; i++) assert.equal(vibe.pool.hasWorker(`uuid-${i}`), false);
  assert.equal(vibe.pool.hasWorker("main"), true);
});

// ── 5. lost parks ───────────────────────────────────────────────────────────

test("E: steering on a park whose MCP request is gone is resent, not lost", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box);
  const m = model();
  const input = user("go RETRY_TOOL:codemode");
  const first = await call(vibe, m, [sys, input]);
  const [c] = toolCalls(first.message);
  await until(() => box.events("mcpTimeout").length === 1);
  await sleep(100);
  const history = [sys, input, first.message, result(c, "first-result"), user("STEER-LOST")];
  const second = await call(vibe, m, history);
  assert.equal(second.message.stopReason, "toolUse", "the retried call parks");
  const [c2] = toolCalls(second.message);
  await call(vibe, m, [...history, second.message, result(c2, "second-result")]);
  const delivered = box.events("toolResult").at(-1).text;
  assert.match(delivered, /second-result[\s\S]*first-result[\s\S]*STEER-LOST/, "the orphaned result and the steer ride on the next result");
  assert.equal(received(box).match(/STEER-LOST/g).length, 1);
});

// ── 6. release races ────────────────────────────────────────────────────────

test("I: release() while a turn streams ends the turn and stops the process", { timeout: 15000 }, async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const streaming = collect(vibe.streamSimple(model(), { messages: [sys, user("SLOW")] }, { sessionId: "s1" }));
  await until(() => box.events("prompt").length === 1);
  await sleep(100);
  const released = vibe.pool.release("s1");
  const events = await streaming;
  assert.equal(events.at(-1).type, "error");
  await released;
  await until(() => vibe.pool.processCount === 0);
});

test("I2: abort then release (Pi's dispose order) both settle with no process left", { timeout: 15000 }, async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const controller = new AbortController();
  const streaming = collect(vibe.streamSimple(model(), { messages: [sys, user("SLOW")] }, { sessionId: "s1", signal: controller.signal }));
  await until(() => box.events("prompt").length === 1);
  controller.abort();
  const released = vibe.pool.release("s1");
  assert.equal((await streaming).at(-1).reason, "aborted");
  await released;
  await until(() => vibe.pool.processCount === 0);
});

test("release before the turn starts, and twice, never hangs", { timeout: 15000 }, async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const turn = call(vibe, model(), [sys, user("hi")]);
  const r1 = vibe.pool.release("s1");
  const r2 = vibe.pool.release("s1");
  await turn;
  await Promise.all([r1, r2]);
  await until(() => vibe.pool.processCount === 0);
});

// ── 7. spare priming failure ────────────────────────────────────────────────

test("M: a spare that fails to prime is killed and a new spare can start", { timeout: 20000 }, async (t) => {
  const box = sandbox(t, { FAKE_FAIL_NEW_AFTER: "1" });
  const vibe = makeCore(t, box, { spareDelayMs: 60_000 });
  const m = model();
  await call(vibe, m, [sys, user("one")], { sessionId: "s1" }); // P1; the replacement spare is far off
  await call(vibe, m, [sys, user("two")], { sessionId: "s2" }); // P2 (no spare yet)
  await vibe.pool.release("s1"); // P1 becomes the spare; its second session/new fails
  await until(() => box.events("sessionNewFailed").length === 1);
  await until(() => vibe.pool.processCount === 1, 3000);
  await vibe.prewarm({ model: m });
  assert.equal(box.events("initialize").length, 3, "a new spare was started");
  assert.equal(vibe.pool.processCount, 2);
});

// ── 8. late cancel acknowledgement ──────────────────────────────────────────

test("F: a late cancel ack does not delay Esc, and the next turn never overlaps prompts", { timeout: 30000 }, async (t) => {
  const box = sandbox(t, { FAKE_CANCEL_DELAY_MS: "12000" });
  const vibe = makeCore(t, box, { spare: false, cancelGraceMs: 300 });
  const m = model();
  const a = user("SLOW");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  const t0 = Date.now();
  const aborted = await collect(vibe.streamSimple(m, { messages: [sys, a] }, { sessionId: "s1", signal: controller.signal }));
  assert.equal(aborted.at(-1).reason, "aborted");
  assert.ok(Date.now() - t0 < 1200, `Esc took ${Date.now() - t0} ms`);
  const next = await call(vibe, m, [sys, a, aborted.at(-1).error, user("after esc")], { sessionId: "s1" });
  assert.match(textOf(next.message), /after esc/);
  assert.equal(box.events("overlap").length, 0, "never two prompts on one session");
  assert.equal(vibe.pool.stats.replaced, 1, "the stuck process was replaced");
  assert.equal(box.events("sessionResume").length, 1, "and the session resumed, not replayed");
  assert.match(box.events("prompt").at(-1).text, /interrupted/);
});

// ── 10. prewarm with a live conversation ────────────────────────────────────

test("L: a model switch with a live conversation reconfigures it and adds no process (spare off)", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  await call(vibe, model(), [sys, user("hi")]);
  assert.equal(vibe.pool.processCount, 1);
  await vibe.prewarm({ model: model("fake-two", ["low", "high", "max"]), reasoning: "max", key: "s1" });
  assert.equal(vibe.pool.processCount, 1);
  assert.deepEqual(box.events("config").slice(-2).map((e) => [e.id, e.value]), [["model", "fake-two"], ["thinking", "max"]]);
});

test("prewarm honours spare off once a conversation exists, and spawns at most one process", async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_SPARE: "0" });
  const vibe = makeCore(t, box, { spare: undefined });
  await vibe.prewarm({ model: model() });
  await vibe.prewarm({ model: model(), reasoning: "high" });
  assert.equal(vibe.pool.processCount, 1, "the first prewarm starts the process the first turn adopts");
  await call(vibe, model(), [sys, user("hi")]);
  await vibe.prewarm({ model: model("fake-two", ["low", "high", "max"]) });
  await sleep(100);
  assert.equal(vibe.pool.processCount, 1);
});

// ── long tools ──────────────────────────────────────────────────────────────

test("K: a host tool over the escalation limit returns STILL RUNNING; the poll gets the result and the steer", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { escalateAfterMs: 100, pollWaitMs: 5000 });
  const m = model();
  const input = user("USE_TOOL:build");
  const s = system("sys", [tool("build")]);
  const first = await call(vibe, m, [s, input]);
  const [c] = toolCalls(first.message);
  await until(() => box.events("stillRunning").length === 1);
  // The poll is named in the form Vibe 3.2.9 accepts (run_typescript), not as a top-level pi_ tool.
  assert.match(box.events("stillRunning")[0].text, /tools\.mcp_pi\.bridge_poll_result\(\{ callId: "[0-9a-f-]{36}" \}\) inside run_typescript/);
  assert.doesNotMatch(box.events("stillRunning")[0].text, /pi_bridge_poll_result/);
  const second = await call(vibe, m, [s, input, first.message, result(c, "BUILD-OK"), user("STEER-K")]);
  assert.match(box.events("toolResult").at(-1).text, /^BUILD-OK[\s\S]*STEER-K/);
  assert.match(textOf(second.message), /\[waiting\][\s\S]*BUILD-OK/, "what Vibe said while no host call listened is replayed");
});

// ── nits ────────────────────────────────────────────────────────────────────

test("stdout framing survives noise and replies split across writes", async (t) => {
  const box = sandbox(t, { FAKE_NOISE: "1" });
  const vibe = makeCore(t, box);
  const m = model();
  const input = user("go USE_TOOL:codemode");
  const first = await call(vibe, m, [sys, input]);
  const [c] = toolCalls(first.message);
  const second = await call(vibe, m, [sys, input, first.message, result(c, "ok")]);
  assert.match(textOf(second.message), /tool-result:ok/);
});

test("a refusal is an error, not a normal stop", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box);
  const events = await collect(vibe.streamSimple(model(), { messages: [sys, user("REFUSE")] }, { sessionId: "s1" }));
  assert.equal(events.at(-1).type, "error");
  assert.match(events.at(-1).error.errorMessage, /refused/);
});

test("an invalid MISTRAL_VIBE_STEER warns and uses inline", async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_STEER: "follow-up" });
  const warnings = [];
  const vibe = makeCore(t, box, { onWarning: (message) => warnings.push(message) });
  const m = model();
  const input = user("go USE_TOOL:codemode");
  const first = await call(vibe, m, [sys, input]);
  const [c] = toolCalls(first.message);
  await call(vibe, m, [sys, input, first.message, result(c, "1"), user("STEER-X")]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /follow-up/);
  assert.match(box.events("toolResult")[0].text, /STEER-X/, "inline delivery");
});

test("stale staged homes are swept by pid; live ones and others' files stay; new ones are 0700", (t) => {
  const box = sandbox(t);
  const dir = join(box.root, "sweep");
  mkdirSync(dir);
  const dead = join(dir, "mistral-vibe-home-999999-abc");
  const deadCwd = join(dir, "mistral-vibe-cwd-999999-abc");
  const mine = join(dir, `mistral-vibe-home-${process.pid}-abc`);
  const legacy = join(dir, "mistral-vibe-home-XYZ123");
  const other = join(dir, "something-else");
  for (const path of [dead, deadCwd, mine, legacy, other]) mkdirSync(path);
  writeFileSync(join(dead, "oidc_tokens.json"), "secret");
  assert.equal(core.sweepStaleTemp(dir), 2);
  assert.deepEqual(readdirSync(dir).sort(), [legacy, mine, other].map((p) => p.slice(dir.length + 1)).sort());
  assert.equal(core.sweepStaleTemp(dir, Date.now() + 2 * 24 * 60 * 60 * 1000), 1, "pre-pid folders go after a day");
  const temp = privateTmp(t, box);
  const made = core.makeTempDir("home");
  assert.ok(made.startsWith(join(temp, `mistral-vibe-home-${process.pid}-`)));
  assert.equal(statSync(made).mode & 0o777, 0o700);
});

test("a crashed vibe-acp is untracked and its temp folder removed", async (t) => {
  const box = sandbox(t);
  const temp = privateTmp(t, box);
  const vibe = makeCore(t, box, { spare: false });
  await call(vibe, model(), [sys, user("hi")]);
  const pid = box.events("initialize")[0].pid;
  assert.ok(readdirSync(temp).some((name) => name.startsWith("mistral-vibe-cwd-")));
  process.kill(pid, "SIGKILL");
  await until(() => vibe.pool.processCount === 0);
  await until(() => !readdirSync(temp).some((name) => name.startsWith("mistral-vibe-cwd-")));
  // The next turn starts cleanly.
  await call(vibe, model(), [sys, user("again")], { sessionId: "s2" });
});

test("the debug log is created 0600", async (t) => {
  const box = sandbox(t);
  const file = join(box.root, "debug.jsonl");
  box.env.MISTRAL_VIBE_DEBUG = file;
  const vibe = makeCore(t, box);
  await call(vibe, model(), [sys, user("hi")]);
  assert.ok(existsSync(file));
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("session cleanup is registered once per host and reaches every live core", async (t) => {
  const box = sandbox(t);
  const registered = [];
  const counting = { ...host, registerSessionResourceCleanup: (fn) => { registered.push(fn); return () => {}; } };
  const old = makeCore(t, box, { spare: false }, counting);
  await old.close();
  const a = makeCore(t, box, { spare: false }, counting);
  const b = makeCore(t, box, { spare: false }, counting);
  assert.equal(registered.length, 1);
  await call(b, model(), [sys, user("hi")], { sessionId: "conv" });
  registered[0]("conv");
  await until(() => !b.pool.hasWorker("conv") && b.pool.processCount === 0);
  void a;
});

test("the discovery probe gives up after its timeout", async (t) => {
  const box = sandbox(t, { FAKE_INIT_DELAY_MS: "10000" });
  const started = Date.now();
  await assert.rejects(core.probeModels({ command: process.execPath, args: [fakeAgent], env: box.env, timeoutMs: 300 }));
  assert.ok(Date.now() - started < 3000);
});

// ── 9. resume across processes ──────────────────────────────────────────────

test("a resume point from an earlier core resumes Vibe's session in a new one, without a replay", async (t) => {
  const box = sandbox(t);
  const m = model();
  const a = user("remember PURPLE");
  const first = makeCore(t, box, { spare: false });
  const reply = await call(first, m, [sys, a], { sessionId: "pi-1" });
  const point = first.pool.resumePoint("pi-1");
  assert.ok(point && point.count === 3);
  await first.close();
  const second = makeCore(t, box, { spare: false });
  second.pool.seed("pi-1", point);
  const next = await call(second, m, [sys, a, reply.message, user("what colour?")], { sessionId: "pi-1" });
  assert.match(textOf(next.message), /what colour/);
  assert.equal(box.events("sessionResume").length, 1);
  assert.equal(second.pool.stats.replays, 0);
  assert.doesNotMatch(box.events("prompt").at(-1).text, /conversation_so_far/);
  // A transcript that does not match the point is replayed instead.
  const third = makeCore(t, box, { spare: false });
  third.pool.seed("pi-1", point);
  await call(third, m, [sys, user("something else"), reply.message, user("x")], { sessionId: "pi-1" });
  assert.equal(third.pool.stats.replays, 1);
});
