/**
 * Model discovery with a disk cache.
 *
 * Order: the plugin's own disk cache (fresh within its TTL) -> Vibe's `model_catalog_cache.json`
 * (no process spawned) -> an ACP probe (one vibe-acp, one session, `set_config_option` per model).
 * Hosts read the disk cache synchronously at start, so model lists show without spawning anything,
 * and refresh in the background.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AcpConnection, type AcpConfigOption } from "./acp.ts";
import { cacheDir, findVibeAcp, makeTempDir, removeTree, resolveVibeHome, stageHome, vibeEnv } from "./home.ts";
import { THINKING_LEVELS, type ModelLike, type ThinkingLevel } from "./types.ts";

export const API_ID = "vibe-acp";
export const BASE_URL = "process://vibe-acp";
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CONTEXT = 256_000;
const DEFAULT_MAX_TOKENS = 32_000;

export interface VibeModelInfo {
  id: string;
  name: string;
  contextWindow?: number;
  /** Vibe's own thinking values, as `session/set_config_option` takes them ("none", "low", "high", ...). */
  levels: string[];
  vision?: boolean;
}

export interface CachedCatalog { at: number; source: string; models: VibeModelInfo[] }

/** Vibe's value names to host levels: "none" is the host's "off". */
export function hostLevel(value: string): ThinkingLevel | undefined {
  const lowered = value.toLowerCase();
  if (lowered === "none" || lowered === "off" || lowered === "disabled") return "off";
  return (THINKING_LEVELS as readonly string[]).includes(lowered) ? (lowered as ThinkingLevel) : undefined;
}

/**
 * Host thinking levels to Vibe values, rounding down.
 *
 * A level the model lacks maps to the nearest lower level it has, so a host that clamps unknown
 * levels upward (Pi rounds "medium" up to "high") sees it as supported and passes it through. Levels
 * below the lowest supported one stay unsupported (null) unless the model can turn thinking off.
 */
export function thinkingLevelMap(levels: readonly string[]): Partial<Record<ThinkingLevel, string | null>> | undefined {
  const byHost = new Map<ThinkingLevel, string>();
  for (const value of levels) {
    const level = hostLevel(value);
    if (level && !byHost.has(level)) byHost.set(level, value);
  }
  if (![...byHost.keys()].some((level) => level !== "off")) return undefined;
  const map: Partial<Record<ThinkingLevel, string | null>> = {};
  const highest = Math.max(...[...byHost.keys()].map((level) => THINKING_LEVELS.indexOf(level)));
  let lower: string | null = null;
  for (const [index, level] of THINKING_LEVELS.entries()) {
    const own = byHost.get(level);
    if (own !== undefined) lower = own;
    // Gaps between supported levels round down; nothing is invented above the highest one.
    map[level] = own ?? (index < highest ? lower : null);
  }
  return map;
}

/** The Vibe value for a requested host level, rounding down; undefined leaves Vibe's current value. */
export function resolveThinking(model: Pick<ModelLike, "thinkingLevelMap" | "reasoning">, requested: ThinkingLevel | undefined): string | undefined {
  const map = model.thinkingLevelMap;
  if (!map || !model.reasoning) return undefined;
  const level = requested ?? "off";
  const direct = map[level];
  if (typeof direct === "string") return direct;
  // Nothing at or below: use the lowest the model has.
  for (const candidate of THINKING_LEVELS) {
    const value = map[candidate];
    if (typeof value === "string") return value;
  }
  return undefined;
}

export function toHostModel(info: VibeModelInfo, provider: string): ModelLike {
  const map = thinkingLevelMap(info.levels);
  return {
    id: info.id,
    name: info.name,
    api: API_ID,
    provider,
    baseUrl: BASE_URL,
    reasoning: map !== undefined,
    ...(map ? { thinkingLevelMap: map } : {}),
    input: info.vision === false ? ["text"] : ["text", "image"],
    contextWindow: info.contextWindow ?? DEFAULT_CONTEXT,
    maxTokens: DEFAULT_MAX_TOKENS,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

export function cacheFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(cacheDir(env), "models.json");
}

export function readCache(file: string): CachedCatalog | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed?.at !== "number" || !Array.isArray(parsed.models)) return undefined;
    const models = parsed.models.filter((m: any) => typeof m?.id === "string" && Array.isArray(m.levels));
    return models.length > 0 ? { at: parsed.at, source: String(parsed.source ?? ""), models } : undefined;
  } catch {
    return undefined;
  }
}

export function writeCache(file: string, catalog: CachedCatalog): void {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(catalog), { mode: 0o600 });
    renameSync(temp, file);
  } catch {
    // A read-only cache folder only costs a slower next start.
  }
}

/** Models from Vibe's own catalog cache (public model metadata; no secrets). Newest entry wins. */
export function readVibeCatalog(vibeHome: string): VibeModelInfo[] | undefined {
  let parsed: any;
  try {
    parsed = JSON.parse(readFileSync(join(vibeHome, "model_catalog_cache.json"), "utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  let best: any;
  for (const entry of Object.values(parsed) as any[]) {
    if (!Array.isArray(entry?.payload?.models)) continue;
    if (!best || Number(entry.stored_at_timestamp ?? 0) > Number(best.stored_at_timestamp ?? 0)) best = entry;
  }
  if (!best) return undefined;
  const models: VibeModelInfo[] = [];
  for (const m of best.payload.models) {
    if (typeof m?.id !== "string") continue;
    if (m.capabilities && m.capabilities.completion_chat === false) continue;
    const levels = Array.isArray(m.parameters?.reasoning) ? m.parameters.reasoning.filter((v: unknown) => typeof v === "string") : [];
    models.push({
      id: m.id,
      name: typeof m.label === "string" && m.label ? m.label : m.id,
      ...(Number.isFinite(m.max_context_length) ? { contextWindow: m.max_context_length } : {}),
      levels,
      vision: m.capabilities?.vision !== false,
    });
  }
  return models.length > 0 ? models : undefined;
}

export interface ProbeOptions {
  command: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Give up after this long. Default 60 s. */
  timeoutMs?: number;
}

const PROBE_TIMEOUT_MS = 60_000;

function thinkingValues(options: readonly AcpConfigOption[] | null | undefined): string[] {
  const option = options?.find((o) => o.id === "thinking");
  return option?.options?.map((o) => o.value) ?? [];
}

/** Ask vibe-acp itself: model choices, and each model's thinking values. Slow (a full handshake). */
export async function probeModels(options: ProbeOptions): Promise<VibeModelInfo[]> {
  const env = options.env ?? process.env;
  const home = stageHome({ sourceHome: resolveVibeHome(env) });
  const cwd = makeTempDir("cwd");
  // A hung vibe-acp (network, sign-in) must not pin discovery forever.
  const timeout = AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const conn = new AcpConnection({
    command: options.command,
    args: options.args,
    cwd,
    env: { ...vibeEnv(env, home), VIBE_SESSION_LOGGING__ENABLED: "false", VIBE_ENABLE_MCP: "false" },
  });
  try {
    conn.start();
    await conn.initialize({ name: "pi", version: "mistral-vibe" }, signal);
    const session = await conn.request("session/new", { cwd, mcpServers: [] }, { signal });
    const modelOption = session.configOptions?.find((o: AcpConfigOption) => o.id === "model");
    const choices: { value: string; name?: string }[] = modelOption?.options ?? [];
    const current = typeof modelOption?.currentValue === "string" ? modelOption.currentValue : undefined;
    const models: VibeModelInfo[] = [];
    for (const choice of choices) {
      let levels = thinkingValues(session.configOptions);
      if (choice.value !== current) {
        const updated = await conn.request("session/set_config_option", {
          sessionId: session.sessionId, configId: "model", value: choice.value, type: "id",
        }, { signal });
        levels = thinkingValues(updated?.configOptions ?? updated);
      }
      models.push({ id: choice.value, name: choice.name || choice.value, levels });
    }
    return models;
  } finally {
    await conn.close();
    home.dispose();
    removeTree(cwd);
  }
}

export interface DiscoverOptions {
  env?: NodeJS.ProcessEnv;
  /** Skip the disk cache's TTL (an explicit refresh). */
  force?: boolean;
  ttlMs?: number;
  signal?: AbortSignal;
  /** Override for tests. */
  probe?: (options: ProbeOptions) => Promise<VibeModelInfo[]>;
  command?: string;
  args?: readonly string[];
}

/**
 * Discover models. Uses the disk cache within its TTL, then Vibe's catalog cache, then a probe,
 * and writes the result back to the disk cache. Throws only when nothing at all is available.
 */
export async function discoverModels(options: DiscoverOptions = {}): Promise<VibeModelInfo[]> {
  const env = options.env ?? process.env;
  const file = cacheFile(env);
  const cached = readCache(file);
  const ttl = options.ttlMs ?? DEFAULT_TTL_MS;
  if (!options.force && cached && Date.now() - cached.at < ttl) return cached.models;
  const catalog = readVibeCatalog(resolveVibeHome(env));
  if (catalog) {
    writeCache(file, { at: Date.now(), source: "vibe-catalog", models: catalog });
    return catalog;
  }
  const command = options.command ?? findVibeAcp(env);
  if (!command) {
    if (cached) return cached.models;
    throw new Error("vibe-acp was not found. Install Mistral Vibe, put vibe-acp on PATH or ~/.local/bin, or set VIBE_ACP_BIN.");
  }
  try {
    const models = await (options.probe ?? probeModels)({ command, args: options.args, env, signal: options.signal });
    if (models.length > 0) writeCache(file, { at: Date.now(), source: "acp-probe", models });
    return models.length > 0 ? models : cached?.models ?? [];
  } catch (error) {
    if (cached) return cached.models;
    throw error;
  }
}

/** Synchronous start-up read: the disk cache (any age), else Vibe's catalog cache, else empty. */
export function knownModels(env: NodeJS.ProcessEnv = process.env): VibeModelInfo[] {
  return readCache(cacheFile(env))?.models ?? readVibeCatalog(resolveVibeHome(env)) ?? [];
}

/** Persisted hints for prewarming: the last model, thinking value and tool set used. */
export interface WarmHints { model?: string; thinking?: string; tools?: { name: string; description?: string; parameters?: unknown }[] }

export function readHints(env: NodeJS.ProcessEnv = process.env): WarmHints {
  try {
    return JSON.parse(readFileSync(join(cacheDir(env), "warm.json"), "utf8")) ?? {};
  } catch {
    return {};
  }
}

export function writeHints(hints: WarmHints, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const dir = cacheDir(env);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, `warm.json.${process.pid}.tmp`);
    writeFileSync(temp, JSON.stringify(hints), { mode: 0o600 });
    renameSync(temp, join(dir, "warm.json"));
  } catch {
    // Hints are an optimisation only.
  }
}
