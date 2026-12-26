/** Public surface of the host-agnostic core. Both adapters import from here only. */
export { createVibeCore, hostStopReason, stageNote, thinkingNotice, type CoreOptions, type VibeCore, type WarmInput } from "./provider.ts";
export { VibePool, DEFAULT_IDLE_MS, COMPACTION_MESSAGE, directTools, hashFingerprints, type PoolOptions, type ResumePoint, type Stage, type SteerMode } from "./pool.ts";
export {
  API_ID, BASE_URL, DEFAULT_TTL_MS, discoverModels, knownModels, readHints, resolveThinking, thinkingLevelMap, toHostModel,
  probeModels, readVibeCatalog, readCache, writeCache, cacheFile, type VibeModelInfo, type WarmHints,
} from "./discovery.ts";
export { findVibeAcp, maxCompactThreshold, makeTempDir, removeTree, resolveVibeHome, cacheDir, sweepStaleTemp } from "./home.ts";
export { bridgeToolFromTitle, bridgeToolOf, projectTools, type BridgeTool, type ToolCallInfo } from "./bridge.ts";
export { AGENT_PROFILE_TOML, AGENT_NAME, NATIVE_TOOLS, bridgeNote, signature, toolRef } from "./profile.ts";
export { MAX_PROMPT_IMAGES, capImages, renderSystemUpdate, type SystemRenderer } from "./transcript.ts";
export type { HostApi, ModelLike, Msg, ThinkingLevel, ToolDef } from "./types.ts";
