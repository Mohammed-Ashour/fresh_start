/**
 * Warm vibe-acp sessions, transcript sync, parked host tool calls and steering.
 *
 * Process model: one vibe-acp process (with its own loopback MCP bridge) per conversation key, plus
 * one warm spare that is already initialized and, once a model is known, already has a session
 * created and configured (model, thinking, mode). A new conversation adopts the spare, so the
 * 2.5-10 s Vibe start-up is paid off the critical path, and a new spare is started in the background.
 *
 * Per call, a conversation is one of:
 * - resume: Vibe's prompt is waiting on host tool calls; deliver the results (and any steering the
 *   host appended after them) into the same prompt;
 * - delta: Vibe is idle and has a prefix of the transcript; send only the new messages;
 * - rebuild: no live session, or the transcript diverged. Prefer `session/resume|load` (after an
 *   idle reap) or `session/fork` (a branch of another conversation) over a replay; replay only when
 *   neither applies, on a pre-warmed session.
 *
 * Cancelling keeps the session: the prompt is cancelled over ACP and the next call says so.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpConnection, abortError, type AcpConfigOption, type AcpContent, type AcpPromptResult, type AcpUpdate } from "./acp.ts";
import { Bridge, bridgeToolFromTitle, toolFingerprint, type BridgeResult, type BridgeTool, type McpContent, type Park } from "./bridge.ts";
import { findVibeAcp, removeTree, resolveVibeHome, stageHome, vibeEnv, type StagedHome } from "./home.ts";
import {
  PromptBuilder, fingerprint, ignorable, isPrefix, renderDelta, renderReplay, resultContent, steeringContent, toolNote,
} from "./transcript.ts";
import type { Msg, ToolResultMsg } from "./types.ts";

export const DEFAULT_IDLE_MS = 15 * 60 * 1000;
export const COMPACTION_MESSAGE =
  "Context window exceeded: Vibe started its own compaction; compact in the host to continue.";
const INTERRUPTED_NOTE = "[Your previous reply was interrupted by the user before it finished.]\n";
const CANCEL_WAIT_MS = 5_000;

export type SteerMode = "inline" | "followup" | "off";
export type Stage = "starting" | "thinking" | "replying" | "tool" | "idle";

export interface PoolOptions {
  command?: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  clientName?: string;
  clientVersion?: string;
  /** Source Vibe home to stage from (default `$VIBE_HOME` or `~/.vibe`). */
  sourceHome?: string;
  /** Reap a conversation's idle process after this long. Default 15 min, or `MISTRAL_VIBE_IDLE_MS` (min 60 s). */
  idleMs?: number;
  /** Keep one warm spare process. Default on; `MISTRAL_VIBE_SPARE=0` turns it off. */
  spare?: boolean;
  /** Delay before starting a replacement spare, so it does not compete with the turn that took the last one. */
  spareDelayMs?: number;
  /** Longest wait for sibling tool calls Vibe announced but has not yet sent. Default 20 ms. */
  parkCollectMs?: number;
  escalateAfterMs?: number;
  pollWaitMs?: number;
  /** How steering after tool results reaches Vibe. "off" reproduces the old lost-steering behaviour (diagnostics only). */
  steer?: SteerMode;
  /** Model aliases and compaction thresholds to stage, so the host compacts before Vibe. */
  compactThresholds?: () => readonly (readonly [string, number])[];
  debug?: (event: string, data?: Record<string, unknown>) => void;
}

export interface Usage3 { input: number; output: number; cacheRead: number }

export interface TurnRequest {
  key: string;
  messages: readonly Msg[];
  model: string;
  thinking?: string;
  mode?: string;
  tools: readonly BridgeTool[];
  systemPrompt: string;
  signal?: AbortSignal;
  onText?: (delta: string) => void;
  onThinking?: (delta: string) => void;
  onStage?: (stage: Stage, detail?: string) => void;
}

export interface TurnResult {
  kind: "done" | "parked";
  parks: Park[];
  stopReason: string;
  usage: Usage3;
  /** How the session was obtained: "live", "warm", "resumed", "loaded", "forked", "new". */
  path: string;
  /** Record the assistant message the host will store, so the next call matches it. */
  commit(assistantFingerprint: string): void;
}

export interface WarmRequest {
  model?: string;
  thinking?: string;
  mode?: string;
  tools?: readonly BridgeTool[];
  /** Also pre-apply model/thinking/mode to this conversation's live session (model switch mid-conversation). */
  key?: string;
}

interface Proc {
  conn: AcpConnection;
  bridge: Bridge;
  cwd: string;
  ready: Promise<void>;
  authenticated?: boolean;
  dead: boolean;
}

interface PromptState { done: boolean; result?: AcpPromptResult; error?: Error }

interface Worker {
  proc: Proc;
  sessionId: string;
  key?: string;
  applied: { model?: string; thinking?: string; mode?: string };
  configOptions: AcpConfigOption[];
  synced: string[];
  undelivered: Msg[];
  told?: Map<string, string>;
  prompt?: PromptState;
  parks: Map<string, Park>;
  queue: Park[];
  announced: Set<string>;
  sink?: TurnRequest;
  buffered: AcpUpdate[];
  usage: Usage3;
  interrupted: boolean;
  compaction: boolean;
  lastUsed: number;
  timer?: ReturnType<typeof setTimeout>;
  wake?: () => void;
}

interface Snapshot {
  sessionId: string;
  synced: string[];
  undelivered: Msg[];
  told?: Map<string, string>;
  applied: Worker["applied"];
}

function envNumber(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function unref(timer: ReturnType<typeof setTimeout>): void {
  (timer as { unref?: () => void }).unref?.();
}

export class VibePool {
  readonly options: PoolOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly idleMs: number;
  private readonly spareOn: boolean;
  private home: StagedHome | undefined;
  private warm: Promise<Worker | Proc | undefined> | undefined;
  private warmValue: Worker | Proc | undefined;
  private warmTimer: ReturnType<typeof setTimeout> | undefined;
  private lastWarm: WarmRequest = {};
  private readonly workers = new Map<string, Worker>();
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly procs = new Set<Proc>();
  private closed = false;
  /** Last-resort cleanup when the host exits without closing the pool: kill children, remove temp folders. */
  private readonly onProcessExit = () => {
    for (const proc of this.procs) {
      try { proc.conn.child?.kill("SIGTERM"); } catch { /* gone */ }
      removeTree(proc.cwd);
    }
    this.home?.dispose();
  };
  /** Counters for tests and diagnostics. */
  readonly stats = { spawned: 0, sessionsNew: 0, sessionsLoaded: 0, sessionsForked: 0, replays: 0, reaped: 0 };

  constructor(options: PoolOptions = {}) {
    this.options = options;
    this.env = options.env ?? process.env;
    // The env setting cannot go below a minute; the option (tests, embedders) is taken as given.
    const fromEnv = envNumber(this.env, "MISTRAL_VIBE_IDLE_MS");
    this.idleMs = Math.max(options.idleMs ?? (fromEnv !== undefined ? Math.max(fromEnv, 60_000) : DEFAULT_IDLE_MS), 10);
    this.spareOn = options.spare ?? this.env.MISTRAL_VIBE_SPARE !== "0";
  }

  private log(event: string, data?: Record<string, unknown>): void {
    this.options.debug?.(event, data);
  }

  private stagedHome(): StagedHome {
    if (this.closed) throw new Error("The Mistral Vibe pool is closed.");
    if (!this.home) {
      process.once("exit", this.onProcessExit);
      this.home = stageHome({ sourceHome: this.options.sourceHome ?? resolveVibeHome(this.env), compactThresholds: this.options.compactThresholds?.() });
    }
    return this.home;
  }

  // ── processes ──────────────────────────────────────────────────────────────

  private spawnProc(): Proc {
    const command = this.options.command ?? findVibeAcp(this.env);
    if (!command) throw new Error("vibe-acp was not found. Install Mistral Vibe, put vibe-acp on PATH or ~/.local/bin, or set VIBE_ACP_BIN.");
    const home = this.stagedHome();
    const cwd = mkdtempSync(join(tmpdir(), "mistral-vibe-cwd-"));
    let proc!: Proc;
    const conn = new AcpConnection({
      command,
      args: this.options.args,
      cwd,
      env: vibeEnv(this.env, home),
      onUpdate: (sessionId, update) => this.onUpdate(sessionId, update),
      onRequest: (method, params) => this.onRequest(proc, method, params),
      onExit: (code, signal) => this.onExit(proc, code, signal),
    });
    const started = Date.now();
    this.stats.spawned++;
    // The bridge binds its port while vibe-acp starts; session/new needs both.
    const bridgePromise = Bridge.start({ escalateAfterMs: this.options.escalateAfterMs, pollWaitMs: this.options.pollWaitMs });
    const ready = (async () => {
      const bridge = await bridgePromise;
      proc.bridge = bridge;
      if (proc.dead) { await bridge.close(); throw new Error("The Mistral Vibe pool is closed."); }
      conn.start();
      await conn.initialize({ name: this.options.clientName ?? "pi", version: this.options.clientVersion ?? "mistral-vibe" });
      this.log("initialize", { ms: Date.now() - started, pid: conn.pid });
      // Account check once per process, in the background; never on a turn's critical path.
      conn.request("_auth/status", {}, { timeoutMs: 15_000 }).then((status: any) => {
        if (status && typeof status.authenticated === "boolean") proc.authenticated = status.authenticated;
      }, () => undefined);
    })();
    proc = { conn, bridge: undefined as unknown as Bridge, cwd, ready, dead: false };
    ready.catch(() => { proc.dead = true; });
    this.procs.add(proc);
    return proc;
  }

  private async killProc(proc: Proc): Promise<void> {
    proc.dead = true;
    this.procs.delete(proc);
    await Promise.allSettled([proc.conn.close(), proc.bridge?.close()]);
    removeTree(proc.cwd);
  }

  private onExit(proc: Proc, code: number | null, signal: string | null): void {
    proc.dead = true;
    this.log("exit", { code, signal });
    for (const worker of this.workers.values()) {
      if (worker.proc !== proc) continue;
      if (worker.prompt && !worker.prompt.done) {
        worker.prompt.done = true;
        worker.prompt.error = new Error(`vibe-acp exited (${signal ?? `code ${code}`})${proc.conn.stderrTail ? `: ${proc.conn.stderrTail.trim().split("\n").at(-1)}` : ""}`);
      }
      worker.wake?.();
    }
  }

  private async onRequest(proc: Proc, method: string, params: any): Promise<unknown> {
    if (method === "session/request_permission") {
      // Host tools run with the host's own approvals; anything else stays denied.
      const title: string | undefined = params?.toolCall?.title;
      const options: { optionId: string; kind?: string }[] = params?.options ?? [];
      const allow = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind?.startsWith("allow"));
      if (bridgeToolFromTitle(title) && allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
      return { outcome: { outcome: "cancelled" } };
    }
    void proc;
    return undefined;
  }

  // ── warm spare ─────────────────────────────────────────────────────────────

  /**
   * Make sure a warm spare exists: an initialized process, and with a model, a session already
   * created and configured. Safe to call often; it does nothing when the spare already matches.
   */
  prewarm(request: WarmRequest = {}): Promise<void> {
    if (this.closed) return Promise.resolve();
    const { key, ...wanted } = request;
    this.lastWarm = { ...this.lastWarm, ...wanted };
    const live = key ? this.workers.get(key) : undefined;
    if (live) void this.enqueue(key!, () => this.configure(live, wanted)).catch(() => undefined);
    if (this.warmTimer) { clearTimeout(this.warmTimer); this.warmTimer = undefined; }
    if (!this.warm) {
      this.warm = this.makeWarm(this.lastWarm).then((value) => {
        this.warmValue = value;
        return value;
      }, (error) => {
        this.log("warm.error", { message: String(error?.message ?? error) });
        this.warm = undefined;
        return undefined;
      });
      return this.warm.then(() => undefined);
    }
    // A spare exists: reconfigure its session if the model or thinking changed.
    return this.warm.then(async (value) => {
      if (!value || this.closed) return;
      if ("sessionId" in value) {
        if (this.lastWarm.tools && !value.proc.bridge.listedTools) value.proc.bridge.setTools(this.lastWarm.tools);
        await this.configure(value, this.lastWarm).catch(() => undefined);
      } else if (this.lastWarm.model) {
        this.warm = this.primeSession(value, this.lastWarm).then((worker) => (this.warmValue = worker), () => value);
        await this.warm;
      }
    });
  }

  private async makeWarm(request: WarmRequest): Promise<Worker | Proc> {
    const proc = this.spawnProc();
    await proc.ready;
    if (!request.model) return proc;
    return this.primeSession(proc, request);
  }

  private async primeSession(proc: Proc, request: WarmRequest): Promise<Worker> {
    if (request.tools) proc.bridge.setTools(request.tools);
    const worker = await this.newSession(proc);
    await this.configure(worker, request);
    this.log("warm.ready", { model: worker.applied.model, thinking: worker.applied.thinking });
    return worker;
  }

  private scheduleSpare(): void {
    if (!this.spareOn || this.closed || this.warm || this.warmTimer) return;
    this.warmTimer = setTimeout(() => {
      this.warmTimer = undefined;
      if (!this.warm && !this.closed) void this.prewarm();
    }, this.options.spareDelayMs ?? 1000);
    unref(this.warmTimer);
  }

  /** Take the spare (waiting for it if it is still starting), or start a process now. */
  private async takeWarm(): Promise<Worker | Proc> {
    const pending = this.warm;
    this.warm = undefined;
    this.warmValue = undefined;
    if (pending) {
      const value = await pending;
      if (value && !(("proc" in value ? value.proc : value) as Proc).dead) return value;
    }
    const proc = this.spawnProc();
    await proc.ready;
    return proc;
  }

  // ── sessions ───────────────────────────────────────────────────────────────

  private blankWorker(proc: Proc, sessionId: string, configOptions: AcpConfigOption[] | null | undefined): Worker {
    return {
      proc, sessionId, applied: {}, configOptions: configOptions ?? [], synced: [], undelivered: [], parks: new Map(), queue: [],
      announced: new Set(), buffered: [], usage: { input: 0, output: 0, cacheRead: 0 }, interrupted: false, compaction: false,
      lastUsed: Date.now(),
    };
  }

  private async newSession(proc: Proc): Promise<Worker> {
    const started = Date.now();
    proc.bridge.listedTools = undefined;
    const result = await proc.conn.request("session/new", { cwd: proc.cwd, mcpServers: [proc.bridge.descriptor] });
    this.stats.sessionsNew++;
    this.log("session.new", { ms: Date.now() - started });
    const worker = this.blankWorker(proc, result.sessionId, result.configOptions);
    readApplied(worker);
    return worker;
  }

  private async configure(worker: Worker, wanted: WarmRequest): Promise<void> {
    for (const [id, value] of [["model", wanted.model], ["thinking", wanted.thinking], ["mode", wanted.mode]] as const) {
      if (!value || worker.applied[id] === value) continue;
      const option = worker.configOptions.find((o) => o.id === id);
      if (!option) continue;
      if (option.options && !option.options.some((o) => o.value === value)) continue;
      const started = Date.now();
      const result = await worker.proc.conn.request("session/set_config_option", { sessionId: worker.sessionId, configId: id, value, type: "id" });
      const options = Array.isArray(result) ? result : result?.configOptions;
      if (Array.isArray(options)) worker.configOptions = options;
      worker.applied[id] = value;
      readApplied(worker);
      this.log("config", { id, value, ms: Date.now() - started });
    }
  }

  private async closeSession(worker: Worker): Promise<void> {
    if (worker.proc.dead || !worker.proc.conn.can("close")) return;
    await worker.proc.conn.request("session/close", { sessionId: worker.sessionId }, { timeoutMs: 5_000 }).catch(() => undefined);
  }

  /** A worker that is done serving its key: its process becomes the spare if there is room, else it exits. */
  private async recycle(worker: Worker): Promise<void> {
    worker.sink = undefined;
    if (worker.timer) clearTimeout(worker.timer);
    if (worker.key && this.workers.get(worker.key) === worker) this.workers.delete(worker.key);
    if (worker.proc.dead) { await this.killProc(worker.proc); return; }
    worker.proc.bridge.failAll("The conversation moved on; this call was cancelled.");
    if (worker.prompt && !worker.prompt.done) await this.cancelPrompt(worker);
    await this.closeSession(worker);
    if (this.spareOn && !this.warm && !this.closed) {
      const proc = worker.proc;
      this.warm = (this.lastWarm.model ? this.primeSession(proc, this.lastWarm) : Promise.resolve(proc)).then((v) => (this.warmValue = v), () => undefined);
    } else {
      await this.killProc(worker.proc);
    }
  }

  private bind(worker: Worker, key: string): void {
    worker.key = key;
    this.workers.set(key, worker);
    this.snapshots.delete(key);
  }

  private armReap(worker: Worker): void {
    if (worker.timer) clearTimeout(worker.timer);
    worker.lastUsed = Date.now();
    worker.timer = setTimeout(() => {
      if (worker.prompt && !worker.prompt.done) { this.armReap(worker); return; }
      void this.reap(worker);
    }, this.idleMs);
    unref(worker.timer);
  }

  private async reap(worker: Worker): Promise<void> {
    if (!worker.key || this.workers.get(worker.key) !== worker) return;
    this.workers.delete(worker.key);
    this.snapshots.set(worker.key, { sessionId: worker.sessionId, synced: worker.synced, undelivered: worker.undelivered, told: worker.told, applied: { ...worker.applied } });
    this.stats.reaped++;
    this.log("reap", { key: worker.key });
    await this.killProc(worker.proc);
    // With nothing left to serve, the spare goes too.
    if (this.workers.size === 0 && this.warm) {
      const warm = this.warm;
      this.warm = undefined;
      this.warmValue = undefined;
      const value = await warm;
      if (value) await this.killProc("proc" in value ? value.proc : value);
    }
  }

  /** Close one conversation (the host disposed of it). Its process is recycled as the spare. */
  async release(key: string): Promise<void> {
    this.snapshots.delete(key);
    const worker = this.workers.get(key);
    if (worker) await this.recycle(worker);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.warmTimer) clearTimeout(this.warmTimer);
    for (const worker of this.workers.values()) if (worker.timer) clearTimeout(worker.timer);
    this.workers.clear();
    this.snapshots.clear();
    this.warm = undefined;
    this.warmValue = undefined;
    await Promise.allSettled([...this.procs].map((proc) => this.killProc(proc)));
    this.home?.dispose();
    this.home = undefined;
    process.off("exit", this.onProcessExit);
  }

  /** Live process count (tests and status). */
  get processCount(): number {
    return [...this.procs].filter((p) => !p.dead).length;
  }

  hasWorker(key: string): boolean {
    return this.workers.has(key);
  }

  // ── updates ────────────────────────────────────────────────────────────────

  private findWorker(sessionId: string): Worker | undefined {
    for (const worker of this.workers.values()) if (worker.sessionId === sessionId) return worker;
    const warm = this.warmValue;
    if (warm && "sessionId" in warm && warm.sessionId === sessionId) return warm;
    return undefined;
  }

  private onUpdate(sessionId: string, update: AcpUpdate): void {
    const worker = this.findWorker(sessionId);
    if (!worker) return;
    const kind = update.sessionUpdate;
    if (kind === "usage_update") {
      const meta = (update.fieldMeta ?? update._meta) as Record<string, unknown> | null | undefined;
      if (meta) {
        const prompt = Number(meta.promptTokens);
        const completion = Number(meta.completionTokens);
        const cached = Number(meta.cachedTokens);
        if (Number.isFinite(prompt) || Number.isFinite(completion)) {
          worker.usage = {
            input: Number.isFinite(prompt) ? Math.max(0, prompt - (Number.isFinite(cached) ? cached : 0)) : worker.usage.input,
            output: Number.isFinite(completion) ? completion : worker.usage.output,
            cacheRead: Number.isFinite(cached) ? cached : worker.usage.cacheRead,
          };
        }
      }
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const meta = (update._meta ?? update.fieldMeta) as Record<string, unknown> | null | undefined;
      const title = typeof update.title === "string" ? update.title : "";
      if (meta?.checkpoint_kind === "compaction" || /^(compacting|compacted) conversation history|^compaction failed/i.test(title.trim())) {
        worker.compaction = true;
        worker.wake?.();
        return;
      }
      const id = update.toolCallId;
      if (id) {
        if (update.status === "completed" || update.status === "failed") worker.announced.delete(id);
        else if (bridgeToolFromTitle(title)) worker.announced.add(id);
      }
      if (title && !bridgeToolFromTitle(title)) worker.sink?.onStage?.("tool", title);
      return;
    }
    if (kind !== "agent_message_chunk" && kind !== "agent_thought_chunk") return;
    if (!worker.sink) {
      worker.buffered.push(update);
      return;
    }
    this.deliverUpdate(worker, update);
  }

  private deliverUpdate(worker: Worker, update: AcpUpdate): void {
    const chunk = typeof update.content?.text === "string" ? update.content.text : "";
    if (!chunk) return;
    if (update.sessionUpdate === "agent_message_chunk") worker.sink?.onText?.(chunk);
    else worker.sink?.onThinking?.(chunk);
  }

  // ── prompts and parks ──────────────────────────────────────────────────────

  private startPrompt(worker: Worker, blocks: AcpContent[]): void {
    const state: PromptState = { done: false };
    worker.prompt = state;
    worker.announced.clear();
    worker.buffered = [];
    worker.proc.conn.request<AcpPromptResult>("session/prompt", { sessionId: worker.sessionId, prompt: blocks }).then(
      (result) => { state.result = result; },
      (error) => { state.error = error instanceof Error ? error : new Error(String(error)); },
    ).finally(() => {
      state.done = true;
      worker.wake?.();
    });
  }

  private attachPark(worker: Worker, park: Park): boolean {
    if (!worker.prompt || worker.prompt.done) return false;
    worker.queue.push(park);
    worker.wake?.();
    return true;
  }

  private wait(worker: Worker, ms?: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      worker.wake = () => { if (timer) clearTimeout(timer); worker.wake = undefined; resolve(); };
      if (ms !== undefined) timer = setTimeout(() => worker.wake?.(), ms);
    });
  }

  private async cancelPrompt(worker: Worker): Promise<boolean> {
    worker.proc.bridge.failAll("Cancelled by the user.");
    worker.parks.clear();
    worker.queue = [];
    worker.buffered = [];
    if (!worker.prompt || worker.prompt.done) return true;
    worker.proc.conn.notify("session/cancel", { sessionId: worker.sessionId });
    const deadline = Date.now() + CANCEL_WAIT_MS;
    while (!worker.prompt.done && Date.now() < deadline && !worker.proc.dead) {
      await this.wait(worker, Math.max(1, deadline - Date.now()));
    }
    worker.interrupted = true;
    return worker.prompt.done;
  }

  /**
   * Wait until the prompt ends, the agent parks host tool calls, the host aborts, or Vibe compacts.
   * Sibling calls Vibe has announced but not yet sent are collected (bounded by `parkCollectMs`).
   */
  private async boundary(worker: Worker, signal: AbortSignal | undefined): Promise<"done" | "parked" | "aborted" | "compaction"> {
    const onAbort = () => worker.wake?.();
    signal?.addEventListener("abort", onAbort);
    try {
      for (;;) {
        if (signal?.aborted) return "aborted";
        if (worker.compaction) return "compaction";
        if (worker.queue.length > 0) {
          await new Promise((resolve) => setImmediate(resolve));
          const collectUntil = Date.now() + (this.options.parkCollectMs ?? 20);
          while (worker.announced.size > worker.parks.size + worker.queue.length && Date.now() < collectUntil && !worker.prompt?.done) {
            await this.wait(worker, Math.max(1, collectUntil - Date.now()));
            if (signal?.aborted) return "aborted";
          }
          return "parked";
        }
        if (!worker.prompt || worker.prompt.done) return "done";
        await this.wait(worker);
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  // ── turns ──────────────────────────────────────────────────────────────────

  /** Run one host call. Calls for the same key run one at a time. */
  turn(request: TurnRequest): Promise<TurnResult> {
    return this.enqueue(request.key, () => this.runTurn(request));
  }

  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    const tail = run.catch(() => undefined);
    this.chains.set(key, tail);
    void tail.then(() => { if (this.chains.get(key) === tail) this.chains.delete(key); });
    return run;
  }

  private async runTurn(request: TurnRequest): Promise<TurnResult> {
    if (this.closed) throw new Error("The Mistral Vibe pool is closed.");
    request.signal?.throwIfAborted();
    // The next spare is primed for what this conversation uses.
    this.lastWarm = { model: request.model, thinking: request.thinking, mode: request.mode, tools: request.tools };
    const messages = request.messages.filter((m) => !ignorable(m));
    const fps = messages.map(fingerprint);
    let worker = this.workers.get(request.key);
    let path = "live";
    let blocks: AcpContent[] | undefined;
    let deliveries: { park: Park; result: ToolResultMsg }[] = [];
    let steer: Msg[] = [];

    if (worker && worker.proc.dead) {
      this.workers.delete(request.key);
      await this.killProc(worker.proc);
      worker = undefined;
    }

    if (worker && isPrefix(worker.synced, fps)) {
      const tail = messages.slice(worker.synced.length);
      if (worker.prompt && !worker.prompt.done && worker.parks.size > 0) {
        for (const message of tail) {
          if (message.role === "toolResult" && worker.parks.has(message.toolCallId)) {
            deliveries.push({ park: worker.parks.get(message.toolCallId)!, result: message });
          }
        }
        if (deliveries.length > 0) {
          path = "resume";
          const lastDelivered = Math.max(...deliveries.map((d) => tail.indexOf(d.result)));
          steer = [...worker.undelivered, ...tail.filter((m, i) => (i > lastDelivered || m.role !== "toolResult") && !(m.role === "toolResult" && worker!.parks.has(m.toolCallId)))];
          worker.undelivered = [];
        } else {
          // The host moved on without answering Vibe's calls (Esc during a tool, retry): cancel, keep the session.
          await this.cancelPrompt(worker);
        }
      } else if (worker.prompt && !worker.prompt.done) {
        await this.cancelPrompt(worker);
      }
      if (path !== "resume") {
        worker.parks.clear();
        blocks = this.deltaBlocks(worker, [...worker.undelivered, ...tail], request);
        worker.undelivered = [];
      }
    } else {
      if (worker) {
        this.log("rebuild", { reason: "diverged", key: request.key });
        await this.recycle(worker);
      }
      ({ worker, blocks, path } = await this.rebuild(request, messages, fps));
    }

    const w = worker!;
    this.log("turn", { key: request.key, path, tools: request.tools.length, messages: messages.length });
    w.sink = request;
    request.onStage?.(path === "resume" ? "thinking" : "starting");
    if (w.timer) clearTimeout(w.timer);
    try {
      if (w.proc.authenticated === false) {
        throw new Error("Mistral Vibe is not signed in. Run `vibe` in a terminal and sign in, then try again.");
      }
      w.proc.bridge.setTools(request.tools);
      w.proc.bridge.onPark = (park) => this.attachPark(w, park);
      const usageBefore = { ...w.usage };

      if (path === "resume") {
        this.deliver(w, deliveries, steer, request);
      } else {
        await this.configure(w, { model: request.model, thinking: request.thinking, mode: request.mode });
        w.compaction = false;
        this.startPrompt(w, blocks!);
      }
      w.synced = fps;

      // Replay anything Vibe said while no host call was listening (after a STILL RUNNING escalation).
      for (const update of w.buffered.splice(0)) this.deliverUpdate(w, update);

      let outcome = await this.boundary(w, request.signal);
      while (outcome === "done" && w.undelivered.length > 0 && !request.signal?.aborted && !w.prompt?.error) {
        // Follow-up prompt in the same host call for steering that could not ride on a tool result.
        const builder = new PromptBuilder(w.proc.conn.supportsImages);
        builder.text("<user_message_sent_while_you_were_working>\n");
        renderDelta(builder, w.undelivered);
        builder.text("</user_message_sent_while_you_were_working>\n");
        w.undelivered = [];
        this.startPrompt(w, builder.blocks);
        outcome = await this.boundary(w, request.signal);
      }

      if (outcome === "aborted") {
        await this.cancelPrompt(w);
        throw abortError(request.signal);
      }
      if (outcome === "compaction") {
        await this.cancelPrompt(w);
        await this.recycle(w);
        throw new Error(COMPACTION_MESSAGE);
      }
      const usage = diff(w.usage, usageBefore);
      if (outcome === "parked") {
        const parks = w.queue.splice(0);
        for (const park of parks) w.parks.set(park.callId, park);
        return this.result(w, "parked", parks, "toolUse", usage, path);
      }
      const prompt = w.prompt!;
      if (prompt.error) throw prompt.error;
      const result = prompt.result!;
      if (result.usage && usage.input === 0 && usage.output === 0) {
        usage.input = Math.max(0, (result.usage.inputTokens ?? 0) - (result.usage.cachedReadTokens ?? 0));
        usage.output = result.usage.outputTokens ?? 0;
        usage.cacheRead = result.usage.cachedReadTokens ?? 0;
      }
      w.interrupted = result.stopReason === "cancelled";
      return this.result(w, "done", [], result.stopReason, usage, path);
    } catch (error) {
      w.sink = undefined;
      if (w.proc.dead || (w.prompt?.error && !w.prompt.result)) {
        // A broken process or a failed prompt leaves Vibe's history uncertain: start clean next time.
        this.workers.delete(request.key);
        this.snapshots.delete(request.key);
        await this.killProc(w.proc);
      } else {
        this.armReap(w);
      }
      throw error;
    }
  }

  private result(worker: Worker, kind: "done" | "parked", parks: Park[], stopReason: string, usage: Usage3, path: string): TurnResult {
    worker.sink = undefined;
    this.armReap(worker);
    return {
      kind, parks, stopReason, usage, path,
      commit: (assistantFingerprint) => { worker.synced = [...worker.synced, assistantFingerprint]; },
    };
  }

  private steerMode(): SteerMode {
    return this.options.steer ?? (this.env.MISTRAL_VIBE_STEER as SteerMode | undefined) ?? "inline";
  }

  /** Answer parked calls; steering rides on the last result (inline) or waits for a follow-up prompt. */
  private deliver(worker: Worker, deliveries: { park: Park; result: ToolResultMsg }[], steer: Msg[], request: TurnRequest): void {
    const images = worker.proc.conn.supportsImages;
    const note = this.toolChanges(worker, request.tools);
    const mode = this.steerMode();
    const steerContent: McpContent[] = [];
    if (mode !== "off" && (steer.some((m) => m.role !== "system" || hasText(m)) || note)) {
      if (mode === "inline") {
        if (note) steerContent.push({ type: "text", text: `\n\n${note}` });
        if (steer.length > 0) steerContent.push(...steeringContent(steer, images));
      } else {
        worker.undelivered = [...steer];
        if (note) steerContent.push({ type: "text", text: `\n\n${note}` });
      }
    }
    deliveries.forEach(({ park, result }, index) => {
      worker.parks.delete(park.callId);
      const content = resultContent(result);
      const answer: BridgeResult = {
        content: index === deliveries.length - 1 ? [...content, ...steerContent] : content,
        isError: Boolean(result.isError),
      };
      worker.proc.bridge.complete(park.callId, answer);
    });
    // Calls the host never answered must not hang Vibe.
    for (const park of worker.parks.values()) worker.proc.bridge.complete(park.callId, { content: [{ type: "text", text: "The host returned no result for this call." }], isError: true });
    worker.parks.clear();
  }

  /** Tell Vibe about tools that changed since it listed them, and remember what it now knows. */
  private toolChanges(worker: Worker, tools: readonly BridgeTool[]): string {
    if (!worker.told) {
      const listed = worker.proc.bridge.listedTools;
      worker.told = new Map((listed ?? tools).map((t) => [t.hostName, toolFingerprint(t)]));
      if (!listed) return "";
    }
    const current = new Map(tools.map((t) => [t.hostName, t]));
    const added = tools.filter((t) => worker.told!.get(t.hostName) !== toolFingerprint(t));
    const removed = [...worker.told.keys()].filter((name) => !current.has(name));
    worker.told = new Map(tools.map((t) => [t.hostName, toolFingerprint(t)]));
    return toolNote(added, removed);
  }

  private deltaBlocks(worker: Worker, tail: Msg[], request: TurnRequest): AcpContent[] {
    const builder = new PromptBuilder(worker.proc.conn.supportsImages);
    if (worker.interrupted) builder.text(INTERRUPTED_NOTE);
    worker.interrupted = false;
    const note = this.toolChanges(worker, request.tools);
    if (note) builder.text(note);
    renderDelta(builder, tail);
    if (builder.empty) builder.text("Continue.");
    return builder.blocks;
  }

  private async rebuild(request: TurnRequest, messages: Msg[], fps: string[]): Promise<{ worker: Worker; blocks: AcpContent[]; path: string }> {
    const warm = await this.takeWarm();
    this.scheduleSpare();
    const proc = "proc" in warm ? warm.proc : warm;
    try {
      return await this.rebuildOn(warm, proc, request, messages, fps);
    } catch (error) {
      await this.killProc(proc);
      throw error;
    }
  }

  private async rebuildOn(warm: Worker | Proc, proc: Proc, request: TurnRequest, messages: Msg[], fps: string[]): Promise<{ worker: Worker; blocks: AcpContent[]; path: string }> {
    const snapshot = this.snapshots.get(request.key);
    this.snapshots.delete(request.key);
    proc.bridge.setTools(request.tools);

    // 1. Same conversation after an idle reap: resume Vibe's saved session, no replay.
    if (snapshot && isPrefix(snapshot.synced, fps) && (proc.conn.can("resume") || proc.conn.can("load"))) {
      const worker = await this.reopen(warm, proc, snapshot.sessionId, "resume");
      if (worker) {
        worker.synced = snapshot.synced;
        worker.told = snapshot.told;
        worker.applied = { ...snapshot.applied, ...worker.applied };
        this.bind(worker, request.key);
        this.stats.sessionsLoaded++;
        return { worker, blocks: this.deltaBlocks(worker, [...snapshot.undelivered, ...messages.slice(snapshot.synced.length)], request), path: "loaded" };
      }
    }

    // 2. A branch of another conversation (fork, new session from an existing one): fork its Vibe session.
    if (proc.conn.can("fork")) {
      let best: { sessionId: string; synced: string[]; told?: Map<string, string>; applied: Worker["applied"] } | undefined;
      for (const candidate of [...this.workers.values(), ...this.snapshots.values()]) {
        const prompt = (candidate as Partial<Worker>).prompt;
        const busy = prompt !== undefined && !prompt.done;
        if (busy || candidate.synced.length < 2 || !isPrefix(candidate.synced, fps)) continue;
        if (!best || candidate.synced.length > best.synced.length) best = candidate;
      }
      if (best) {
        const worker = await this.reopen(warm, proc, best.sessionId, "fork");
        if (worker) {
          worker.synced = [...best.synced];
          worker.told = best.told ? new Map(best.told) : undefined;
          this.bind(worker, request.key);
          this.stats.sessionsForked++;
          return { worker, blocks: this.deltaBlocks(worker, messages.slice(best.synced.length), request), path: "forked" };
        }
      }
    }

    // 3. Replay on a warm session (pre-created and configured when possible).
    let worker: Worker;
    let path = "new";
    if ("sessionId" in warm && !warm.proc.dead) {
      worker = warm;
      path = "warm";
    } else {
      worker = await this.newSession(proc);
    }
    this.bind(worker, request.key);
    const lastAssistant = messages.findLastIndex((m) => m.role === "assistant");
    const history = messages.slice(0, lastAssistant + 1);
    const trailing = messages.slice(lastAssistant + 1);
    const builder = new PromptBuilder(proc.conn.supportsImages);
    if (history.some((m) => m.role !== "system")) this.stats.replays++;
    renderReplay(builder, history, request.systemPrompt, trailing);
    worker.told = undefined;
    const note = this.toolChanges(worker, request.tools);
    if (note) builder.text(note);
    if (builder.empty) builder.text("Continue.");
    return { worker, blocks: builder.blocks, path };
  }

  /** `session/resume` (or `load`) / `session/fork` on a warm process. Undefined when the agent refuses. */
  private async reopen(warm: Worker | Proc, proc: Proc, sessionId: string, how: "resume" | "fork"): Promise<Worker | undefined> {
    if ("sessionId" in warm) await this.closeSession(warm);
    const started = Date.now();
    const shell = this.blankWorker(proc, sessionId, []);
    proc.bridge.listedTools = undefined;
    try {
      let result: any;
      if (how === "fork") {
        result = await proc.conn.request("session/fork", { sessionId, cwd: proc.cwd, mcpServers: [proc.bridge.descriptor] });
        shell.sessionId = result?.sessionId ?? sessionId;
        if (!result?.sessionId) throw new Error("session/fork returned no session id");
      } else if (proc.conn.can("resume")) {
        result = await proc.conn.request("session/resume", { sessionId, cwd: proc.cwd, mcpServers: [proc.bridge.descriptor] });
      } else {
        result = await proc.conn.request("session/load", { sessionId, cwd: proc.cwd, mcpServers: [proc.bridge.descriptor] });
      }
      shell.configOptions = result?.configOptions ?? [];
      readApplied(shell);
      this.log(`session.${how}`, { ms: Date.now() - started });
      return shell;
    } catch (error) {
      this.log(`session.${how}.failed`, { message: String((error as Error)?.message ?? error) });
      return undefined;
    }
  }
}

function hasText(message: Msg): boolean {
  if (message.role !== "system") return true;
  const content = message.content;
  return typeof content === "string" ? content.trim().length > 0 : content.some((b) => b.text.trim().length > 0);
}

function readApplied(worker: Worker): void {
  for (const id of ["model", "thinking", "mode"] as const) {
    const value = worker.configOptions.find((o) => o.id === id)?.currentValue;
    if (typeof value === "string") worker.applied[id] = value;
  }
}

function diff(after: Usage3, before: Usage3): Usage3 {
  return {
    input: Math.max(0, after.input - before.input),
    output: Math.max(0, after.output - before.output),
    cacheRead: Math.max(0, after.cacheRead - before.cacheRead),
  };
}
