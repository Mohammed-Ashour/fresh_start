/**
 * Finding vibe-acp, staging a private VIBE_HOME, and the child environment.
 *
 * Vibe writes model and thinking changes back into `$VIBE_HOME/config.toml`, so the plugin never
 * runs it against the user's home directly. One staged home is shared by every process of a pool and
 * removed on close. Vibe's session logs go to a persistent folder in the plugin's cache (pruned after
 * 30 days), so `session/resume|load|fork` work across processes and host restarts.
 * Refreshed OAuth tokens are written back to the source home, as pi-vibe-acp does (MIT, Juan
 * Benjumea; see ../NOTICE), so a token rotation does not log the user out.
 */

import { execFileSync } from "node:child_process";
import {
  accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { AGENT_NAME, AGENT_PROFILE_TOML } from "./profile.ts";

const COPIED = ["config.toml", "oidc_tokens.json", "oidc_tokens.sealed.json", "mcp_oauth_tokens.json"] as const;
const TOKENS = new Set(["oidc_tokens.json", "oidc_tokens.sealed.json", "mcp_oauth_tokens.json"]);
const LINKED = [
  ".env", "auth_mechanism.json", "trusted_folders.toml", "model_catalog_cache.json", "whoami_cache.json",
  "managed_config_cache.json",
] as const;

export function resolveVibeHome(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || homedir();
  const configured = env.VIBE_HOME?.trim();
  if (!configured) return join(home, ".vibe");
  return resolve(configured === "~" ? home : configured.startsWith("~/") ? join(home, configured.slice(2)) : configured);
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** `VIBE_ACP_BIN`, then `vibe-acp` on PATH, then `~/.local/bin/vibe-acp`. Undefined when none exists. */
export function findVibeAcp(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.VIBE_ACP_BIN?.trim();
  if (override) {
    // A set but missing or non-executable path is "not found", never silently replaced by another binary.
    if (override.includes("/")) return executable(override) ? override : undefined;
    for (const dir of (env.PATH ?? "").split(delimiter)) {
      if (dir && executable(join(dir, override))) return join(dir, override);
    }
    return undefined;
  }
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "vibe-acp");
    if (executable(candidate)) return candidate;
  }
  const local = join(env.HOME?.trim() || homedir(), ".local", "bin", "vibe-acp");
  return executable(local) ? local : undefined;
}

/** Per-user cache folder for the plugin: `MISTRAL_VIBE_CACHE_DIR`, else the platform's cache root. */
export function cacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.MISTRAL_VIBE_CACHE_DIR?.trim();
  if (override) return override;
  const home = env.HOME?.trim() || homedir();
  const root = process.platform === "darwin"
    ? join(home, "Library", "Caches")
    : env.XDG_CACHE_HOME?.trim() || join(home, ".cache");
  return join(root, "mistral-vibe");
}

export interface StagedHome {
  readonly path: string;
  readonly agentDir: string;
  /** Where Vibe keeps session logs. Outside the temp home, so `session/resume` works across host restarts. */
  readonly sessionsDir?: string;
  dispose(): void;
}

export interface StageOptions {
  sourceHome?: string;
  /** Persistent folder for Vibe's session logs (created 0700). Without it they live and die with the staged home. */
  sessionsDir?: string;
  /** Session logs older than this are pruned at staging. Default 30 days. */
  sessionsMaxAgeMs?: number;
  /** `[model alias, auto_compact_threshold]` pairs, so the host compacts before Vibe does. */
  compactThresholds?: readonly (readonly [string, number])[];
}

/** Highest `auto_compact_threshold` Vibe accepts for a context window (its `threshold_bounds`). */
export function maxCompactThreshold(contextWindow: number | undefined): number | undefined {
  if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow < 13_334) return undefined;
  return Math.trunc(contextWindow) - Math.min(24_000, Math.ceil(contextWindow / 4));
}

function tryChmod(path: string, mode: number): void {
  try { chmodSync(path, mode); } catch { /* not supported here */ }
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** Remove a tree Vibe may have made read-only (it marks plugin package folders 0555). */
export function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    try { execFileSync("chmod", ["-R", "u+w", path], { stdio: "ignore" }); } catch { /* best effort */ }
    try { rmSync(path, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Temp folder names carry the owner's pid, so a later start can sweep what a killed host left behind. */
export const TEMP_PREFIX = "mistral-vibe-";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Remove staged homes (they hold OAuth token copies) and cwd folders whose owning process is gone.
 * Folders from before the pid naming are removed once they are a day old.
 */
export function sweepStaleTemp(dir: string = tmpdir(), now = Date.now()): number {
  let removed = 0;
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    const match = /^mistral-vibe-(?:home|cwd)-(?:(\d+)-)?/.exec(name);
    if (!match) continue;
    const path = join(dir, name);
    let stale: boolean;
    if (match[1]) {
      const pid = Number(match[1]);
      stale = pid !== process.pid && !alive(pid);
    } else {
      try { stale = now - statSync(path).mtimeMs > 24 * 60 * 60 * 1000; } catch { stale = false; }
    }
    if (stale) { removeTree(path); removed++; }
  }
  return removed;
}

/** A private temp folder named `mistral-vibe-<kind>-<pid>-XXXXXX`, mode 0700. */
export function makeTempDir(kind: "home" | "cwd"): string {
  const path = mkdtempSync(join(tmpdir(), `${TEMP_PREFIX}${kind}-${process.pid}-`));
  tryChmod(path, 0o700);
  return path;
}

function pruneSessions(dir: string, maxAgeMs: number): void {
  const cutoff = Date.now() - maxAgeMs;
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const path = join(dir, name);
    try { if (statSync(path).mtimeMs < cutoff) removeTree(path); } catch { /* raced */ }
  }
}

export function stageHome(options: StageOptions = {}): StagedHome {
  const source = options.sourceHome ?? resolveVibeHome();
  const path = makeTempDir("home");
  if (options.sessionsDir) {
    mkdirSync(options.sessionsDir, { recursive: true, mode: 0o700 });
    tryChmod(options.sessionsDir, 0o700);
    pruneSessions(options.sessionsDir, options.sessionsMaxAgeMs ?? 30 * 24 * 60 * 60 * 1000);
  }
  const baselines = new Map<string, Buffer>();
  try {
    if (existsSync(source)) {
      for (const name of COPIED) {
        const from = join(source, name);
        if (!isFile(from)) continue;
        copyFileSync(from, join(path, name));
        tryChmod(join(path, name), 0o600);
        if (TOKENS.has(name)) baselines.set(name, readFileSync(from));
      }
      for (const name of LINKED) {
        if (!existsSync(join(source, name))) continue;
        try { symlinkSync(join(source, name), join(path, name)); } catch { /* no symlinks here */ }
      }
    }
    const thresholds = options.compactThresholds ?? [];
    if (thresholds.length > 0) {
      const config = join(path, "config.toml");
      const current = existsSync(config) ? readFileSync(config, "utf8") : "";
      const blocks = thresholds
        .filter(([alias, value]) => alias && Number.isFinite(value) && value > 0)
        .map(([alias, value]) => `\n[[models]]\nalias = ${JSON.stringify(alias)}\nauto_compact_threshold = ${Math.trunc(value)}\n`)
        .join("");
      if (blocks) {
        writeFileSync(config, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${blocks}`, "utf8");
        tryChmod(config, 0o600);
      }
    }
    const agentDir = join(path, "plugin-agents");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, `${AGENT_NAME}.toml`), AGENT_PROFILE_TOML, "utf8");
    let disposed = false;
    return {
      path,
      agentDir,
      ...(options.sessionsDir ? { sessionsDir: options.sessionsDir } : {}),
      dispose() {
        if (disposed) return;
        disposed = true;
        for (const [name, baseline] of baselines) writeBackToken(path, source, name, baseline);
        removeTree(path);
      },
    };
  } catch (error) {
    removeTree(path);
    throw error;
  }
}

function writeBackToken(staged: string, source: string, name: string, baseline: Buffer): void {
  try {
    const updated = readFileSync(join(staged, name));
    if (updated.equals(baseline)) return;
    const target = join(source, name);
    if (!isFile(target) || !readFileSync(target).equals(baseline)) return; // changed elsewhere: leave it
    const temp = join(source, `.${name}.${process.pid}.tmp`);
    writeFileSync(temp, updated, { mode: 0o600 });
    renameSync(temp, target);
    tryChmod(target, 0o600);
  } catch {
    // Best effort; never throw from cleanup.
  }
}

/** Child environment for a staged home: host tools only, ask approvals, no telemetry, no update checks, no project scan. */
export function vibeEnv(base: NodeJS.ProcessEnv, home: StagedHome): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) if (key.toUpperCase() === "VIBE_HOME") delete env[key];
  return {
    ...env,
    VIBE_HOME: home.path,
    VIBE_DEFAULT_AGENT: AGENT_NAME,
    VIBE_AGENT_PATHS: JSON.stringify([home.agentDir]),
    VIBE_ENABLE_UPDATE_CHECKS: "false",
    VIBE_ENABLE_AUTO_UPDATE: "false",
    VIBE_ENABLE_TELEMETRY: "false",
    VIBE_SESSION_LOGGING__GENERATE_TITLES: "false",
    ...(home.sessionsDir ? { VIBE_SESSION_LOGGING__SAVE_DIR: home.sessionsDir } : {}),
    VIBE_INCLUDE_PROJECT_CONTEXT: "false",
    VIBE_INCLUDE_COMMIT_SIGNATURE: "false",
    VIBE_ENABLE_SUBAGENTS: "false",
    VIBE_ENABLE_BACKGROUND_PROCESSES: "false",
    VIBE_ENABLE_CONNECTORS: "false",
    // Never auto-approve: Vibe's own tools are denied by the agent profile in every policy, and
    // "ask" keeps it that way should a later Vibe change that. Host tools are approved by the plugin.
    VIBE_DEFAULT_APPROVAL_POLICY: "ask",
    VIBE_ENABLE_AUTO_APPROVE: "false",
    VIBE_BYPASS_TOOL_PERMISSIONS: "false",
    // Vibe 3.2.9 `experimental_minimal_harness_prompt` (verified on 3.2.9; an unknown VIBE_* variable
    // is ignored, so a later Vibe that drops it fails safe): leaves out Vibe's intro/autonomy
    // guidance and its packaged self-help skills. The host sends its own instructions. The env
    // layer wins over Vibe's GrowthBook experiment. Measured on mistral-5-0-flash and -nano:
    // 10 to 17% fewer input or output tokens, no slower.
    VIBE_EXPERIMENTAL_MINIMAL_HARNESS_PROMPT: "true",
  };
}
