#!/usr/bin/env node
// A fake vibe-acp for deterministic tests. Speaks ACP v1 over stdio, connects to the plugin's MCP
// bridge like Vibe does, and appends one JSON line per event to $FAKE_LOG.
//
// Prompt scripts (matched on the prompt's text):
//   USE_TOOL:<name>            call bridge tool <name> with {"n":1}; reply "tool-result:<text>"
//   USE_TOOLS:<a>,<b>          call several tools in parallel
//   CHAIN:<name>               call <name>, then call it again once (two parks in one prompt)
//   CALL_TOOL:<name>           call <name> through the bridge's call_tool meta tool
//   TOOL_WAIT:<name>           call <name>, then stream "." until cancelled
//   RETRY_TOOL:<name>          call <name>, drop the MCP request after 150 ms (a lost park), then call it again
//   SLOW                       stream "." every 30 ms until cancelled
//   COMPACT                    report a Vibe compaction and wait
//   REFUSE                     end with stopReason "refusal"
//   GATE                       exit with code 78, as direct mode's dispatch gate does (only when FAKE_DIRECT=1)
//   NATIVE:<tool>              Vibe 3.x native tool: announce it (`_meta.tool_name` <tool>), ask permission
//                              with only the call id, reply "native:<optionId|cancelled>"; never runs it
//   PERMIT:<name>              Vibe 3.x bridged call: announce `mcp_pi.<name>`, ask permission with only
//                              the call id, call the tool when allowed; reply "permit:<outcome>:<result>"
//   PERMIT_TITLE:<title>       ask permission for an unannounced call titled <title> ("+" is a space);
//                              reply "title:<outcome>"
//   SPOOF                      announce a call titled "mcp_pi.codemode" whose `_meta.tool_name` is "bash"
//                              and ask permission; reply "spoof:<outcome>"
//   SEARCH                     a Vibe-internal step ("Searching for relevant tools"), then a normal reply
//   anything else              thought + "reply <n>: <last line>"
// A tool result starting with STILL RUNNING is polled through bridge_poll_result, as Vibe does.
// Env: FAKE_LOG, FAKE_INIT_DELAY_MS, FAKE_NO_IMAGES=1, FAKE_SIGNED_OUT=1, FAKE_LIST_AT=prompt,
//      FAKE_CANCEL_DELAY_MS (acknowledge cancel late), FAKE_FAIL_NEW_AFTER=<n> (session/new fails after n),
//      FAKE_NOISE=1 (non-JSON lines and replies split across writes on stdout).
// Sessions persist under $VIBE_SESSION_LOGGING__SAVE_DIR (else $VIBE_HOME/fake-sessions), like Vibe's logs.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const log = (event, data = {}) => {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ pid: process.pid, event, ...data })}\n`);
};
const stateDir = process.env.VIBE_SESSION_LOGGING__SAVE_DIR || join(process.env.VIBE_HOME ?? "/tmp", "fake-sessions");
const send = (msg) => {
  const line = `${JSON.stringify(msg)}\n`;
  if (process.env.FAKE_NOISE !== "1") { process.stdout.write(line); return; }
  // Noise first, then the message in three writes: the client must frame lines, not chunks.
  process.stdout.write("not json at all\n\n");
  const a = Math.floor(line.length / 3);
  process.stdout.write(line.slice(0, a));
  process.stdout.write(line.slice(a, 2 * a));
  process.stdout.write(line.slice(2 * a));
};
const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
// Requests to the client (session/request_permission), answered through `pending`.
const pending = new Map();
let nextRequest = 1;
const ask = (method, params) => new Promise((resolve, reject) => {
  const id = `fake-${nextRequest++}`;
  pending.set(id, { resolve, reject });
  send({ jsonrpc: "2.0", id, method, params });
});
// Vibe 3.2.9's options for a tool approval (acp/utils.py ToolOption).
const PERMISSION_OPTIONS = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_always", name: "Allow for this session", kind: "allow_always" },
  { optionId: "reject_once", name: "Deny", kind: "reject_once" },
];
async function permission(s, toolCall) {
  const response = await ask("session/request_permission", { sessionId: s.id, toolCall, options: PERMISSION_OPTIONS });
  const outcome = response?.outcome?.outcome === "selected" ? response.outcome.optionId : (response?.outcome?.outcome ?? "none");
  log("permission", { session: s.id, toolCall, outcome });
  return outcome;
}
const sessions = new Map();
const models = { "fake-one": ["off", "low", "high"], "fake-two": ["low", "high", "max"] };
let promptCount = 0;

function configOptions(s) {
  return [
    { id: "model", currentValue: s.model, options: Object.keys(models).map((value) => ({ value, name: value.toUpperCase() })) },
    { id: "thinking", currentValue: s.thinking, options: models[s.model].map((value) => ({ value, name: value })) },
    { id: "mode", currentValue: s.mode, options: [{ value: "default" }, { value: "plan" }] },
  ];
}
function persist(s) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, `${s.id}.json`), JSON.stringify({ id: s.id, model: s.model, thinking: s.thinking, mode: s.mode, history: s.history }));
}
function restore(id) {
  const file = join(stateDir, `${id}.json`);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8"));
}

async function mcp(s, method, params) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of s.mcp.headers) headers[h.name] = h.value;
  if (s.mcp.session) headers["mcp-session-id"] = s.mcp.session;
  const res = await fetch(s.mcp.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }) });
  const sid = res.headers.get("mcp-session-id");
  if (sid) s.mcp.session = sid;
  if (res.status === 202) return undefined;
  const body = await res.json();
  if (body.error) throw new Error(body.error.message);
  return body.result;
}
async function connect(s, servers) {
  const server = (servers ?? []).find((x) => x.name === "pi");
  if (!server) return;
  s.mcp = { url: server.url, headers: server.headers ?? [] };
  await mcp(s, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
  if (process.env.FAKE_LIST_AT !== "prompt") await list(s);
}
async function list(s) {
  const result = await mcp(s, "tools/list", {});
  s.tools = result.tools.map((t) => t.name);
  log("listed", { session: s.id, tools: s.tools });
}

async function callTool(s, name, args, prompt) {
  const toolCallId = randomUUID();
  update(s.id, { sessionUpdate: "tool_call", toolCallId, title: `mcp_pi.${name}`, status: "pending" });
  let result = await mcp(s, "tools/call", { name, arguments: args });
  for (let i = 0; i < 20; i++) {
    const first = result.content.filter((c) => c.type === "text").map((c) => c.text).join("");
    const still = first.match(/^STILL RUNNING[\s\S]*?callId:? "?([0-9a-f-]{36})/);
    if (!still) break;
    log("stillRunning", { callId: still[1], text: first });
    update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[waiting]" } });
    result = await mcp(s, "tools/call", { name: "bridge_poll_result", arguments: { callId: still[1] } });
  }
  const text = result.content.filter((c) => c.type === "text").map((c) => c.text).join("");
  const images = result.content.filter((c) => c.type === "image").length;
  log("toolResult", { session: s.id, name, text, images, isError: Boolean(result.isError) });
  update(s.id, { sessionUpdate: "tool_call_update", toolCallId, status: result.isError ? "failed" : "completed" });
  s.history.push({ tool: name, text });
  if (prompt.cancelled) throw Object.assign(new Error("cancelled"), { cancelled: true });
  return text;
}

async function runPrompt(s, blocks, prompt) {
  const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
  const images = blocks.filter((b) => b.type === "image").length;
  promptCount++;
  log("prompt", { session: s.id, text, images, model: s.model, thinking: s.thinking, mode: s.mode });
  s.history.push({ user: text });
  if (process.env.FAKE_LIST_AT === "prompt" && s.mcp && !s.tools) await list(s);
  const usage = (n) => update(s.id, { sessionUpdate: "usage_update", used: 100 * n, size: 1000, fieldMeta: { promptTokens: 100 * n, completionTokens: 10 * n, cachedTokens: 40 * n } });
  if (text.includes("SLOW")) {
    while (!prompt.cancelled) {
      update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "." } });
      await new Promise((r) => setTimeout(r, 30));
    }
    return { stopReason: "cancelled" };
  }
  if (text.includes("GATE") && process.env.FAKE_DIRECT === "1") process.exit(78);
  if (text.includes("REFUSE")) return { stopReason: "refusal" };
  const native = text.match(/NATIVE:([\w.-]+)/);
  if (native) {
    const toolCallId = `effect-${randomUUID()}`;
    update(s.id, { sessionUpdate: "tool_call", toolCallId, title: `Reading /etc/${native[1]}`, kind: "read", status: "pending", _meta: { tool_name: native[1], effect_kind: "tool" } });
    const outcome = await permission(s, { toolCallId });
    update(s.id, { sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
    update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `native:${outcome}` } });
    return { stopReason: "end_turn" };
  }
  const permit = text.match(/PERMIT:([\w-]+)/);
  if (permit) {
    const toolCallId = `effect-${randomUUID()}`;
    update(s.id, { sessionUpdate: "tool_call", toolCallId, title: `mcp_pi.${permit[1]}`, kind: "other", status: "pending", _meta: { tool_name: `mcp_pi.${permit[1]}`, effect_kind: "tool" } });
    const outcome = await permission(s, { toolCallId });
    let result = "not-run";
    if (outcome.startsWith("allow")) {
      const r = await mcp(s, "tools/call", { name: permit[1], arguments: { n: 1 } });
      result = r.content.filter((c) => c.type === "text").map((c) => c.text).join("");
      log("toolResult", { session: s.id, name: permit[1], text: result, images: 0, isError: Boolean(r.isError) });
    }
    update(s.id, { sessionUpdate: "tool_call_update", toolCallId, status: outcome.startsWith("allow") ? "completed" : "failed" });
    update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `permit:${outcome}:${result}` } });
    return { stopReason: "end_turn" };
  }
  const titled = text.match(/PERMIT_TITLE:(\S+)/);
  if (titled) {
    const outcome = await permission(s, { toolCallId: `effect-${randomUUID()}`, title: titled[1].replaceAll("+", " ") });
    update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `title:${outcome}` } });
    return { stopReason: "end_turn" };
  }
  if (text.includes("SPOOF")) {
    const toolCallId = `effect-${randomUUID()}`;
    update(s.id, { sessionUpdate: "tool_call", toolCallId, title: "mcp_pi.codemode", status: "pending", _meta: { tool_name: "bash" } });
    const outcome = await permission(s, { toolCallId });
    update(s.id, { sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
    update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `spoof:${outcome}` } });
    return { stopReason: "end_turn" };
  }
  if (text.includes("SEARCH")) {
    update(s.id, { sessionUpdate: "tool_call", toolCallId: "search-1", title: "Searching for relevant tools", kind: "search", status: "in_progress" });
    await new Promise((r) => setTimeout(r, 20));
    update(s.id, { sessionUpdate: "tool_call_update", toolCallId: "search-1", status: "completed" });
    update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "searched" } });
    return { stopReason: "end_turn" };
  }
  if (text.includes("COMPACT")) {
    update(s.id, { sessionUpdate: "tool_call", toolCallId: "c1", title: "Compacting conversation history", status: "in_progress" });
    while (!prompt.cancelled) await new Promise((r) => setTimeout(r, 20));
    return { stopReason: "cancelled" };
  }
  try {
    const parallel = text.match(/USE_TOOLS:([\w,-]+)/);
    const single = text.match(/USE_TOOL:([\w-]+)/);
    const chain = text.match(/CHAIN:([\w-]+)/);
    const meta = text.match(/CALL_TOOL:([\w.-]+)/);
    const retry = text.match(/RETRY_TOOL:([\w-]+)/);
    const toolWait = text.match(/TOOL_WAIT:([\w-]+)/);
    if (toolWait) {
      await callTool(s, toolWait[1], { n: 1 }, prompt);
      while (!prompt.cancelled) {
        update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "." } });
        await new Promise((r) => setTimeout(r, 30));
      }
      return { stopReason: "cancelled" };
    } else if (retry) {
      const toolCallId = randomUUID();
      update(s.id, { sessionUpdate: "tool_call", toolCallId, title: `mcp_pi.${retry[1]}`, status: "pending" });
      const headers = { "content-type": "application/json" };
      for (const h of s.mcp.headers) headers[h.name] = h.value;
      try {
        await fetch(s.mcp.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: retry[1], arguments: { n: 1 } } }), signal: AbortSignal.timeout(150) });
      } catch { log("mcpTimeout", { session: s.id }); }
      update(s.id, { sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
      const second = await callTool(s, retry[1], { n: 2 }, prompt);
      update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `retried:${second}` } });
    } else if (meta) {
      const result = await callTool(s, "call_tool", { name: meta[1], arguments: { n: 5 } }, prompt);
      update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `meta-result:${result}` } });
    } else if (parallel) {
      const results = await Promise.all(parallel[1].split(",").map((name) => callTool(s, name, { n: 1 }, prompt)));
      update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `tool-results:${results.join("|")}` } });
    } else if (chain) {
      const first = await callTool(s, chain[1], { n: 1 }, prompt);
      const second = await callTool(s, chain[1], { n: 2 }, prompt);
      update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `chain:${first}|${second}` } });
    } else if (single) {
      const result = await callTool(s, single[1], { n: 1 }, prompt);
      update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `tool-result:${result}` } });
    } else {
      update(s.id, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking about it" } });
      const last = text.trim().split("\n").filter(Boolean).at(-1) ?? "";
      update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `reply ${promptCount}: ${last}` } });
    }
  } catch (error) {
    if (error.cancelled || prompt.cancelled) return { stopReason: "cancelled" };
    throw error;
  }
  usage(promptCount);
  persist(s);
  if (prompt.cancelled) return { stopReason: "cancelled" };
  return { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 40 } };
}

const handlers = {
  async initialize() {
    const delay = Number(process.env.FAKE_INIT_DELAY_MS ?? 0);
    if (delay) await new Promise((r) => setTimeout(r, delay));
    log("initialize", { env: { VIBE_HOME: process.env.VIBE_HOME, VIBE_DEFAULT_AGENT: process.env.VIBE_DEFAULT_AGENT, VIBE_AGENT_PATHS: process.env.VIBE_AGENT_PATHS, SAVE_DIR: process.env.VIBE_SESSION_LOGGING__SAVE_DIR, APPROVAL: process.env.VIBE_DEFAULT_APPROVAL_POLICY, AUTO_APPROVE: process.env.VIBE_ENABLE_AUTO_APPROVE, MINIMAL_HARNESS: process.env.VIBE_EXPERIMENTAL_MINIMAL_HARNESS_PROMPT, DIRECT: process.env.FAKE_DIRECT === "1" } });
    return {
      protocolVersion: 1,
      agentInfo: { name: "fake-vibe", version: "0.0.1" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: process.env.FAKE_NO_IMAGES !== "1", embeddedContext: true },
        sessionCapabilities: { fork: {}, resume: {}, close: {} },
      },
    };
  },
  async "_auth/status"() {
    log("auth");
    return { authenticated: process.env.FAKE_SIGNED_OUT !== "1" };
  },
  async "session/new"(p) {
    globalThis.__news = (globalThis.__news ?? 0) + 1;
    if (process.env.FAKE_FAIL_NEW_AFTER && globalThis.__news > Number(process.env.FAKE_FAIL_NEW_AFTER)) { log("sessionNewFailed"); throw new Error("session/new failed"); }
    const s = { id: randomUUID(), model: "fake-one", thinking: "high", mode: "default", history: [] };
    sessions.set(s.id, s);
    await connect(s, p.mcpServers);
    log("sessionNew", { session: s.id });
    persist(s);
    return { sessionId: s.id, configOptions: configOptions(s) };
  },
  async "session/resume"(p) { return reopen(p, "sessionResume"); },
  async "session/load"(p) { return reopen(p, "sessionLoad"); },
  async "session/fork"(p) {
    const old = sessions.get(p.sessionId) ?? restore(p.sessionId);
    if (!old) throw Object.assign(new Error("not found"), { code: -32002 });
    const s = { ...old, id: randomUUID(), history: [...old.history] };
    sessions.set(s.id, s);
    await connect(s, p.mcpServers);
    log("sessionFork", { from: p.sessionId, session: s.id, history: s.history.length });
    persist(s);
    return { sessionId: s.id, configOptions: configOptions(s) };
  },
  async "session/close"(p) { sessions.delete(p.sessionId); log("sessionClose", { session: p.sessionId }); return {}; },
  async "session/set_config_option"(p) {
    const s = sessions.get(p.sessionId);
    if (p.configId === "model") { s.model = p.value; if (!models[s.model].includes(s.thinking)) s.thinking = models[s.model][0]; }
    else s[p.configId] = p.value;
    log("config", { session: s.id, id: p.configId, value: p.value });
    return { configOptions: configOptions(s) };
  },
  async "session/prompt"(p) {
    const s = sessions.get(p.sessionId);
    if (s.current) log("overlap", { session: s.id });
    const prompt = { cancelled: false };
    s.current = prompt;
    try { return await runPrompt(s, p.prompt, prompt); } finally { s.current = undefined; }
  },
};

async function reopen(p, event) {
  const saved = sessions.get(p.sessionId) ?? restore(p.sessionId);
  if (!saved) throw Object.assign(new Error("session not found"), { code: -32002 });
  const s = { ...saved, history: [...saved.history] };
  sessions.set(s.id, s);
  await connect(s, p.mcpServers);
  log(event, { session: s.id, history: s.history.length });
  return { configOptions: configOptions(s) };
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === undefined && msg.id !== undefined && pending.has(msg.id)) {
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message)); else waiter.resolve(msg.result);
      continue;
    }
    if (msg.method === "session/cancel") {
      log("cancel", { session: msg.params.sessionId });
      const s = sessions.get(msg.params.sessionId);
      const delay = Number(process.env.FAKE_CANCEL_DELAY_MS ?? 0);
      if (s?.current) { const current = s.current; if (delay) setTimeout(() => { current.cancelled = true; }, delay); else current.cancelled = true; }
      continue;
    }
    if (msg.id === undefined) continue;
    const handler = handlers[msg.method];
    if (!handler) { send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `no ${msg.method}` } }); continue; }
    handler(msg.params ?? {}).then(
      (result) => send({ jsonrpc: "2.0", id: msg.id, result }),
      (error) => send({ jsonrpc: "2.0", id: msg.id, error: { code: error.code ?? -32603, message: error.message } }),
    );
  }
});
process.stdin.on("end", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
