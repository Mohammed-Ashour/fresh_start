/**
 * Loopback MCP server (Streamable HTTP, JSON responses) that exposes the host's tools to Vibe.
 *
 * A Vibe tool call becomes a "park": the bridge holds the HTTP request open and hands the call to
 * the session, which ends the host turn with a real host tool call. The next host turn answers the
 * park with the host's tool result, and Vibe continues the same prompt.
 *
 * The tool registry is mutable. Vibe lists the tools once per session and does not follow
 * `notifications/tools/list_changed`, so tools added later are reachable through the `call_tool`
 * meta tool (the session tells the model about them in its next message), and removed tools are
 * refused. No session rebuild is needed for a tool-set change.
 *
 * Vibe ends any MCP call after 60 s (enforced in its harness; a staged `tool_timeout_sec` does not
 * lift it, measured). A call still running after `escalateAfterMs` therefore returns "STILL
 * RUNNING" and the model fetches the result with `bridge_poll_result`.
 *
 * The HTTP framing and the park/poll design follow pi-vibe-acp's mcp-bridge.ts and
 * mcp-transport.ts (MIT, Juan Benjumea; see ../NOTICE), reduced to what this plugin uses.
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ToolDef } from "./types.ts";

export const BRIDGE_SERVER = "pi";
export const CALL_TOOL = "call_tool";
export const POLL_TOOL = "bridge_poll_result";
const RESERVED = new Set([CALL_TOOL, POLL_TOOL]);

/** How the model reaches a bridged tool: Vibe 3.2.9 runs every tool call through `run_typescript`. */
export function toolRef(name: string): string {
  return `tools.mcp_${BRIDGE_SERVER}.${name}`;
}
const TOKEN_HEADER = "x-pi-bridge-token";
const PATH = "/mcp";
const MAX_BODY = 8 * 1024 * 1024;
const MAX_RESULT_CHARS = 64_000;
const MAX_TOOLS = 128;
const PROTOCOLS = ["2024-11-05", "2025-03-26", "2025-06-18"];

export interface BridgeTool {
  /** MCP-safe name, also a valid identifier: Vibe 3.2.9 exposes it as `tools.mcp_pi.<name>` in run_typescript. */
  name: string;
  /** The host's tool name. */
  hostName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export interface BridgeResult { content: McpContent[]; isError: boolean }
export interface Park { callId: string; hostName: string; args: Record<string, unknown> }

export interface BridgeOptions {
  escalateAfterMs?: number;
  pollWaitMs?: number;
}

/** Host tools to bridge definitions: MCP-safe unique names, object-root schemas, sorted by name. */
export function projectTools(tools: readonly ToolDef[]): BridgeTool[] {
  const out: BridgeTool[] = [];
  const names = new Set<string>();
  const hosts = new Set<string>();
  for (const tool of tools) {
    if (out.length >= MAX_TOOLS) break;
    if (typeof tool?.name !== "string" || hosts.has(tool.name)) continue;
    let name = tool.name.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "tool";
    if (/^[0-9]/.test(name)) name = `t_${name}`.slice(0, 60);
    if (RESERVED.has(name) || names.has(name)) {
      let n = 2;
      while (RESERVED.has(`${name}_${n}`) || names.has(`${name}_${n}`)) n++;
      name = `${name}_${n}`;
    }
    names.add(name);
    hosts.add(tool.name);
    out.push({
      name,
      hostName: tool.name,
      description: (typeof tool.description === "string" && tool.description.trim()) ? tool.description.trim().slice(0, 1000) : `Host tool ${tool.name}`,
      inputSchema: objectSchema(tool.parameters),
    });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function objectSchema(value: unknown): Record<string, unknown> {
  let cloned: unknown;
  try { cloned = JSON.parse(JSON.stringify(value ?? {})); } catch { cloned = {}; }
  if (!cloned || typeof cloned !== "object" || Array.isArray(cloned)) return { type: "object", properties: {} };
  const schema = cloned as Record<string, unknown>;
  if (schema.type === "object") {
    return { ...schema, properties: schema.properties && typeof schema.properties === "object" ? schema.properties : {} };
  }
  return { type: "object", properties: {} };
}

export function toolFingerprint(tool: BridgeTool): string {
  // The name too: if a collision suffix moves to another host tool, Vibe's listed name must not keep
  // pointing at the old one.
  return JSON.stringify([tool.hostName, tool.name, tool.description, tool.inputSchema]);
}

/** Verbs Vibe puts before a tool name in titles and status lines ("Run mcp_pi.x", "Waiting for approval to run mcp_pi.x"). */
const TITLE_VERB = /^(?:waiting for approval to run|approve|running|run|ran|calling|call)\s+/i;

/** The bridge tool a Vibe tool-call title names (`mcp_pi.<tool>` or `pi_<tool>`, optionally after a verb), if any. */
export function bridgeToolFromTitle(title: string | undefined): string | undefined {
  const value = title?.trim().replace(TITLE_VERB, "");
  if (!value) return undefined;
  for (const prefix of [`mcp_${BRIDGE_SERVER}.`, `${BRIDGE_SERVER}_`]) {
    if (value.startsWith(prefix)) return value.slice(prefix.length).split(/\s/)[0] || undefined;
  }
  return undefined;
}

/** What Vibe tells us about one tool call, from `tool_call` updates and `session/request_permission`. */
export interface ToolCallInfo {
  title?: string;
  /** Vibe's structured tool name (`_meta.tool_name`, e.g. `mcp_pi.call_tool` or `read_file`). */
  toolName?: string;
}

/** The structured tool name in an ACP tool call's `_meta` (Vibe 3.x sets `tool_name`). */
export function metaToolName(call: { _meta?: unknown; fieldMeta?: unknown } | undefined): string | undefined {
  for (const meta of [call?._meta, call?.fieldMeta]) {
    if (meta && typeof meta === "object") {
      const name = (meta as Record<string, unknown>).tool_name;
      if (typeof name === "string" && name.trim()) return name.trim();
    }
  }
  return undefined;
}

/**
 * The bridge tool a Vibe tool call is, or undefined for anything else (Vibe's own tools).
 * The structured name decides when present, so a native tool cannot pass on its title alone.
 */
export function bridgeToolOf(info: ToolCallInfo | undefined): string | undefined {
  if (!info) return undefined;
  if (info.toolName) return bridgeToolFromTitle(info.toolName);
  return bridgeToolFromTitle(info.title);
}

function truncate(text: string): string {
  if (text.length <= MAX_RESULT_CHARS) return text;
  const head = Math.floor(MAX_RESULT_CHARS * 0.7);
  const tail = MAX_RESULT_CHARS - head - 80;
  return `${text.slice(0, head)}\n\n[bridge result truncated: ${text.length - MAX_RESULT_CHARS} chars dropped]\n\n${text.slice(-tail)}`;
}

function text(value: string, isError = false): BridgeResult {
  return { content: [{ type: "text", text: value }], isError };
}

function limit(result: BridgeResult): BridgeResult {
  return { ...result, content: result.content.map((c) => (c.type === "text" ? { type: "text", text: truncate(c.text) } : c)) };
}

interface Escalation { hostName: string; result?: BridgeResult; wake?: () => void }

export class Bridge {
  readonly descriptor: { name: string; type: "http"; url: string; headers: { name: string; value: string }[] };
  direct = false;
  /** The tools returned by the most recent `tools/list`: what Vibe can call directly. Reset per session. */
  listedTools: readonly BridgeTool[] | undefined;
  /** Receives each call; returns false when no session is accepting calls. */
  onPark: ((park: Park) => boolean) | undefined;
  /** Called on every tools/list (tests and diagnostics). */
  onList: ((names: readonly string[]) => void) | undefined;
  private registry: BridgeTool[] = [];
  private readonly parks = new Map<string, (result: BridgeResult) => void>();
  private readonly escalations = new Map<string, Escalation>();
  private readonly server: Server;
  private readonly token: string;
  private readonly escalateAfterMs: number;
  private readonly pollWaitMs: number;
  private closing = false;

  private constructor(server: Server, port: number, token: string, options: BridgeOptions) {
    this.server = server;
    this.token = token;
    this.escalateAfterMs = options.escalateAfterMs ?? 45_000;
    this.pollWaitMs = options.pollWaitMs ?? 45_000;
    this.descriptor = { name: BRIDGE_SERVER, type: "http", url: `http://127.0.0.1:${port}${PATH}`, headers: [{ name: TOKEN_HEADER, value: token }] };
  }

  static async start(options: BridgeOptions = {}): Promise<Bridge> {
    const token = randomBytes(24).toString("hex");
    let bridge: Bridge | undefined;
    const server = createServer((req, res) => { void bridge?.handle(req, res); });
    // Parked calls hold their request open; Node's default 300 s request timeout must not cut them.
    server.requestTimeout = 0;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("MCP bridge did not bind a TCP port");
    }
    server.unref();
    bridge = new Bridge(server, address.port, token, options);
    return bridge;
  }

  get tools(): readonly BridgeTool[] {
    return this.registry;
  }

  setTools(tools: readonly BridgeTool[]): void {
    this.registry = [...tools];
  }

  get pendingCount(): number {
    return this.parks.size;
  }

  /** Answer a parked call. A call that already returned STILL RUNNING gets its result stored for the poll. */
  complete(callId: string, result: BridgeResult): boolean {
    const resolve = this.parks.get(callId);
    if (!resolve) return false;
    this.parks.delete(callId);
    resolve(limit(result));
    return true;
  }

  failAll(message: string): void {
    for (const callId of [...this.parks.keys()]) this.complete(callId, text(message, true));
  }

  async close(): Promise<void> {
    this.closing = true;
    this.onPark = undefined;
    this.failAll("The host tool bridge closed.");
    for (const record of this.escalations.values()) record.wake?.();
    this.escalations.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  /** Whether the bridge currently offers a tool of this name (a host tool or one of its meta tools). */
  offers(name: string): boolean {
    return this.advertised().some((tool) => tool.name === name);
  }

  private advertised(): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
    const secs = Math.round(this.escalateAfterMs / 1000);
    return [
      ...this.registry.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
      {
        name: CALL_TOOL,
        description: "Call a host tool by name. Use this only for tools you were told were added after the conversation started; call every other tool directly.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "The tool's name, as given in the message that announced it." },
            arguments: { type: "object", description: "The tool's arguments, matching its schema." },
          },
          required: ["name"],
        },
      },
      {
        name: POLL_TOOL,
        description: `Wait for the result of a host tool call that returned STILL RUNNING (host tools that run longer than ${secs}s). Keep polling until it returns the result.`,
        inputSchema: { type: "object", properties: { callId: { type: "string", description: "The callId from the STILL RUNNING message." } }, required: ["callId"] },
      },
    ];
  }

  private async callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<BridgeResult> {
    if (name === POLL_TOOL) return this.poll(typeof args.callId === "string" ? args.callId : "", signal);
    let tool: BridgeTool | undefined;
    let callArgs = args;
    if (name === CALL_TOOL) {
      const wanted = typeof args.name === "string" ? args.name.replace(/^(tools\.)?(mcp_pi\.|pi_)/, "") : "";
      if (this.direct) tool = this.registry.find(t => t.hostName === args.name || t.name === args.name);
      tool ??= this.registry.find((t) => t.hostName === wanted || t.name === wanted);
      const inner = args.arguments;
      callArgs = inner && typeof inner === "object" && !Array.isArray(inner) ? (inner as Record<string, unknown>) : {};
      if (!tool) return text(`Unknown or removed tool: ${wanted || "(no name)"}. Available: ${this.registry.map((t) => t.hostName).join(", ")}`, true);
    } else {
      tool = this.registry.find((t) => t.name === name);
      if (!tool) return text(`The tool ${name} is no longer available in this conversation.`, true);
    }
    const handler = this.onPark;
    if (!handler) return text("The host is not accepting tool calls right now; the call was not run.", true);
    const callId = randomUUID();
    const hostName = tool.hostName;
    return new Promise<BridgeResult>((resolve) => {
      let escalated = false;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (settled || escalated) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.parks.delete(callId);
        resolve(text("The MCP call was closed.", true));
      };
      this.parks.set(callId, (result) => {
        settled = true;
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (escalated) {
          const record = this.escalations.get(callId);
          if (record) { record.result = result; record.wake?.(); }
        } else {
          resolve(result);
        }
      });
      let accepted = false;
      try { accepted = handler({ callId, hostName, args: callArgs }); } catch { accepted = false; }
      if (!accepted) {
        this.parks.delete(callId);
        resolve(text("The host turn is not accepting tool calls; the call was not run.", true));
        return;
      }
      if (settled) return;
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
      if (this.escalateAfterMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          escalated = true;
          signal.removeEventListener("abort", onAbort);
          this.escalations.set(callId, { hostName });
          resolve(text(
            `STILL RUNNING: the host tool "${hostName}" is still running.\n` +
            `Call ${this.direct ? POLL_TOOL : toolRef(POLL_TOOL)}({ callId: "${callId}" })${this.direct ? "" : " inside run_typescript"} to wait for its result. Keep polling until it finishes; do not end your turn or start unrelated work meanwhile.`,
          ));
        }, this.escalateAfterMs);
        (timer as { unref?: () => void }).unref?.();
      }
    });
  }

  private async poll(callId: string, signal: AbortSignal): Promise<BridgeResult> {
    const record = this.escalations.get(callId);
    if (!record) return text(`No running host call "${callId}". It finished already or the callId is wrong.`, true);
    if (record.wake) return text(`A poll for ${callId} is already waiting.`, true);
    if (!record.result) {
      await new Promise<void>((resolve) => {
        const wake = () => { clearTimeout(timer); signal.removeEventListener("abort", wake); resolve(); };
        const timer = setTimeout(wake, this.pollWaitMs);
        (timer as { unref?: () => void }).unref?.();
        record.wake = wake;
        signal.addEventListener("abort", wake, { once: true });
      });
      record.wake = undefined;
    }
    if (!record.result) return text(`STILL RUNNING: host tool "${record.hostName}" (callId ${callId}) has not finished. Poll again.`);
    this.escalations.delete(callId);
    return record.result;
  }

  private authorized(req: IncomingMessage): boolean {
    const host = String(req.headers.host ?? "127.0.0.1").toLowerCase();
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return false;
    const supplied = Buffer.from(String(req.headers[TOKEN_HEADER] ?? ""));
    const expected = Buffer.from(this.token);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (this.closing) { res.writeHead(503).end(); return; }
      if (new URL(req.url ?? "/", "http://127.0.0.1").pathname !== PATH) { res.writeHead(404).end(); return; }
      if (!this.authorized(req)) { res.writeHead(401).end(); return; }
      if (req.method === "DELETE") { res.writeHead(200).end(); return; }
      if (req.method !== "POST") { res.writeHead(405, { Allow: "POST, DELETE" }).end(); return; }
      const body = await readBody(req);
      if (body === undefined) { json(res, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "invalid JSON body" } }); return; }
      const messages = (Array.isArray(body) ? body : [body]).slice(0, 32);
      const abort = new AbortController();
      res.once("close", () => { if (!res.writableEnded) abort.abort(); });
      const replies: unknown[] = [];
      let sessionHeader: string | undefined;
      for (const message of messages) {
        if (!message || typeof message !== "object" || typeof message.method !== "string") continue;
        if (message.method === "initialize") sessionHeader = randomBytes(12).toString("hex");
        const reply = await this.dispatch(message, abort.signal);
        if (reply) replies.push(reply);
      }
      if (res.destroyed) return;
      const headers: Record<string, string> = sessionHeader ? { "mcp-session-id": sessionHeader } : {};
      if (replies.length === 0) { res.writeHead(202, headers).end(); return; }
      json(res, replies.length === 1 ? replies[0] : replies, headers);
    } catch (error) {
      if (!res.headersSent) json(res, { jsonrpc: "2.0", id: null, error: { code: -32603, message: error instanceof Error ? error.message : "bridge error" } }, {}, 500);
      else res.end();
    }
  }

  private async dispatch(message: { id?: unknown; method: string; params?: any }, signal: AbortSignal): Promise<unknown> {
    const id = message.id;
    if (id === undefined || id === null) return undefined; // notification
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    switch (message.method) {
      case "initialize": {
        const requested = message.params?.protocolVersion;
        return ok({
          protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS.at(-1),
          capabilities: { tools: {} },
          serverInfo: { name: "mistral-vibe-bridge", version: "1" },
        });
      }
      case "ping":
        return ok({});
      case "tools/list": {
        const tools = this.advertised();
        this.listedTools = [...this.registry];
        this.onList?.(tools.map((t) => t.name));
        return ok({ tools });
      }
      case "tools/call": {
        const name = message.params?.name;
        if (typeof name !== "string" || !name) return { jsonrpc: "2.0", id, error: { code: -32602, message: "tools/call needs a tool name" } };
        const args = message.params?.arguments;
        const result = await this.callTool(name, args && typeof args === "object" && !Array.isArray(args) ? args : {}, signal);
        return ok({ content: result.content, ...(result.isError ? { isError: true } : {}) });
      }
      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${message.method}` } };
    }
  }
}

function json(res: ServerResponse, body: unknown, headers: Record<string, string> = {}, status = 200): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (value: unknown) => { if (!done) { done = true; resolve(value); } };
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY) { finish(undefined); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return finish(undefined);
      try { finish(JSON.parse(raw)); } catch { finish(undefined); }
    });
    req.on("error", () => finish(undefined));
  });
}
