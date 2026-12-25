/** Public surface of the host-agnostic core. Both adapters import from here only. */
export { createVibeCore, type CoreOptions, type VibeCore, type WarmInput } from "./provider.ts";
export { VibePool, DEFAULT_IDLE_MS, COMPACTION_MESSAGE, type PoolOptions, type Stage, type SteerMode } from "./pool.ts";
export {
  API_ID, BASE_URL, DEFAULT_TTL_MS, discoverModels, knownModels, readHints, resolveThinking, thinkingLevelMap, toHostModel,
  readVibeCatalog, readCache, writeCache, cacheFile, type VibeModelInfo, type WarmHints,
} from "./discovery.ts";
export { findVibeAcp, maxCompactThreshold, removeTree, resolveVibeHome, cacheDir } from "./home.ts";
export { projectTools, type BridgeTool } from "./bridge.ts";
export { AGENT_PROFILE_TOML, AGENT_NAME } from "./profile.ts";
export type { HostApi, ModelLike, Msg, ThinkingLevel, ToolDef } from "./types.ts";
