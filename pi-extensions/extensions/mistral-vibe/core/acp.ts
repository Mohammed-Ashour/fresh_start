/**
 * Minimal ACP (Agent Client Protocol, v1) client over newline-delimited JSON-RPC on a child's stdio.
 *
 * Only what the plugin speaks: initialize, session/new|load|fork|close|prompt|cancel,
 * session/set_config_option, Vibe's `_auth/status`, `session/update` notifications and the
 * agent's `session/request_permission` requests. No dependency on the ACP SDK.
 */

import { spawn, type ChildProcess } from "node:child_process";

export interface AcpContentText { type: "text"; text: string }
export interface AcpContentImage { type: "image"; mimeType: string; data: string }
export type AcpContent = AcpContentText | AcpContentImage;

export interface AcpConfigOption {
  id: string;
  currentValue?: string | boolean | null;
  options?: { value: string; name?: string; description?: string | null }[];
}

export interface AcpUpdate {
  sessionUpdate: string;
  content?: { type?: string; text?: string } | null;
  toolCallId?: string;
  title?: string;
  status?: string;
  used?: number;
  size?: number;
  _meta?: Record<string, unknown> | null;
  fieldMeta?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface AcpInit {
  protocolVersion?: number;
  agentInfo?: { name?: string; version?: string };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean };
    sessionCapabilities?: Record<string, unknown>;
  };
  authMethods?: unknown[];
}

export interface AcpSessionResult {
  sessionId?: string;
  configOptions?: AcpConfigOption[] | null;
  modes?: { currentModeId?: string; availableModes?: { id: string }[] } | null;
}

export interface AcpPromptResult {
  stopReason: string;
  usage?: { inputTokens?: number; outputTokens?: number; cachedReadTokens?: number; totalTokens?: number } | null;
}

export class AcpError extends Error {
  readonly code: number | undefined;
  readonly data: unknown;
  constructor(message: string, code?: number, data?: unknown) {
    super(message);
    this.name = "AcpError";
    this.code = code;
    this.data = data;
  }
}

export class AcpClosedError extends Error {
  /** The process's exit code, when it exited with one. */
  code: number | null;
  constructor(message = "vibe-acp exited", code: number | null = null) {
    super(message);
    this.name = "AcpClosedError";
    this.code = code;
  }
}

export interface AcpConnectionOptions {
  command: string;
  args?: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Called for every `session/update`, with the session it belongs to. */
  onUpdate?: (sessionId: string, update: AcpUpdate) => void;
  /** Answers agent-to-client requests. Unknown methods get "method not found". */
  onRequest?: (method: string, params: any) => Promise<unknown> | unknown;
  onExit?: (code: number | null, signal: string | null, stderrTail: string) => void;
}

interface Pending { resolve: (value: any) => void; reject: (error: Error) => void; cleanup: () => void }

const STDERR_TAIL = 4000;

export class AcpConnection {
  readonly options: AcpConnectionOptions;
  child: ChildProcess | undefined;
  init: AcpInit | undefined;
  exited = false;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private parts: string[] = [];
  private stderr = "";
  private exitPromise: Promise<void> | undefined;

  constructor(options: AcpConnectionOptions) {
    this.options = options;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get stderrTail(): string {
    return this.stderr;
  }

  start(): void {
    // Closed before it started (the pool shut down while the bridge was binding): never spawn.
    if (this.child || this.exited) return;
    const child = spawn(this.options.command, [...(this.options.args ?? [])], {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => this.onData(chunk));
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-STDERR_TAIL);
    });
    child.stdin!.on("error", () => undefined);
    this.exitPromise = new Promise((resolve) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.exited) return;
        this.exited = true;
        const error = new AcpClosedError(
          `vibe-acp exited (${signal ?? `code ${code}`})${this.stderr ? `: ${lastLine(this.stderr)}` : ""}`,
          code,
        );
        for (const [id, entry] of this.pending) {
          this.pending.delete(id);
          entry.cleanup();
          entry.reject(error);
        }
        this.options.onExit?.(code, signal, this.stderr);
        resolve();
      };
      // "close" fires after stdout has drained, so a reply still in the pipe is not lost. A grandchild
      // holding the pipe open must not keep us waiting forever, hence the fallback after "exit".
      child.on("close", finish);
      child.on("exit", (code, signal) => {
        const fallback = setTimeout(() => finish(code, signal), 1000);
        (fallback as { unref?: () => void }).unref?.();
      });
      child.on("error", (error) => {
        this.stderr = (this.stderr + String(error.message)).slice(-STDERR_TAIL);
        finish(null, null);
      });
    });
  }

  /** Send a request; rejects on JSON-RPC error, process exit, abort or timeout. */
  request<T = any>(method: string, params: unknown, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    if (this.exited || !this.child) return Promise.reject(new AcpClosedError());
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        this.pending.delete(id);
        cleanup();
        reject(abortError(options.signal));
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      if (options.signal?.aborted) {
        reject(abortError(options.signal));
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          cleanup();
          reject(new AcpError(`${method} timed out after ${options.timeoutMs} ms`));
        }, options.timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }
      this.pending.set(id, { resolve, reject, cleanup });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.exited || !this.child) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  async initialize(clientInfo: { name: string; version: string }, signal?: AbortSignal, timeoutMs?: number): Promise<AcpInit> {
    this.init = await this.request<AcpInit>("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { ...clientInfo, title: "Pi" },
    }, { signal, ...(timeoutMs ? { timeoutMs } : {}) });
    return this.init;
  }

  /** Capability check for `session/<name>` in `sessionCapabilities` (fork, close, resume, ...). */
  can(name: string): boolean {
    if (name === "load") return this.init?.agentCapabilities?.loadSession === true;
    const caps = this.init?.agentCapabilities?.sessionCapabilities;
    return Boolean(caps && typeof caps === "object" && name in caps && (caps as Record<string, unknown>)[name] !== false);
  }

  get supportsImages(): boolean {
    return this.init?.agentCapabilities?.promptCapabilities?.image === true;
  }

  /** Terminate the process: SIGTERM, then SIGKILL after `graceMs`. Idempotent. */
  async close(graceMs = 1500): Promise<void> {
    const child = this.child;
    if (!child) { this.exited = true; return; }
    if (this.exited) return;
    try { child.stdin?.end(); } catch { /* already closed */ }
    child.kill("SIGTERM");
    const timer = setTimeout(() => { if (!this.exited) child.kill("SIGKILL"); }, graceMs);
    (timer as { unref?: () => void }).unref?.();
    await this.exitPromise;
    clearTimeout(timer);
  }

  private write(message: unknown): void {
    try {
      this.child?.stdin?.write(`${JSON.stringify(message)}\n`);
    } catch {
      // The exit handler rejects pending requests.
    }
  }

  private onData(chunk: string): void {
    // Linear framing: a long line arriving in many chunks is scanned once, not once per chunk.
    let newline = chunk.indexOf("\n");
    if (newline < 0) {
      this.parts.push(chunk);
      return;
    }
    let start = 0;
    while (newline >= 0) {
      const head = chunk.slice(start, newline);
      const raw = this.parts.length > 0 ? this.parts.join("") + head : head;
      this.parts = [];
      start = newline + 1;
      newline = chunk.indexOf("\n", start);
      const line = raw.trim();
      if (!line) continue;
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      this.dispatch(message);
    }
    if (start < chunk.length) this.parts.push(chunk.slice(start));
  }

  private dispatch(message: any): void {
    if (message && message.method === undefined && message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      entry.cleanup();
      if (message.error) {
        const error = message.error as { message?: string; code?: number; data?: unknown };
        entry.reject(new AcpError(describeError(error), error.code, error.data));
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    if (message?.method === "session/update") {
      const params = message.params ?? {};
      if (params.update) this.options.onUpdate?.(String(params.sessionId ?? ""), params.update as AcpUpdate);
      return;
    }
    if (typeof message?.method === "string" && message.id !== undefined) {
      void this.answer(message.id, message.method, message.params);
    }
  }

  private async answer(id: unknown, method: string, params: unknown): Promise<void> {
    try {
      const handler = this.options.onRequest;
      if (!handler) throw new AcpError(`method not found: ${method}`, -32601);
      const result = await handler(method, params);
      if (result === undefined) throw new AcpError(`method not found: ${method}`, -32601);
      this.write({ jsonrpc: "2.0", id, result });
    } catch (error) {
      const code = error instanceof AcpError && error.code !== undefined ? error.code : -32603;
      this.write({ jsonrpc: "2.0", id, error: { code, message: error instanceof Error ? error.message : String(error) } });
    }
  }
}

function describeError(error: { message?: string; data?: unknown }): string {
  const base = error.message ?? "ACP error";
  if (error.data === undefined || error.data === null) return base;
  const detail = typeof error.data === "string" ? error.data : JSON.stringify(error.data);
  return detail && detail !== "{}" ? `${base}: ${detail.slice(0, 500)}` : base;
}

function lastLine(text: string): string {
  const lines = text.trim().split("\n").filter(Boolean);
  return (lines.at(-1) ?? "").slice(0, 300);
}

export function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const error = new Error("Request was aborted");
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
