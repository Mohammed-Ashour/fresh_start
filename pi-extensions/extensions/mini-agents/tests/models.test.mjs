// Pure routing tests: no Pi SDK needed. Run with the other mini-agents tests.
import assert from "node:assert/strict";
import { test } from "node:test";

const {
  alwaysDenied, classify, compareCapability, DEFAULT_SETTINGS, dominates, frontier, globToRegExp, isFreeTier,
  latestPerFamily, matchesAny, nextTier, parseSettings, parseVersion, pickModel, rank, compareVersion,
} = await import("../models.ts");

const m = (provider, id, o = {}) => ({
  provider, id, name: id, reasoning: true, input: ["text", "image"], contextWindow: 400_000, maxTokens: 128_000,
  cost: { input: 1, output: 8 }, ...o,
});

// A provider with a cheap, mid, and flagship model plus legacy entries: an older,
// pricier flagship version, a dated snapshot, and an old non-reasoning chat model.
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

const settings = (o = {}) => parseSettings(o);
const route = (purpose, models = catalog, extra = {}) => pickModel({
  purpose, models, parent: catalog[1], contextTokens: 0, settings: settings(), ...extra,
});

test("versions parse generically from ids", () => {
  assert.deepEqual(parseVersion("claude-opus-4-8"), { family: "claude-opus-#", version: [4, 8], dated: false });
  assert.deepEqual(parseVersion("claude-haiku-4-5-20251001"), { family: "claude-haiku-#", version: [4, 5], dated: true });
  assert.deepEqual(parseVersion("gpt-6.2-sol"), { family: "gpt-#-sol", version: [6, 2], dated: false });
  assert.deepEqual(parseVersion("kimi-k3.1-pro"), { family: "kimi-k#-pro", version: [3, 1], dated: false });
  assert.deepEqual(parseVersion("big"), { family: "big", version: [], dated: false });
  assert.equal(compareVersion([4, 10], [4, 9]) > 0, true);
  assert.equal(compareVersion([4], [4, 0]), 0);
});

test("real-world ids parse into the right families", () => {
  // Sizes are not versions.
  assert.deepEqual(parseVersion("gpt-oss-120b").version, []);
  assert.deepEqual(parseVersion("llama-3.1-8b"), { family: "llama-#-8b", version: [3, 1], dated: false });
  assert.deepEqual(parseVersion("qwen3-30b-a3b"), { family: "qwen#-30b-a3b", version: [3], dated: false });
  const sizes = [m("p", "gpt-oss-120b"), m("p", "gpt-oss-20b"), m("p", "llama-3.1-8b"), m("p", "llama-3.1-70b")];
  assert.equal(latestPerFamily(sizes).length, 4, "sibling sizes are different models");
  // Snapshots collapse to their alias.
  for (const [id, family] of [
    ["gemini-2.5-pro-preview-05-06", "gemini-#-pro-preview"],
    ["grok-4-0709", "grok-#"],
    ["claude-3-5-sonnet-v2@20241022", "claude-#-sonnet"],
    ["anthropic.claude-3-7-sonnet-20250219-v1:0", "claude-#-sonnet"],
    ["meta-llama/llama-3.1-70b", "llama-#-70b"],
  ]) assert.equal(parseVersion(id).family, family, id);
  const snaps = [m("p", "gemini-2.5-pro-preview-05-06"), m("p", "gemini-2.5-pro-preview-06-05"), m("p", "grok-4"), m("p", "grok-4-0709")];
  assert.deepEqual(latestPerFamily(snaps).map((x) => x.id).sort(), ["gemini-2.5-pro-preview-05-06", "grok-4"]);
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
  const acme = catalog.filter((x) => x.provider === "acme");
  assert.deepEqual(rank(frontier(acme)).map((r) => [r.model.id, r.percentile]), [["mini-3", 0], ["mid-3", 0.5], ["flagship-3", 1]]);
});

test("GA beats preview on a full tie; shorter id wins otherwise; free tiers are detected", () => {
  const tie = [m("p", "step-5-preview"), m("p", "step-5"), m("p", "small-1", { cost: { input: 0.1, output: 0.1 } })];
  assert.equal(rank(tie).at(-1).model.id, "step-5");
  assert.ok(compareCapability(m("p", "a-1"), m("p", "a-1-long")) > 0, "shorter alias wins");
  const priced = [m("sub", "free-1", { cost: { input: 0, output: 0 } }), m("sub", "paid-1"), m("open", "free-1", { cost: { input: 0, output: 0 } })];
  assert.equal(isFreeTier(priced[0], priced), true);
  assert.equal(isFreeTier(priced[2], priced), false, "a provider with only free models has no free tier");
});

test("deny globs match provider/id, id and display name; patterns are case-insensitive", () => {
  const x = m("acme", "flagship-3", { name: "Acme Flagship" });
  assert.ok(matchesAny(x, ["acme/*"]));
  assert.ok(matchesAny(x, ["*flagship-3"]));
  assert.ok(matchesAny(x, ["*acme flagship*"]));
  assert.ok(!matchesAny(x, ["*mini*"]));
  assert.ok(globToRegExp("a.b*").test("A.BXYZ"));
  assert.ok(!globToRegExp("a.b").test("axb"), "dots are literal");
});

test("denying the newest version never revives an older one", () => {
  const models = [m("p", "x-6-astra", { cost: { input: 10, output: 50 } }), m("p", "x-6.2-astra", { cost: { input: 8, output: 40 } }), m("p", "x-6.2-sol", { cost: { input: 2, output: 10 } })];
  const r = pickModel({ purpose: "debug the parser crash", models, parent: undefined, contextTokens: 0, settings: settings({ deny: ["*6.2-astra*"] }) });
  assert.equal(r.model.id, "x-6.2-sol");
  // Blocking every newest version leaves nothing: the older x-6-astra is not a fallback.
  assert.equal(pickModel({ purpose: "debug", models, contextTokens: 0, settings: settings({ deny: ["*6.2*"] }) }), undefined);
});

test("Sonnet 5.5 is blocked in every spelling and cannot be unblocked by settings", () => {
  for (const id of ["sonnet_5.5", "sonnet5.5", "sonnet-55", "Sonnet5.5", "claude-sonnet-5-5-20260301", "us.anthropic.claude-sonnet-5-5-v1:0"]) assert.ok(alwaysDenied(m("p", id)), id);
  assert.ok(alwaysDenied(m("p", "x", { name: "Claude Sonnet 5.5 (thinking)" })));
  assert.ok(!alwaysDenied(m("p", "claude-sonnet-5")));
  assert.ok(!alwaysDenied(m("p", "claude-opus-5-5")));
  const models = [m("p", "claude-sonnet-5-5", { cost: { input: 9, output: 90 } }), m("p", "claude-sonnet-5", { cost: { input: 3, output: 15 } })];
  // Blocking the newest 5.5 never revives the older 5 release.
  assert.equal(pickModel({ purpose: "debug the crash", models, contextTokens: 0, settings: settings() }), undefined);
  const withOlder = [...models, m("p", "claude-sonnet-5", { cost: { input: 3, output: 15 } })];
  assert.equal(pickModel({ purpose: "debug the crash", models: withOlder, contextTokens: 0, settings: settings() }), undefined);
});

test("free tier is skipped unless includeFree is set", () => {
  const free = [m("sub", "small", { cost: { input: 0, output: 0 }, maxTokens: 32_000 }), m("sub", "large", { cost: { input: 0, output: 0 } }), m("sub", "paid", { cost: { input: 1, output: 1 } })];
  // With a priced sibling in the same provider, the free models are skipped.
  assert.equal(route("list the files in src", free).model.id, "paid");
  assert.equal(route("list the files in src", free, { settings: settings({ includeFree: true }) }).model.id, "small");
  // A provider with only free models has no free tier to skip.
  const onlyFree = [m("open", "small", { cost: { input: 0, output: 0 }, maxTokens: 32_000 }), m("open", "large", { cost: { input: 0, output: 0 } })];
  assert.equal(route("debug the crash", onlyFree, { parent: undefined }).model.id, "large");
});

test("classification keeps strong, fast and default cases", () => {
  assert.equal(classify("why does the cache invalidate on reload?").tier, "strong");
  assert.equal(classify("why is the sky blue?").tier, "default", "why without breakage is not strong");
  assert.equal(classify("rename foo to bar").tier, "fast");
  assert.equal(classify("rename foo, and then delete bar").tier, "default", "multi-step work is never fast");
  assert.equal(classify("add a --verbose flag to the installer").tier, "default");
  assert.equal(classify("review the auth module").tier, "strong");
  assert.equal(classify("x".repeat(2000)).tier, "strong");
  assert.equal(classify("look at a/b.ts a/c.ts d/e.md").tier, "strong", "three file paths");
  assert.equal(classify("list the files in src").tier, "fast");
});

test("pickModel: tiers map to models on the parent's provider", () => {
  const pick = (purpose) => route(purpose).model.id;
  assert.equal(pick("debug the parser crash"), "flagship-3");
  assert.equal(pick("list the files in src"), "mini-3");
  assert.equal(pick("add a --verbose flag to the installer"), "mid-3");
});

test("pickModel: thinking comes from the tier map and settings", () => {
  const r = route("list the files in src");
  assert.equal(r.tier, "fast");
  assert.equal(r.thinking, "low");
  assert.equal(route("debug the parser crash").thinking, "high");
  const custom = route("list the files in src", catalog, { settings: settings({ thinking: { fast: "off" } }) });
  assert.equal(custom.thinking, "off");
  assert.equal(route("debug").thinking, DEFAULT_SETTINGS.thinking.strong);
});

test("pickModel: a budget moves each tier along the capability range", () => {
  assert.equal(route("list files", catalog, { settings: settings({ budget: "frugal" }) }).model.id, "mini-3");
  assert.equal(route("add a flag", catalog, { settings: settings({ budget: "frugal" }) }).model.id, "mid-3", "frugal default sits below the middle");
  assert.equal(route("add a flag", catalog, { settings: settings({ budget: "max" }) }).model.id, "flagship-3");
  assert.equal(route("list files", catalog, { settings: settings({ budget: "max" }) }).model.id, "mid-3");
});

test("pickModel: context guard rules out models that cannot hold the prompt", () => {
  const small = [m("p", "small", { contextWindow: 100_000, cost: { input: 9, output: 90 } }), m("p", "large", { contextWindow: 1_000_000 })];
  assert.equal(pickModel({ purpose: "debug", models: small, contextTokens: 150_000, settings: settings() }).model.id, "large");
  assert.equal(pickModel({ purpose: "list files", models: small, contextTokens: 2_000_000, settings: settings() }), undefined);
});

test("pickModel: stays on the parent's provider while it has a fitting model", () => {
  const models = [m("acme", "mid-3"), m("other", "cheap-9", { cost: { input: 0.1, output: 0.1 } })];
  const onAcme = pickModel({ purpose: "list files", models, parent: models[0], contextTokens: 0, settings: settings() });
  assert.equal(onAcme.model.provider, "acme");
  // Parent provider has no fitting model: leave it.
  const tiny = [m("acme", "mid-3", { contextWindow: 1_000 }), m("other", "cheap-9")];
  const left = pickModel({ purpose: "list files", models: tiny, parent: tiny[0], contextTokens: 0, settings: settings() });
  assert.equal(left.model.provider, "other");
  assert.match(left.reason, /leaving provider/);
});

test("pickModel: ranks by capability with no image gate", () => {
  const models = [m("p", "text-only", { input: ["text"] }), m("p", "vision", { input: ["text", "image"], cost: { input: 9, output: 90 } })];
  assert.equal(pickModel({ purpose: "debug", models, contextTokens: 0, settings: settings() }).model.id, "vision");
});

test("pickModel: returns undefined for an empty or fully denied catalog", () => {
  assert.equal(pickModel({ purpose: "x", models: [], contextTokens: 0, settings: settings() }), undefined);
  assert.equal(pickModel({ purpose: "x", models: catalog, contextTokens: 0, settings: settings({ deny: ["*"] }) }), undefined);
});

test("settings parse leniently: bad values fall back to defaults and never throw", () => {
  assert.deepEqual(parseSettings(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(parseSettings("nonsense"), DEFAULT_SETTINGS);
  assert.deepEqual(parseSettings([]), DEFAULT_SETTINGS);
  const bad = parseSettings({ routing: "yes", deny: "*x*", budget: "cheap", includeFree: 1, thinking: { fast: "turbo", strong: "xhigh" } });
  assert.equal(bad.routing, true);
  assert.deepEqual(bad.deny, []);
  assert.equal(bad.budget, "balanced");
  assert.equal(bad.includeFree, false);
  assert.deepEqual(bad.thinking, { fast: "low", default: "medium", strong: "xhigh" });
  const good = parseSettings({ routing: false, deny: [" *luna* ", "*luna*", 7], budget: "max", includeFree: true });
  assert.equal(good.routing, false);
  assert.deepEqual(good.deny, ["*luna*"]);
  assert.equal(good.budget, "max");
  assert.equal(good.includeFree, true);
});

test("pickModel: a forced tier picks that tier's model, and nextTier climbs fast to default to strong", () => {
  const purpose = "list the files in src";
  const fast = route(purpose);
  assert.equal(fast.tier, "fast");
  const forced = route(purpose, catalog, { forceTier: "default" });
  assert.equal(forced.tier, "default");
  assert.equal(forced.thinking, settings().thinking.default);
  assert.match(forced.reason, /escalated to default/);
  assert.notEqual(`${forced.model.provider}/${forced.model.id}`, `${fast.model.provider}/${fast.model.id}`);
  assert.equal(nextTier("fast"), "default");
  assert.equal(nextTier("default"), "strong");
  assert.equal(nextTier("strong"), undefined);
});
