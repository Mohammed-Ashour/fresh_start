// Pure preset and limit tests: no Pi SDK needed. Run with the other mini-agents tests.
import assert from "node:assert/strict";
import { test } from "node:test";

const {
  limitHit, limitWarnings, mergeLimits, parseLimits, parsePresets, presetLines, resolveStart,
} = await import("../presets.ts");

test("built-in presets fill the documented defaults", () => {
  const { presets } = parsePresets(undefined);
  assert.deepEqual(Object.keys(presets), ["review", "research", "explore", "tests"]);
  assert.deepEqual([presets.review.tier, presets.review.readOnly], ["strong", true]);
  assert.deepEqual([presets.explore.tier, presets.explore.readOnly], ["fast", true]);
  assert.deepEqual([presets.research.tier, presets.research.readOnly, presets.research.web], ["default", true, true]);
  assert.deepEqual([presets.tests.tier, presets.tests.readOnly], ["default", false]);
  assert.deepEqual(presets.tests.tools, ["read", "edit", "write", "bash"]);
  assert.match(presets.review.instructions, /severity.*file:line/);
  assert.match(presets.research.instructions, /sources/);
  assert.match(presets.tests.instructions, /test/);
});

test("a preset applies its defaults, and explicit fields override them", () => {
  const { presets } = parsePresets(undefined);
  const review = resolveStart({ preset: "review" }, presets, false);
  assert.deepEqual([review.readOnly, review.tier, review.preset], [true, "strong", "review"]);
  assert.equal(review.web, false);
  const overridden = resolveStart({ preset: "tests", readOnly: true }, presets, false);
  assert.equal(overridden.readOnly, true);
  assert.equal(overridden.tools, undefined, "preset tools need a writer");
  assert.equal(overridden.tier, "default", "the preset tier still applies");
  const web = resolveStart({ preset: "research", web: false }, presets, true);
  assert.equal(web.web, false, "an explicit web flag wins");
  const pinned = resolveStart({ preset: "review", model: "p/m" }, presets, false);
  assert.equal(pinned.model, "p/m");
  assert.deepEqual(resolveStart({ preset: "tests" }, presets, false).tools, ["read", "edit", "write", "bash"]);
});

test("research turns web on only when pi-web-access is installed", () => {
  const { presets } = parsePresets(undefined);
  assert.equal(resolveStart({ preset: "research" }, presets, true).web, true);
  assert.equal(resolveStart({ preset: "research" }, presets, false).web, false);
  assert.equal(resolveStart({}, presets, true).web, false, "no preset, no web");
});

test("an unknown preset name is a call error, and no preset means read-only defaults", () => {
  const { presets } = parsePresets(undefined);
  assert.throws(() => resolveStart({ preset: "nope" }, presets, false), /Unknown preset nope/);
  assert.throws(() => resolveStart({ preset: "constructor" }, presets, false), /Unknown preset constructor/);
  const plain = resolveStart({}, presets, false);
  assert.deepEqual([plain.readOnly, plain.tier, plain.preset, plain.instructions], [true, undefined, undefined, undefined]);
});

test("resolving a resolved start changes nothing", () => {
  const { presets } = parsePresets(undefined);
  const once = resolveStart({ preset: "tests", limits: { maxCost: 1 } }, presets, false, { maxMinutes: 5 });
  const twice = resolveStart(once, presets, false, { maxMinutes: 5 });
  assert.deepEqual(twice, once);
});

test("a user preset replaces a built-in of the same name and is listed as overriding it", () => {
  const set = parsePresets({ presets: { review: { tier: "fast" }, mine: { readOnly: true, model: "p/m" } } });
  assert.deepEqual(set.warnings, []);
  assert.equal(set.presets.review.tier, "fast");
  assert.equal(set.presets.review.instructions, undefined, "replacement, not a merge");
  assert.deepEqual([...set.user].sort(), ["mine", "review"]);
  const lines = presetLines(set, false);
  assert.ok(lines.includes("review · user, overrides built-in · read-only · fast tier"));
  assert.ok(lines.includes("mine · user · read-only · p/m"));
  assert.ok(lines.includes("explore · built-in · read-only · fast tier"));
});

test("a bad user preset is ignored with a warning and never throws", () => {
  const set = parsePresets({ presets: {
    review: { tier: "huge" }, broken: "nope", "two words": {}, writer: { tools: ["bash"] },
    long: { instructions: "x".repeat(501) }, badModel: { model: "no-slash" }, ok: { web: "yes" },
    fine: { tier: "fast", limits: { maxCost: -1, maxOutputTokens: 2.5 } },
  } });
  assert.match(set.warnings.join("\n"), /preset "review" ignored: tier must be/);
  assert.match(set.warnings.join("\n"), /preset "broken" ignored: it must be an object/);
  assert.match(set.warnings.join("\n"), /preset "two words" ignored: name must have no spaces/);
  assert.match(set.warnings.join("\n"), /preset "writer" ignored: tools need readOnly: false/);
  assert.match(set.warnings.join("\n"), /preset "long" ignored: instructions/);
  assert.match(set.warnings.join("\n"), /preset "badModel" ignored: model must be/);
  assert.match(set.warnings.join("\n"), /preset "ok" ignored: web must be/);
  assert.equal(set.presets.review.tier, "strong", "an ignored entry leaves the built-in in place");
  assert.equal(set.presets.fine.tier, "fast");
  assert.deepEqual(set.presets.fine.limits, {}, "invalid limit fields are dropped");
  assert.match(set.warnings.join("\n"), /preset "fine" limits maxCost is ignored/);
  assert.equal(set.presets.broken, undefined);
  assert.equal(set.presets.ok, undefined);
});

test("a malformed presets value is reported and built-ins still load", () => {
  for (const raw of [{ presets: [] }, { presets: "review" }, { presets: null }]) {
    const set = parsePresets(raw);
    assert.match(set.warnings[0], /presets must be an object/);
    assert.deepEqual(Object.keys(set.presets), ["review", "research", "explore", "tests"]);
  }
  assert.deepEqual(parsePresets("text").warnings, []);
});

test("limits keep positive values only, and each field takes the smallest defined value across global, preset and call", () => {
  assert.deepEqual(parseLimits({ maxCost: 0.5, maxOutputTokens: 1000, maxMinutes: 5 }), { maxCost: 0.5, maxOutputTokens: 1000, maxMinutes: 5 });
  assert.deepEqual(parseLimits({ maxCost: 0, maxOutputTokens: -5, maxMinutes: "5", extra: 1 }), {});
  assert.deepEqual(parseLimits({ maxOutputTokens: 0, maxCost: 0, maxMinutes: 0 }), {}, "zero is not a cap");
  assert.deepEqual(parseLimits(null), {});
  assert.deepEqual(mergeLimits({ maxCost: 1, maxMinutes: 10 }, { maxCost: 2 }, { maxMinutes: 3, maxCost: undefined }), { maxCost: 1, maxMinutes: 3 });
  assert.deepEqual(mergeLimits({ maxCost: 1 }, undefined, { maxCost: 0.2 }), { maxCost: 0.2 }, "a lower layer narrows");
  // A global limit is a ceiling: a preset or call can lower it, never raise it.
  const { presets } = parsePresets({ presets: { capped: { limits: { maxCost: 2 } }, loose: { limits: { maxCost: 9 } } } });
  const global = { maxCost: 5, maxOutputTokens: 900 };
  assert.deepEqual(resolveStart({ preset: "capped" }, presets, false, global).limits, { maxCost: 2, maxOutputTokens: 900 });
  assert.deepEqual(resolveStart({ preset: "loose" }, presets, false, global).limits, { maxCost: 5, maxOutputTokens: 900 });
  assert.deepEqual(resolveStart({ preset: "capped", limits: { maxCost: 0.1 } }, presets, false, global).limits, { maxCost: 0.1, maxOutputTokens: 900 });
  assert.deepEqual(resolveStart({ limits: { maxCost: 9 } }, presets, false, global).limits, { maxCost: 5, maxOutputTokens: 900 });
  assert.deepEqual(resolveStart({}, presets, false, global).limits, global);
});

test("invalid limit fields are named in a warning, unknown ones too, and valid ones are kept", () => {
  assert.deepEqual(limitWarnings({ maxCost: "0.5", maxOutputTokens: 1000 }, "global limits"),
    ["global limits maxCost is ignored: it must be a positive number"]);
  assert.deepEqual(limitWarnings({ maxOutputTokens: 2.5 }, "preset \"x\" limits"),
    ['preset "x" limits maxOutputTokens is ignored: it must be a positive whole number']);
  assert.match(limitWarnings({ maxcost: 1 }, "global limits")[0], /unknown limit "maxcost"/);
  assert.match(limitWarnings("text", "global limits")[0], /must be an object/);
  assert.deepEqual(limitWarnings({ maxCost: 1, maxMinutes: 5 }, "global limits"), []);
  assert.deepEqual(limitWarnings({ maxOutputTokens: 0, maxCost: 0, maxMinutes: 0 }, "global limits"), [
    "global limits maxOutputTokens is ignored: it must be a positive whole number",
    "global limits maxCost is ignored: it must be a positive number",
    "global limits maxMinutes is ignored: it must be a positive number",
  ]);
  assert.deepEqual(limitWarnings(undefined, "global limits"), []);
});

test("a preset with invalid limit fields keeps its valid ones and warns about the rest", () => {
  const set = parsePresets({ presets: { fine: { tier: "fast", limits: { maxCost: -1, maxMinutes: 5 } } } });
  assert.deepEqual(set.presets.fine.limits, { maxMinutes: 5 });
  assert.deepEqual(set.warnings, ['preset "fine" limits maxCost is ignored: it must be a positive number']);
  const dropped = parsePresets({ presets: { broken: { tier: "huge", limits: { maxCost: "1" } } } });
  assert.deepEqual(dropped.warnings.length, 1, "a preset that is ignored reports only its own error");
});

test("limit hits are checked at the cap, cost first, and are unset without limits", () => {
  assert.equal(limitHit({ tokens: 10, cost: 0.4 }, { maxCost: 0.5 }), undefined);
  assert.equal(limitHit({ tokens: 10, cost: 0.5 }, { maxCost: 0.5 }), "cost $0.5");
  assert.equal(limitHit({ tokens: 999, cost: 0 }, { maxOutputTokens: 1000 }), undefined);
  assert.equal(limitHit({ tokens: 1000, cost: 0 }, { maxOutputTokens: 1000 }), "output tokens 1000");
  assert.equal(limitHit({ tokens: 1e9, cost: 1e9 }, {}), undefined);
  assert.equal(limitHit({ tokens: 1e9, cost: 1e9 }), undefined);
});

