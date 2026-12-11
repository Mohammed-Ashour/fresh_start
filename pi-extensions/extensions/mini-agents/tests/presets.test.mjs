// Pure preset and limit tests: no Pi SDK needed. Run with the other mini-agents tests.
import assert from "node:assert/strict";
import { test } from "node:test";

const {
  limitHit, mergeLimits, parseLimits, parsePresets, resolveStart,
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

test("an unknown preset name is a call error, and no preset means read-only defaults", () => {
  const { presets } = parsePresets(undefined);
  assert.throws(() => resolveStart({ preset: "nope" }, presets, false), /Unknown preset nope/);
  assert.throws(() => resolveStart({ preset: "constructor" }, presets, false), /Unknown preset constructor/);
  const plain = resolveStart({}, presets, false);
  assert.deepEqual([plain.readOnly, plain.tier, plain.preset, plain.instructions], [true, undefined, undefined, undefined]);
});

test("a user preset replaces a built-in of the same name and is listed as overriding it", () => {
  const set = parsePresets({ presets: { review: { tier: "fast" }, mine: { readOnly: true, model: "p/m" } } });
  assert.deepEqual(set.warnings, []);
  assert.equal(set.presets.review.tier, "fast");
  assert.equal(set.presets.review.instructions, undefined, "replacement, not a merge");
  assert.deepEqual([...set.user].sort(), ["mine", "review"]);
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

test("output token limits from presets and calls are ignored while the global setting is off", () => {
  const { presets } = parsePresets({ presets: { capped: { limits: { maxOutputTokens: 50, maxCost: 2 } } } });
  for (const global of [undefined, {}, parseLimits({ maxOutputTokens: 0 }), parseLimits({ maxOutputTokens: "off" })]) {
    for (const input of [{ preset: "capped" }, { limits: { maxOutputTokens: 25, maxMinutes: 5 } },
      { preset: "capped", limits: { maxOutputTokens: 25, maxMinutes: 5 } }]) {
      const limits = resolveStart(input, presets, false, global).limits;
      assert.equal(limits.maxOutputTokens, undefined);
      assert.equal(limits.maxCost, input.preset ? 2 : undefined);
      assert.equal(limits.maxMinutes, input.limits?.maxMinutes);
    }
  }
});

test("enabled output token limits keep the smallest global, preset and call value", () => {
  const { presets } = parsePresets({ presets: { capped: { limits: { maxOutputTokens: 50 } } } });
  const global = { maxOutputTokens: 100 };
  assert.equal(resolveStart({}, presets, false, global).limits.maxOutputTokens, 100);
  assert.equal(resolveStart({ preset: "capped" }, presets, false, global).limits.maxOutputTokens, 50);
  assert.equal(resolveStart({ limits: { maxOutputTokens: 200 } }, presets, false, global).limits.maxOutputTokens, 100);
  assert.equal(resolveStart({ preset: "capped", limits: { maxOutputTokens: 25 } }, presets, false, global).limits.maxOutputTokens, 25);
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

