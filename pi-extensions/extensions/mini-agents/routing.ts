/**
 * `/mini-agents config`: the routing settings and global limits as pure functions. The command, the
 * settings panel and the tests all validate changes through `routingPatch`, so bad input fails the same
 * way everywhere. No Pi imports.
 */
import { BUDGETS, keyOf, parseSettings, pickModel, THINKING_LEVELS, TIERS, type ModelInfo, type ModelSettings } from "./models.ts";
import { LIMIT_KEYS, parseLimits, type Limits } from "./presets.ts";

export type LimitKey = (typeof LIMIT_KEYS)[number];

export const SETTINGS_USAGE = "Usage: /mini-agents config routing on|off | budget <frugal|balanced|max> | free on|off | thinking <fast|default|strong> <level> | limit <maxCost|maxOutputTokens|maxMinutes> <value|off>";

/** Routing settings and global limits as saved. `raw` keeps the whole record so a change never drops other keys. */
export interface RoutingState { settings: ModelSettings; limits: Limits; raw: Record<string, unknown> }

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const inList = <T extends string>(list: readonly T[], value: string | undefined): value is T => list.includes(value as T);
const LIMIT_NEED: Record<LimitKey, string> = {
  maxCost: "a positive number", maxOutputTokens: "a positive whole number", maxMinutes: "a positive number",
};

function fail(problem: string): never {
  throw new Error(`${problem}. ${SETTINGS_USAGE}`);
}

/** Lenient read of a parsed settings record: bad values fall back to defaults, and limits keep only valid fields. */
export function routingState(raw: unknown): RoutingState {
  const record = isRecord(raw) ? raw : {};
  return { raw: record, settings: parseSettings(record), limits: parseLimits(record.limits) };
}

function limitPatch(key: LimitKey, value: string, state: RoutingState): Record<string, unknown> {
  const limits: Record<string, unknown> = isRecord(state.raw.limits) ? { ...state.raw.limits } : {};
  if (value === "off") {
    delete limits[key];
    return { limits };
  }
  const number = Number(value);
  if (parseLimits({ [key]: number })[key] === undefined) fail(`${key} must be ${LIMIT_NEED[key]}, or off to clear`);
  return { limits: { ...limits, [key]: number } };
}

/**
 * The settings-file patch for one change, given the words after `routing`. Throws a message that says what
 * is wrong, followed by the usage, so a bad change saves nothing.
 */
export function routingPatch(words: string[], state: RoutingState): Record<string, unknown> {
  const [command = "", ...args] = words;
  const [first = "", second = ""] = args;
  if ((command === "on" || command === "off") && args.length === 0) return { routing: command === "on" };
  if (command === "budget" && args.length === 1 && inList(BUDGETS, first)) return { budget: first };
  if (command === "free" && args.length === 1 && (first === "on" || first === "off")) return { includeFree: first === "on" };
  if (command === "thinking" && args.length === 2 && inList(TIERS, first) && inList(THINKING_LEVELS, second)) {
    return { thinking: { ...state.settings.thinking, [first]: second } };
  }
  if (command === "limit" && args.length === 2 && inList(LIMIT_KEYS, first)) return limitPatch(first, second, state);
  if (command === "on" || command === "off") return fail(`${command} takes no value`);
  if (command === "budget") return fail(`budget must be ${BUDGETS.join(", ")}`);
  if (command === "free") return fail("free must be on or off");
  if (command === "thinking") {
    return fail(inList(TIERS, first) ? `thinking level must be one of ${THINKING_LEVELS.join(", ")}` : `thinking applies to ${TIERS.join(", ")}`);
  }
  if (command === "limit") return fail(`limit must be ${LIMIT_KEYS.join(", ")}`);
  return fail(command ? `Unknown routing setting "${command}"` : "Missing routing setting");
}

/** The one-line summary printed after each change and shown in the text view. */
export function routingSummary({ settings, limits }: Pick<RoutingState, "settings" | "limits">): string {
  const caps = LIMIT_KEYS.flatMap((key) => limits[key] === undefined ? [] : [`${key} ${limits[key]}`]);
  return [
    `routing ${settings.routing ? "on" : "off"}`,
    `budget ${settings.budget}`,
    `free models ${settings.includeFree ? "on" : "off"}`,
    `thinking ${TIERS.map((tier) => `${tier} ${settings.thinking[tier]}`).join(", ")}`,
    `blocked ${settings.deny.length}`,
    `limits ${caps.length ? caps.join(", ") : "off"}`,
  ].join(" · ");
}

/**
 * What each tier would get right now, from the current settings and the parent model. Forced tiers ignore
 * the purpose, and the context estimate is zero, so this shows the catalog's pick rather than a fit check per agent.
 */
export function routingPreview(models: ModelInfo[], parent: ModelInfo | undefined, settings: ModelSettings): string[] {
  const picks = TIERS.map((tier) => {
    const route = pickModel({ purpose: "", models, parent, contextTokens: 0, settings, forceTier: tier });
    return route ? `${tier} → ${route.model.id} · ${route.thinking}` : `${tier} → no model fits; agents would use the parent model`;
  });
  return [
    `Preview with parent ${parent ? keyOf(parent) : "none"}`,
    ...picks,
    ...(settings.routing ? [] : ["Routing is off, so agents use the parent model. These are what routing would pick."]),
  ];
}

/** Subcommands of `/mini-agents config`, in panel order. */
export const CONFIG_SUBCOMMANDS = ["model", "routing", "budget", "free", "thinking", "limit", "deny", "presets"];

/** Words that can complete the next position after `config`, given the words already typed. */
export function configOptions(typed: string[]): string[] {
  const [sub = ""] = typed;
  if (typed.length === 0) return CONFIG_SUBCOMMANDS;
  if (sub === "model" && typed.length === 1) return ["auto"];
  if (sub === "routing" && typed.length === 1) return ["on", "off"];
  if (sub === "budget" && typed.length === 1) return [...BUDGETS];
  if (sub === "free" && typed.length === 1) return ["on", "off"];
  if (sub === "thinking" && typed.length === 1) return [...TIERS];
  if (sub === "thinking" && typed.length === 2) return [...THINKING_LEVELS];
  if (sub === "limit" && typed.length === 1) return [...LIMIT_KEYS];
  if (sub === "limit" && typed.length === 2) return ["off"];
  if (sub === "deny" && typed.length === 1) return ["add", "remove", "clear"];
  return [];
}
