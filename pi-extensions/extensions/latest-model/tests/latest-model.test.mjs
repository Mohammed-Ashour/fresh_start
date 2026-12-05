// Run: node --test pi-extensions/extensions/latest-model/tests/*.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

const { default: latestModel, isBlocked, newerVersion, parseVersion } = await import("../index.ts");

const m = (provider, id, o = {}) => ({ provider, id, input: ["text", "image"], ...o });

const family = [
  m("acme", "gpt-6.2-sol"),
  m("acme", "gpt-6.3-sol"),
  m("acme", "gpt-6.4-astra"),
  m("acme", "gpt-6.5-sol", { input: ["text"] }),
  m("acme", "gpt-6.6-sol-20270101"),
  m("other", "gpt-6.9-sol"),
];

test("newer version: same provider, same family, undated, inputs at least as wide", () => {
  assert.equal(newerVersion(family[0], family)?.id, "gpt-6.3-sol");
  assert.equal(newerVersion(family[1], family), undefined, "already newest");
  // gpt-6.5-sol accepts text only, so it cannot replace a text+image model.
  assert.equal(newerVersion(family[1], family.slice(0, 4)), undefined);
  assert.equal(newerVersion(m("acme", "big"), family), undefined, "unversioned ids never move");
  assert.equal(newerVersion(family[0], [m("acme", "gpt-6.2-sol-20270101")]), undefined, "dated snapshots never count");
});

test("no cross-family move", () => {
  assert.notEqual(newerVersion(family[0], family)?.id, "gpt-6.4-astra");
  assert.equal(newerVersion(m("acme", "mid-3"), [m("acme", "mid-4-pro")]), undefined);
});

test("Sonnet 5.5 is never the target, in any spelling", () => {
  for (const id of ["claude-sonnet-5-5", "sonnet_5.5", "Sonnet5.5", "claude-sonnet-55-20260301"]) assert.ok(isBlocked(m("p", id)), id);
  assert.ok(!isBlocked(m("p", "claude-sonnet-5")));
  const current = m("anthropic", "claude-sonnet-5");
  assert.equal(newerVersion(current, [current, m("anthropic", "claude-sonnet-5-5")]), undefined);
  assert.equal(newerVersion(current, [current, m("anthropic", "claude-sonnet-5-6")])?.id, "claude-sonnet-5-6");
});

test("version parsing matches the mini-agents rules for routing prefixes and snapshots", () => {
  assert.deepEqual(parseVersion("anthropic.claude-haiku-4-5-20251001-v1:0"), { family: "claude-haiku-#", version: [4, 5], dated: true });
  assert.deepEqual(parseVersion("vendor/gpt-6.2-sol"), { family: "gpt-#-sol", version: [6, 2], dated: false });
});

function harness(models, current, { thinking = "xhigh" } = {}) {
  const handlers = {};
  const sets = [];
  const notes = [];
  const state = { model: current, idle: true, thinking };
  const pi = {
    on: (name, handler) => { handlers[name] = handler; },
    getThinkingLevel: () => state.thinking,
    setThinkingLevel: (level) => { state.thinking = level; },
    // Like Pi: setModel resets thinking to the model's default.
    setModel: async (next) => { sets.push(next.id); state.model = next; state.thinking = "medium"; return true; },
  };
  latestModel(pi);
  const ctx = {
    get model() { return state.model; },
    isIdle: () => state.idle,
    modelRegistry: {
      refresh: async () => {},
      getAvailable: () => models,
      find: (provider, id) => models.find((x) => x.provider === provider && x.id === id),
    },
    ui: { notify: (text) => notes.push(text) },
  };
  return { pi, handlers, ctx, sets, notes, state, get thinking() { return state.thinking; }, get model() { return state.model; } };
}

test("upgrades at session start, keeps the thinking level, and says so", async () => {
  const h = harness(family, family[0], { thinking: "xhigh" });
  await h.handlers.session_start({ reason: "startup" }, h.ctx);
  assert.equal(h.model.id, "gpt-6.3-sol");
  assert.equal(h.thinking, "xhigh", "thinking restored after Pi reset it");
  assert.deepEqual(h.notes, ["Newer version: gpt-6.2-sol → gpt-6.3-sol"]);
});

test("does nothing when already on the newest version", async () => {
  const h = harness(family, family[1]);
  await h.handlers.session_start({ reason: "startup" }, h.ctx);
  assert.deepEqual(h.sets, []);
  assert.deepEqual(h.notes, []);
});

test("never switches while the agent is streaming", async () => {
  const h = harness(family, family[0]);
  h.ctx.isIdle = () => false;
  await h.handlers.session_start({ reason: "startup" }, h.ctx);
  assert.deepEqual(h.sets, [], "no switch at start while streaming");
  // Compaction during a run: the first prompt that arrives while busy must not switch.
  h.ctx.isIdle = () => true;
  await h.handlers.session_compact({}, h.ctx);
  h.ctx.isIdle = () => false;
  await h.handlers.input({ text: "next", source: "interactive", streamingBehavior: "followUp" }, h.ctx);
  assert.deepEqual(h.sets, [], "queued prompt during a run does not switch");
  // The first idle prompt after compaction checks and switches.
  h.ctx.isIdle = () => true;
  await h.handlers.input({ text: "next", source: "interactive" }, h.ctx);
  assert.deepEqual(h.sets, ["gpt-6.3-sol"]);
  // The check happens once per compaction.
  h.state.model = family[0];
  await h.handlers.input({ text: "again", source: "interactive" }, h.ctx);
  assert.deepEqual(h.sets, ["gpt-6.3-sol"]);
});

test("blocked Sonnet 5.5 is not chosen at session start", async () => {
  const models = [m("anthropic", "claude-sonnet-5"), m("anthropic", "claude-sonnet-5-5")];
  const h = harness(models, models[0]);
  await h.handlers.session_start({ reason: "startup" }, h.ctx);
  assert.equal(h.model.id, "claude-sonnet-5");
  assert.deepEqual(h.notes, []);
});

test("a refused switch (no auth) keeps the current model and thinking level silently", async () => {
  const h = harness(family, family[0], { thinking: "high" });
  h.pi.setModel = async () => false;
  await h.handlers.session_start({ reason: "startup" }, h.ctx);
  assert.equal(h.model.id, "gpt-6.2-sol");
  assert.equal(h.thinking, "high");
  assert.deepEqual(h.notes, []);
});
