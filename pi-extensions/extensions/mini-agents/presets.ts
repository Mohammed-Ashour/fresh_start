/**
 * Presets and per-agent limits for mini-agents. Pure functions, no Pi imports, so they can be
 * unit-tested. Lenient: a bad user preset is reported and skipped, never thrown.
 */
import type { Tier } from "./models.ts";

export interface Limits { maxCost?: number; maxOutputTokens?: number; maxMinutes?: number }
export const LIMIT_KEYS = ["maxCost", "maxOutputTokens", "maxMinutes"] as const;

/** Keeps positive numbers only. Invalid fields are dropped; `limitWarnings` says which ones. */
export function parseLimits(raw: unknown): Limits {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const limits: Limits = {};
  if (typeof r.maxCost === "number" && Number.isFinite(r.maxCost) && r.maxCost > 0) limits.maxCost = r.maxCost;
  if (Number.isInteger(r.maxOutputTokens) && (r.maxOutputTokens as number) > 0) limits.maxOutputTokens = r.maxOutputTokens as number;
  if (typeof r.maxMinutes === "number" && Number.isFinite(r.maxMinutes) && r.maxMinutes > 0) limits.maxMinutes = r.maxMinutes;
  return limits;
}

/** One warning per ignored field, so a typo such as `"maxCost":"0.5"` never silently removes a cap. */
export function limitWarnings(raw: unknown, where: string): string[] {
  if (raw === undefined) return [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [`${where} must be an object; they are ignored`];
  const kept = parseLimits(raw) as Record<string, unknown>;
  return Object.entries(raw).flatMap(([key, value]) => {
    if (!(LIMIT_KEYS as readonly string[]).includes(key)) return [`${where} has unknown limit "${key}"; it is ignored`];
    if (kept[key] !== undefined) return [];
    const need = key === "maxOutputTokens" ? "a positive whole number" : "a positive number";
    return [`${where} ${key} is ignored: it must be ${need}`];
  });
}

/**
 * A global limit is a ceiling: each field takes the smallest defined value among the layers,
 * so a preset or call can lower a limit but never raise one set globally.
 */
export function mergeLimits(...layers: (Limits | undefined)[]): Limits {
  const merged: Limits = {};
  for (const layer of layers) for (const key of LIMIT_KEYS) {
    const value = layer?.[key];
    const current = merged[key];
    if (value !== undefined) merged[key] = current === undefined ? value : Math.min(current, value);
  }
  return merged;
}

/**
 * The limit a run has reached after a response, or undefined. Cost and output tokens are cumulative
 * over the run. Minutes are checked by the run timer, not here.
 */
export function limitHit(usage: { tokens: number; cost: number }, limits: Limits = {}): string | undefined {
  if (limits.maxCost !== undefined && usage.cost >= limits.maxCost) return `cost $${limits.maxCost}`;
  if (limits.maxOutputTokens !== undefined && usage.tokens >= limits.maxOutputTokens) return `output tokens ${limits.maxOutputTokens}`;
  return undefined;
}

export interface Preset {
  tier?: Tier;
  readOnly?: boolean;
  /** Web tools, switched on only when pi-web-access is installed. */
  web?: boolean;
  tools?: string[];
  /** Short text added to the child's prompt after the purpose. */
  instructions?: string;
  model?: string;
  limits?: Limits;
}
export type PresetMap = Record<string, Preset>;
export interface PresetSet { presets: PresetMap; user: Set<string>; warnings: string[] }

const TIERS: Tier[] = ["fast", "default", "strong"];
const MAX_INSTRUCTIONS = 500;

export const BUILTIN_PRESETS: PresetMap = {
  review: { tier: "strong", readOnly: true, instructions: "Order findings by severity, each with file:line. Say plainly when there are none." },
  research: { tier: "default", readOnly: true, web: true, instructions: "Cite the sources you used with URLs, and say which claims you checked." },
  explore: { tier: "fast", readOnly: true, instructions: "Find where the things asked about live, then summarize them briefly with file paths." },
  tests: { tier: "default", readOnly: false, tools: ["read", "edit", "write", "bash"], instructions: "Run the relevant tests and report the commands, pass and fail counts, and failure details." },
};

/** Validates one user preset. Returns the preset, or the reason it is ignored. */
function readPreset(value: unknown, name: string, warnings: string[]): Preset | string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "it must be an object";
  const r = value as Record<string, unknown>;
  const preset: Preset = {};
  if (r.tier !== undefined) {
    if (!TIERS.includes(r.tier as Tier)) return "tier must be fast, default or strong";
    preset.tier = r.tier as Tier;
  }
  if (r.readOnly !== undefined) {
    if (typeof r.readOnly !== "boolean") return "readOnly must be true or false";
    preset.readOnly = r.readOnly;
  }
  if (r.web !== undefined) {
    if (typeof r.web !== "boolean") return "web must be true or false";
    preset.web = r.web;
  }
  if (r.tools !== undefined) {
    if (!Array.isArray(r.tools) || !r.tools.every((tool) => typeof tool === "string" && tool.trim())) return "tools must be a list of tool names";
    if (r.readOnly !== false) return "tools need readOnly: false";
    preset.tools = (r.tools as string[]).map((tool) => tool.trim());
  }
  if (r.instructions !== undefined) {
    if (typeof r.instructions !== "string" || r.instructions.trim().length > MAX_INSTRUCTIONS) return `instructions must be text of at most ${MAX_INSTRUCTIONS} characters`;
    if (r.instructions.trim()) preset.instructions = r.instructions.trim();
  }
  if (r.model !== undefined) {
    if (typeof r.model !== "string" || !r.model.includes("/")) return "model must be provider/model-id";
    preset.model = r.model;
  }
  if (r.limits !== undefined) {
    warnings.push(...limitWarnings(r.limits, `preset "${name}" limits`));
    preset.limits = parseLimits(r.limits);
  }
  return preset;
}

/** Built-in presets, then user presets from the settings `presets` record. A user preset replaces a built-in of the same name. */
export function parsePresets(raw: unknown): PresetSet {
  const presets: PresetMap = { ...BUILTIN_PRESETS };
  const user = new Set<string>();
  const warnings: string[] = [];
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const entries = record.presets;
  if (entries === undefined) return { presets, user, warnings };
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    return { presets, user, warnings: ["presets must be an object of name to preset; all user presets ignored"] };
  }
  for (const [key, value] of Object.entries(entries)) {
    const name = key.trim();
    if (!/^[^\s:]+$/.test(name)) { warnings.push(`preset "${key}" ignored: name must have no spaces or colons`); continue; }
    const notes: string[] = [];
    const result = readPreset(value, name, notes);
    if (typeof result === "string") { warnings.push(`preset "${name}" ignored: ${result}`); continue; }
    warnings.push(...notes);
    presets[name] = result;
    user.add(name);
  }
  return { presets, user, warnings };
}

export interface StartInput {
  preset?: string; readOnly?: boolean; web?: boolean; tools?: string[]; model?: string; limits?: Limits;
}
export interface ResolvedStart {
  preset?: string; readOnly: boolean; web: boolean; tools?: string[]; model?: string; limits: Limits;
  /** Preset tier: forces the routed tier. An explicit or saved model still wins. */
  tier?: Tier;
  instructions?: string;
}

/**
 * Applies a preset under explicit fields: a field given in the call wins, then the preset, then the
 * default. Limits merge global, then preset, then call. Output-token caps require a global cap.
 * Throws only for an unknown preset name, which the caller reports as a bad request.
 */
export function resolveStart(input: StartInput, presets: PresetMap, webInstalled: boolean, globalLimits: Limits = {}): ResolvedStart {
  if (input.preset !== undefined && !Object.hasOwn(presets, input.preset)) {
    throw new Error(`Unknown preset ${input.preset}. Use /mini-agents config presets to list them.`);
  }
  const preset: Preset = input.preset === undefined ? {} : presets[input.preset]!;
  const readOnly = input.readOnly ?? preset.readOnly ?? true;
  const limits = mergeLimits(globalLimits, preset.limits, parseLimits(input.limits));
  if (globalLimits.maxOutputTokens === undefined) delete limits.maxOutputTokens;
  return {
    preset: input.preset,
    readOnly,
    web: input.web ?? (!!preset.web && webInstalled),
    tools: input.tools ?? (readOnly ? undefined : preset.tools),
    model: input.model ?? preset.model,
    limits,
    tier: preset.tier,
    instructions: preset.instructions,
  };
}

/** One line per preset for `/mini-agents config presets`: name, source, mode, then what it adds. */
export function presetLines(set: PresetSet, webInstalled: boolean): string[] {
  return Object.entries(set.presets).map(([name, preset]) => {
    const source = set.user.has(name) ? (Object.hasOwn(BUILTIN_PRESETS, name) ? "user, overrides built-in" : "user") : "built-in";
    const parts = [name, source, preset.readOnly === false ? "writer" : "read-only"];
    if (preset.tier) parts.push(`${preset.tier} tier`);
    if (preset.web && webInstalled) parts.push("web");
    if (preset.tools) parts.push(`tools ${preset.tools.join(",")}`);
    if (preset.model) parts.push(preset.model);
    if (preset.limits && Object.keys(preset.limits).length) parts.push(Object.entries(preset.limits).map(([key, value]) => `${key} ${value}`).join(", "));
    return parts.join(" · ");
  });
}
