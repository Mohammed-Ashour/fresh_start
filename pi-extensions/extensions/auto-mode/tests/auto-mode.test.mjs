// Run: ./pi-extensions/test.sh auto-mode
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";

/** Minimal stand-in for pi.events (synchronous like Pi's). */
function makeBus() {
	const e = new EventEmitter();
	return { emit: (c, d) => e.emit(c, d), on: (c, h) => { e.on(c, h); return () => e.off(c, h); } };
}
let bus = makeBus();

const { applyOverrides, classify, decide, dominates, eligible, mergePolicy, frontier, latestPerFamily, parseVersion, rank, recordRun, statsBonus, raiseThinking, DEFAULT_POLICY } = await import("../router.ts");

const m = (provider, id, o = {}) => ({
	provider, id, name: id, reasoning: true, input: ["text", "image"], contextWindow: 400_000, maxTokens: 128_000,
	cost: { input: 1, output: 8 }, ...o,
});

// A provider catalog with a cheap, mid, and flagship model plus legacy entries:
// an older, pricier flagship version, a dated snapshot, and an old chat model.
const catalog = [
	m("acme", "mini-3", { cost: { input: 0.25, output: 2 } }),
	m("acme", "mid-3", { cost: { input: 1.25, output: 10 } }),
	m("acme", "flagship-3", { cost: { input: 5, output: 40 } }),
	m("acme", "flagship-2.5", { cost: { input: 10, output: 50 } }),
	m("acme", "mini-3-20250101", { cost: { input: 0.25, output: 2 } }),
	m("acme", "old-chat", { reasoning: false, cost: { input: 30, output: 60 }, contextWindow: 8_000, maxTokens: 4_000, input: ["text"] }),
	m("other", "big", { cost: { input: 3, output: 15 } }),
	m("other", "claude-sonnet-5-5", { cost: { input: 3, output: 15 } }),
];

test("versions parse generically from ids", () => {
	assert.deepEqual(parseVersion("claude-opus-4-8"), { family: "claude-opus-#", version: [4, 8], dated: false });
	assert.deepEqual(parseVersion("claude-haiku-4-5-20251001"), { family: "claude-haiku-#", version: [4, 5], dated: true });
	assert.deepEqual(parseVersion("gpt-6.2-sol"), { family: "gpt-#-sol", version: [6, 2], dated: false });
	assert.deepEqual(parseVersion("kimi-k3.1-pro"), { family: "kimi-k#-pro", version: [3, 1], dated: false });
	assert.deepEqual(parseVersion("big"), { family: "big", version: [], dated: false });
});

test("legacy models drop out: older versions, dated snapshots, dominated chat models", () => {
	const acme = catalog.filter((x) => x.provider === "acme");
	assert.deepEqual(latestPerFamily(acme).map((x) => x.id).sort(), ["flagship-3", "mid-3", "mini-3", "old-chat"]);
	assert.deepEqual(frontier(acme).map((x) => x.id).sort(), ["flagship-3", "mid-3", "mini-3"]);
	assert.ok(dominates(catalog[0], catalog[5]));
	assert.ok(!dominates(catalog[0], catalog[2]), "a cheaper reasoning model never dominates another reasoning model");
	// A flagship with a smaller window than a cheaper sibling stays (window is not capability).
	const tiers = [m("p", "x-6.2-sol", { contextWindow: 500_000, cost: { input: 2, output: 10 } }), m("p", "x-6.2-astra", { contextWindow: 272_000, cost: { input: 8, output: 40 } })];
	assert.equal(rank(tiers).at(-1).model.id, "x-6.2-astra");
});

test("ranking orders weakest to strongest", () => {
	assert.deepEqual(rank(catalog.filter((x) => x.provider === "acme")).map((r) => [r.model.id, r.percentile]), [["mini-3", 0], ["mid-3", 0.5], ["flagship-3", 1]]);
});

test("policy: deny patterns always include the default and match ids", () => {
	const policy = mergePolicy({ deny: ["acme/old-*"], providers: [] });
	assert.ok(policy.deny.includes(DEFAULT_POLICY.deny[0]));
	const ids = eligible(catalog, policy).map((x) => x.id);
	assert.ok(!ids.includes("claude-sonnet-5-5"));
	assert.ok(!ids.includes("old-chat"));
	assert.equal(mergePolicy({ budget: "bogus", reserveTokens: -1 }).budget, "balanced");
	assert.equal(mergePolicy({ reserveTokens: -1 }).reserveTokens, DEFAULT_POLICY.reserveTokens);
});

test("classification", () => {
	const s = { lastRunStruggled: false };
	assert.equal(classify("why does the cache invalidate on reload?", 0, s).tier, "strong");
	assert.equal(classify("rename foo to bar", 0, s).tier, "fast");
	assert.equal(classify("add a --verbose flag to the installer", 0, s).tier, "default");
	assert.equal(classify("go ahead and create this one", 0, { ...s, previousTier: "strong" }).tier, "strong");
	assert.equal(classify("rename foo", 0, { lastRunStruggled: true }).tier, "strong");
	assert.equal(classify("x".repeat(2000), 0, s).tier, "strong");
	assert.ok(classify("look at this", 1, s).images);
});

const base = { models: catalog, policy: mergePolicy({}), stats: {}, contextTokens: 0, cacheCold: true };

test("tiers map to models within the current provider", () => {
	const current = catalog[1];
	const pick = (tier) => decide({ ...base, current, need: { tier, images: false, reasons: [] } }).model.id;
	assert.equal(pick("strong"), "flagship-3");
	assert.equal(pick("fast"), "mini-3");
	assert.equal(pick("default"), "mid-3");
});

test("context guard rules out models that cannot hold the conversation", () => {
	const small = [m("p", "small", { contextWindow: 100_000, cost: { input: 9, output: 90 } }), m("p", "large", { contextWindow: 1_000_000 })];
	const d = decide({ ...base, models: small, contextTokens: 150_000, need: { tier: "strong", images: false, reasons: [] } });
	assert.equal(d.model.id, "large");
	assert.equal(decide({ ...base, models: small, contextTokens: 2_000_000, need: { tier: "fast", images: false, reasons: [] } }), undefined);
});

test("image prompts need an image-capable model", () => {
	const models = [m("p", "text-only", { input: ["text"], cost: { input: 9, output: 90 }, contextWindow: 1e6 }), m("p", "vision", { input: ["text", "image"] })];
	assert.equal(decide({ ...base, models, need: { tier: "strong", images: true, reasons: [] } }).model.id, "vision");
});

test("downgrades are held back when the warm cache is large", () => {
	const current = catalog[2];
	const need = { tier: "fast", images: false, reasons: [] };
	const warm = decide({ ...base, current, currentTier: "strong", need, contextTokens: 80_000, cacheCold: false });
	assert.equal(warm.model.id, "flagship-3");
	assert.equal(warm.switched, false);
	assert.match(warm.reasons.join(), /prompt cache/);
	const cold = decide({ ...base, current, currentTier: "strong", need, contextTokens: 80_000, cacheCold: true });
	assert.equal(cold.model.id, "mini-3");
});

test("upgrades happen even with a warm cache", () => {
	const d = decide({ ...base, current: catalog[0], currentTier: "fast", need: { tier: "strong", images: false, reasons: [] }, contextTokens: 80_000, cacheCold: false });
	assert.equal(d.model.id, "flagship-3");
});

test("learned outcomes demote a failing model", () => {
	let stats = {};
	for (let i = 0; i < 20; i++) stats = recordRun(stats, "acme/flagship-3", { aborted: i % 2 === 0, toolCalls: 10, toolErrors: 6, failed: true });
	assert.ok(statsBonus(stats["acme/flagship-3"]) <= -0.59);
	assert.equal(statsBonus(undefined), 0.05);
	const d = decide({ ...base, stats, current: catalog[1], need: { tier: "strong", images: false, reasons: [] } });
	assert.notEqual(d.model.id, "flagship-3");
});

test("free subscription models rank by limits", () => {
	const free = [m("sub", "small", { cost: { input: 0, output: 0 }, maxTokens: 32_000 }), m("sub", "large", { cost: { input: 0, output: 0 } })];
	// Same price: the larger output limit ranks higher.
	assert.deepEqual(rank(free).map((r) => r.model.id), ["small", "large"]);
	assert.equal(decide({ ...base, models: free, need: { tier: "strong", images: false, reasons: [] } }).model.id, "large");
	assert.equal(decide({ ...base, models: free, need: { tier: "fast", images: false, reasons: [] } }).model.id, "small");
});

test("CLI overrides add favorites, replace providers, and report bad budgets", () => {
	const saved = mergePolicy({ prefer: ["*-sol"], providers: ["a"] });
	const { policy, problems } = applyOverrides(saved, { prefer: " *-astra* , *luna*,", deny: "*-preview*", providers: "b,c", budget: "max" });
	assert.deepEqual(policy.deny, [...DEFAULT_POLICY.deny, "*-preview*"]);
	assert.deepEqual(policy.prefer, ["*-sol", "*-astra*", "*luna*"]);
	assert.deepEqual(policy.providers, ["b", "c"]);
	assert.equal(policy.budget, "max");
	assert.deepEqual(problems, []);
	const bad = applyOverrides(saved, { budget: "cheap" });
	assert.equal(bad.policy.budget, "balanced");
	assert.match(bad.problems[0], /--auto-budget/);
	assert.deepEqual(applyOverrides(saved, {}).policy, saved);
});

test("favorites win close calls but not a clearly different tier", () => {
	const models = [m("p", "alpha-2", { cost: { input: 1, output: 10 } }), m("p", "beta-2", { cost: { input: 1, output: 10.5 } })];
	const fav = mergePolicy({ prefer: ["*alpha*"] });
	const need = (tier) => ({ tier, images: false, reasons: [] });
	assert.equal(decide({ ...base, models, need: need("default") }).model.id, "beta-2");
	assert.equal(decide({ ...base, models, need: need("default"), policy: fav }).model.id, "alpha-2");
	assert.equal(decide({ ...base, models, need: need("strong"), policy: fav }).model.id, "beta-2");
});

test("status bar shows mode, tier, model and thinking", async () => {
	const { statusText } = await import("../status.ts");
	const plain = (_c, t) => t;
	const s = { enabled: true, paused: false, tier: "strong", model: { provider: "acme", id: "flagship-3" }, thinking: "high", escalated: false, thinkingPinned: false, showProvider: false };
	assert.equal(statusText(s, plain), "auto ● strong  flagship-3 · high");
	assert.equal(statusText({ ...s, escalated: true, thinking: "xhigh" }, plain), "auto ● strong  flagship-3 · xhigh ↑");
	assert.equal(statusText({ ...s, tier: undefined }, plain), "auto ○ ready  flagship-3 · high");
	assert.equal(statusText({ ...s, paused: true, thinkingPinned: true, showProvider: true }, plain), "auto ⏸ manual  acme/flagship-3 · high (pinned)");
	assert.equal(statusText({ ...s, enabled: false }, plain), undefined);
	const colored = statusText(s, (c, t) => `<${c}>${t}`);
	assert.match(colored, /<warning>● strong/);
	assert.match(colored, /<thinkingHigh>high/);
});

test("thinking escalation steps up and caps below max", () => {
	assert.equal(raiseThinking("medium"), "high");
	assert.equal(raiseThinking("off"), "minimal");
	assert.equal(raiseThinking("max"), "max", "never lowers");
	assert.equal(raiseThinking("xhigh"), "xhigh");
});

test("extension: routes a prompt, pauses on manual choice", async () => {
	const packageDir = process.env.PI_PACKAGE_DIR ?? join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent");
	const requirePi = createRequire(join(packageDir, "package.json"));
	const { createJiti } = requirePi("jiti");
	const jiti = createJiti(import.meta.url, { moduleCache: false, alias: {
		"@earendil-works/pi-coding-agent": join(packageDir, "dist/index.js"),
	} });
	const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const dir = mkdtempSync(join(tmpdir(), "auto-mode-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	writeFileSync(join(dir, "auto-mode.json"), JSON.stringify({ enabled: false, prefer: ["*-old"] }));

	const extension = (await jiti.import(fileURLToPath(new URL("../index.ts", import.meta.url)))).default;
	const handlers = {};
	const commands = {};
	const flags = {};
	let model = catalog[1];
	let thinking = "medium";
	const sets = [];
	const pi = {
		on: (e, h) => { handlers[e] = h; },
		registerCommand: (name, c) => { commands[name] = c; },
		registerFlag: (name, o) => { flags[name] = o; },
		events: bus,
		getFlag: (name) => ({ auto: true, "auto-prefer": "*-astra*", "auto-deny": "*-2.5", "auto-budget": "huge" })[name],
		setModel: async (next) => { sets.push(next.id); model = next; await handlers.model_select({ model: next, source: "set" }, ctx); return true; },
		getThinkingLevel: () => thinking,
		setThinkingLevel: (level) => { thinking = level; },
	};
	extension(pi);
	const notes = [];
	const statuses = [];
	const ctx = {
		hasUI: true,
		get model() { return model; },
		modelRegistry: { refresh: async () => {}, getAvailable: () => catalog, find: (p, id) => catalog.find((x) => x.provider === p && x.id === id) },
		getContextUsage: () => ({ tokens: 1000, contextWindow: 400_000, percent: 0 }),
		ui: { setStatus: (_k, v) => statuses.push(v), notify: (t) => notes.push(t) },
	};
	await handlers.session_start({ reason: "startup" }, ctx);
	assert.deepEqual(Object.keys(flags).sort(), ["auto", "auto-budget", "auto-deny", "auto-prefer", "auto-providers"]);
	assert.ok(notes.some((n) => /--auto-budget/.test(n)), "bad flag value is reported");
	await commands.auto.handler("", ctx);
	assert.match(notes.at(-1), /on \(this run, --auto\)/);
	assert.match(notes.at(-1), /Saved favorites: \*-old\nThis run only \(--auto-prefer\): \*-astra\*/);
	await handlers.input({ text: "debug why the parser drops the last token", source: "interactive" }, ctx);
	assert.deepEqual(sets, ["flagship-3"]);
	assert.equal(thinking, "high");
	assert.equal(statuses.at(-1), "auto ● strong  flagship-3 · high");

	// A run with repeated tool errors raises thinking and marks the next prompt strong.
	await handlers.agent_start({}, ctx);
	for (let i = 0; i < 3; i++) await handlers.tool_execution_end({ isError: true }, ctx);
	await handlers.turn_end({ message: { role: "assistant", stopReason: "toolUse" } }, ctx);
	assert.equal(thinking, "xhigh");
	assert.equal(statuses.at(-1), "auto ● strong  flagship-3 · xhigh ↑");
	await handlers.agent_settled({ aborted: false }, ctx);
	assert.equal(JSON.parse(readFileSync(join(dir, "auto-mode-stats.json"), "utf8"))["acme/flagship-3"].toolErrors, 3);

	// A manual model change pauses routing.
	await handlers.model_select({ model: catalog[0], source: "set" }, ctx);
	assert.match(statuses.at(-1), /^auto ⏸ manual/);
	await handlers.input({ text: "rename foo", source: "interactive" }, ctx);
	assert.deepEqual(sets, ["flagship-3"]);
	await commands.auto.handler("on", ctx);
	await commands.auto.handler("why", ctx);
	assert.match(notes.at(-1), /acme\/flagship/);

	// /auto prefer edits only the saved list; flag patterns stay run-only.
	await commands.auto.handler("prefer add *-sol *luna*", ctx);
	await commands.auto.handler("prefer remove *-old nope", ctx);
	assert.match(notes.at(-1), /^Not in saved favorites: nope/);
	let saved = JSON.parse(readFileSync(join(dir, "auto-mode.json"), "utf8"));
	assert.deepEqual(saved.prefer, ["*-sol", "*luna*"]);
	assert.equal(saved.mode, "route", "/auto on was saved");
	assert.equal(saved.enabled, undefined, "legacy key dropped");
	await commands.auto.handler("prefer clear", ctx);
	assert.match(notes.at(-1), /^Saved favorites: none\nThis run only \(--auto-prefer\): \*-astra\*$/);
	await commands.auto.handler("prefer bogus", ctx);
	assert.match(notes.at(-1), /^Usage: \/auto prefer/);

	// /auto deny: saved blocks, built-ins stay, matches are reported, routing honors them.
	await commands.auto.handler("deny", ctx);
	assert.match(notes.at(-1), /^Saved blocked: none\nAlways blocked: \*sonnet-5\?5\*.*\nThis run only \(--auto-deny\): \*-2\.5$/);
	await commands.auto.handler("deny add *flagship*", ctx);
	assert.match(notes.at(-1), /^Matches now: acme\/flagship-3, acme\/flagship-2\.5\n/);
	await commands.auto.handler("deny add *nothing-yet*", ctx);
	assert.match(notes.at(-1), /^Matches no available model yet/);
	await commands.auto.handler("deny remove *sonnet-5?5* *nothing-yet*", ctx);
	assert.match(notes.at(-1), /^Built in, can't be removed: \*sonnet-5\?5\*/);
	saved = JSON.parse(readFileSync(join(dir, "auto-mode.json"), "utf8"));
	assert.deepEqual(saved.deny, ["*flagship*"]);
	await handlers.input({ text: "debug the parser crash", source: "interactive" }, ctx);
	assert.ok(!/flagship/.test(model.id), `blocked model picked: ${model.id}`);
	await commands.auto.handler("deny clear", ctx);
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "auto-mode.json"), "utf8")).deny, []);

	// --auto is not saved; /auto off ends it for the rest of the run.
	await commands.auto.handler("off", ctx);
	await handlers.session_start({ reason: "new" }, ctx);
	await commands.auto.handler("", ctx);
	assert.match(notes.at(-1), /^Auto mode off/);
});

async function harness(config) {
	const packageDir = process.env.PI_PACKAGE_DIR ?? join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent");
	const { createJiti } = createRequire(join(packageDir, "package.json"))("jiti");
	const jiti = createJiti(import.meta.url, { moduleCache: false, alias: { "@earendil-works/pi-coding-agent": join(packageDir, "dist/index.js") } });
	const { mkdtempSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const dir = mkdtempSync(join(tmpdir(), "auto-mode-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	writeFileSync(join(dir, "auto-mode.json"), typeof config === "string" ? config : JSON.stringify(config));
	const h = { dir, handlers: {}, commands: {}, notes: [], model: catalog[1], thinking: "medium" };
	const extension = (await jiti.import(fileURLToPath(new URL("../index.ts", import.meta.url)))).default;
	const setThinking = async (level) => { const previousLevel = h.thinking; h.thinking = level; await h.handlers.thinking_level_select?.({ level, previousLevel }, h.ctx); };
	extension({
		on: (e, fn) => { h.handlers[e] = fn; },
		registerCommand: (name, c) => { h.commands[name] = c; },
		registerFlag: () => {},
		events: bus,
		getFlag: () => undefined,
		// Like Pi: setModel resets thinking to the default, then emits model_select.
		setModel: async (next) => { const previousModel = h.model; h.model = next; await setThinking("medium"); await h.handlers.model_select({ model: next, previousModel, source: "set" }, h.ctx); return true; },
		getThinkingLevel: () => h.thinking,
		setThinkingLevel: (level) => { void setThinking(level); },
	});
	h.setThinking = setThinking;
	h.ctx = {
		hasUI: true,
		get model() { return h.model; },
		modelRegistry: { refresh: async () => {}, getAvailable: () => catalog, find: (p, id) => catalog.find((x) => x.provider === p && x.id === id) },
		getContextUsage: () => ({ tokens: 1000, contextWindow: 400_000, percent: 0 }),
		ui: { setStatus: () => {}, notify: (t) => h.notes.push(t) },
	};
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	return h;
}

test("review fixes: pinned thinking survives a switch, retries clear failures, re-binds don't pause", async () => {
	const { readFileSync, writeFileSync } = await import("node:fs");
	const h = await harness({ enabled: true });
	await h.setThinking("xhigh"); // user pins
	await h.handlers.input({ text: "debug the crash", source: "interactive" }, h.ctx);
	assert.equal(h.model.id, "flagship-3");
	assert.equal(h.thinking, "xhigh", "pinned level restored after Pi reset it on setModel");

	// Error then a successful retry within one run: not a failure.
	await h.handlers.agent_start({}, h.ctx);
	await h.handlers.turn_end({ message: { role: "assistant", stopReason: "error" } }, h.ctx);
	await h.handlers.turn_end({ message: { role: "assistant", stopReason: "stop" } }, h.ctx);
	await h.handlers.agent_settled({ aborted: false }, h.ctx);
	assert.equal(JSON.parse(readFileSync(join(h.dir, "auto-mode-stats.json"), "utf8"))["acme/flagship-3"].failedRuns, 0);

	// Stats merge with what another session wrote meanwhile.
	writeFileSync(join(h.dir, "auto-mode-stats.json"), JSON.stringify({ "acme/mid-3": { runs: 5, aborted: 0, toolCalls: 0, toolErrors: 0, failedRuns: 0 } }));
	await h.handlers.agent_start({}, h.ctx);
	await h.handlers.agent_settled({ aborted: true }, h.ctx);
	const merged = JSON.parse(readFileSync(join(h.dir, "auto-mode-stats.json"), "utf8"));
	assert.equal(merged["acme/mid-3"].runs, 5);
	assert.equal(merged["acme/flagship-3"].aborted, 1);

	// Another extension re-selecting the same model is not a manual pick.
	await h.handlers.model_select({ model: h.model, previousModel: h.model, source: "set" }, h.ctx);
	await h.commands.auto.handler("", h.ctx);
	assert.match(h.notes.at(-1), /^Auto mode on/);
});

test("review fixes: skills are routed; malformed config is never overwritten", async () => {
	const { readFileSync } = await import("node:fs");
	const h = await harness({ enabled: true });
	await h.handlers.input({ text: "/skill:review check the parser", source: "interactive" }, h.ctx);
	assert.equal(h.model.id, "flagship-3");

	const bad = await harness("{ not json");
	assert.ok(bad.notes.some((n) => /not valid JSON/.test(n)));
	await bad.commands.auto.handler("deny add *x*", bad.ctx);
	assert.match(bad.notes.at(-1), /Not saved: .*not valid JSON/);
	await bad.commands.auto.handler("on", bad.ctx);
	assert.match(bad.notes.at(-2), /for this session only: .*not valid JSON/);
	assert.equal(readFileSync(join(bad.dir, "auto-mode.json"), "utf8"), "{ not json");
});

test("routing review: real-world ids parse into the right families", () => {
	const { parseVersion: pv, latestPerFamily: latest } = { parseVersion, latestPerFamily };
	// Sizes are not versions.
	assert.deepEqual(pv("gpt-oss-120b").version, []);
	assert.deepEqual(pv("llama-3.1-8b"), { family: "llama-#-8b", version: [3, 1], dated: false });
	assert.deepEqual(pv("qwen3-30b-a3b"), { family: "qwen#-30b-a3b", version: [3], dated: false });
	const sizes = [m("p", "gpt-oss-120b"), m("p", "gpt-oss-20b"), m("p", "llama-3.1-8b"), m("p", "llama-3.1-70b")];
	assert.equal(latest(sizes).length, 4, "sibling sizes are different models");
	// Snapshots collapse to their alias.
	for (const [id, family] of [
		["gemini-2.5-pro-preview-05-06", "gemini-#-pro-preview"],
		["grok-4-0709", "grok-#"],
		["claude-3-5-sonnet-v2@20241022", "claude-#-sonnet"],
		["anthropic.claude-3-7-sonnet-20250219-v1:0", "claude-#-sonnet"],
		["meta-llama/llama-3.1-70b", "llama-#-70b"],
	]) assert.equal(pv(id).family, family, id);
	const snaps = [m("p", "gemini-2.5-pro-preview-05-06"), m("p", "gemini-2.5-pro-preview-06-05"), m("p", "grok-4"), m("p", "grok-4-0709")];
	assert.deepEqual(latest(snaps).map((x) => x.id).sort(), ["gemini-2.5-pro-preview-05-06", "grok-4"]);
});

test("routing review: denying the newest version never revives an older one", () => {
	const models = [m("p", "x-6-astra", { cost: { input: 10, output: 50 } }), m("p", "x-6.2-astra", { cost: { input: 8, output: 40 } }), m("p", "x-6.2-sol", { cost: { input: 2, output: 10 } })];
	const d = decide({ ...base, models, policy: mergePolicy({ deny: ["*6.2-astra*"] }), need: { tier: "strong", images: false, reasons: [] } });
	assert.equal(d.model.id, "x-6.2-sol");
	assert.ok(!d.fallbacks.some((f) => f.id === "x-6-astra"));
});

test("routing review: Sonnet 5.5 is blocked in every spelling", async () => {
	const { alwaysDenied } = await import("../router.ts");
	for (const id of ["sonnet_5.5", "sonnet5.5", "sonnet-55", "Sonnet5.5", "claude-sonnet-5-5-20260301", "us.anthropic.claude-sonnet-5-5-v1:0"]) assert.ok(alwaysDenied(m("p", id)), id);
	assert.ok(alwaysDenied(m("p", "x", { name: "Claude Sonnet 5.5 (thinking)" })));
	assert.ok(!alwaysDenied(m("p", "claude-sonnet-5")));
	assert.ok(!alwaysDenied(m("p", "claude-opus-5-5")));
});

test("routing review: early failures count; GA beats preview; free tiers are opt-in", () => {
	let stats = {};
	stats = recordRun(stats, "k", { aborted: false, toolCalls: 0, toolErrors: 0, failed: true });
	stats = recordRun(stats, "k", { aborted: false, toolCalls: 0, toolErrors: 0, failed: true });
	assert.ok(statsBonus(stats.k) < 0, "two failures already penalize");
	let aborts = {};
	for (let i = 0; i < 10; i++) aborts = recordRun(aborts, "k", { aborted: true, toolCalls: 0, toolErrors: 0, failed: false });
	assert.ok(statsBonus(aborts.k) > 0, "Esc is not held against a model");

	const tie = [m("p", "step-5-preview"), m("p", "step-5"), m("p", "small-1", { cost: { input: 0.1, output: 0.1 } })];
	assert.equal(rank(tie).at(-1).model.id, "step-5");

	const mixed = [m("p", "hungerg-free", { cost: { input: 0, output: 0 } }), m("p", "luna-6", { cost: { input: 0.1, output: 0.5 } }), m("p", "sol-6", { cost: { input: 2, output: 10 } })];
	const fast = { tier: "fast", images: false, reasons: [] };
	assert.equal(decide({ ...base, models: mixed, need: fast }).model.id, "luna-6");
	assert.equal(decide({ ...base, models: mixed, need: fast, policy: mergePolicy({ includeFree: true }) }).model.id, "hungerg-free");
	// A subscription provider (everything zero-priced) is not a free tier.
	const sub = [m("s", "a-1", { cost: { input: 0, output: 0 } }), m("s", "b-1", { cost: { input: 0, output: 0 }, maxTokens: 64_000 })];
	assert.ok(decide({ ...base, models: sub, need: fast }));
});

test("routing review: classifier edge cases", () => {
	const s = { lastRunStruggled: false };
	const tier = (t, extra = {}) => classify(t, 0, { ...s, ...extra }).tier;
	assert.equal(tier("what is the best way to shard a database"), "strong");
	assert.notEqual(tier("git rebase onto main and resolve the conflicts in the auth module"), "fast");
	assert.equal(tier("git status"), "fast");
	assert.notEqual(tier("and then add exponential backoff around the upload call in the sync worker", { previousTier: "fast" }), "fast");
	assert.equal(tier("go ahead", { previousTier: "strong" }), "strong");
	assert.notEqual(tier("why is the sky blue?"), "strong");
	assert.notEqual(tier("make the button perfect"), "strong");
	assert.equal(tier("rename the variable plan to planId"), "fast");
	assert.equal(tier("why does the build fail on CI?"), "strong");
	assert.equal(tier("why is my test slow"), "strong");
});

test("routing review: list patterns may contain spaces when comma-separated", async () => {
	const h = await harness({ enabled: true });
	await h.commands.auto.handler("deny add *Claude Sonnet*, *luna*", h.ctx);
	const { readFileSync } = await import("node:fs");
	assert.deepEqual(JSON.parse(readFileSync(join(h.dir, "auto-mode.json"), "utf8")).deny, ["*Claude Sonnet*", "*luna*"]);
	await h.commands.auto.handler("deny add *a* *b*", h.ctx);
	assert.deepEqual(JSON.parse(readFileSync(join(h.dir, "auto-mode.json"), "utf8")).deny, ["*Claude Sonnet*", "*luna*", "*a*", "*b*"]);
});

test("latest mode: newer versions of the same family only", async () => {
	const { newerVersion } = await import("../router.ts");
	const fam = [m("p", "x-6.2-sol"), m("p", "x-6.3-sol"), m("p", "x-6.4-astra"), m("p", "x-6.5-sol", { input: ["text"] }), m("p", "x-6.3-sol-20270101")];
	assert.equal(newerVersion(fam[0], fam, mergePolicy({})).id, "x-6.3-sol", "same family, same inputs, undated");
	assert.equal(newerVersion(fam[1], fam, mergePolicy({})), undefined);
	assert.equal(newerVersion(fam[0], fam, mergePolicy({ deny: ["*6.3*"] })), undefined, "blocked versions are skipped");
	assert.equal(newerVersion(m("p", "big"), fam, mergePolicy({})), undefined, "unversioned ids never move");
});

test("latest mode: upgrades at session start and keeps thinking; subagents get routed", async () => {
	bus = makeBus();
	const extra = [m("acme", "flagship-4", { cost: { input: 5, output: 40 } })];
	catalog.push(...extra);
	try {
		const h = await harness({});
		h.model = catalog.find((x) => x.id === "flagship-3");
		h.thinking = "xhigh";
		await h.handlers.session_start({ reason: "new" }, h.ctx);
		assert.equal(h.model.id, "flagship-4");
		assert.equal(h.thinking, "xhigh", "thinking kept across the upgrade");
		assert.match(h.notes.at(-1), /newer version flagship-3 → flagship-4/);
		// Prompts are not routed in latest mode.
		await h.handlers.input({ text: "rename foo", source: "interactive" }, h.ctx);
		assert.equal(h.model.id, "flagship-4");
		await h.commands.auto.handler("", h.ctx);
		assert.match(h.notes.at(-1), /^Auto mode latest/);

		// Background agents: routed by purpose over pi.events.
		let answer;
		bus.emit("auto-mode:pick", { purpose: "review the auth module for security issues", models: catalog, current: h.model, respond: (p) => { answer = p; } });
		assert.equal(answer.tier, "strong");
		answer = undefined;
		bus.emit("auto-mode:pick", { purpose: "list the files in src", models: catalog, current: h.model, respond: (p) => { answer = p; } });
		assert.equal(answer.tier, "fast");
		assert.equal(answer.id, "mini-3");
	} finally {
		catalog.splice(catalog.length - extra.length, extra.length);
	}
	bus = makeBus();
	await harness({ subagents: false });
	let answered = false;
	bus.emit("auto-mode:pick", { purpose: "list files", models: catalog, respond: () => { answered = true; } });
	assert.equal(answered, false, "subagents: false leaves agents on the parent model");
});
