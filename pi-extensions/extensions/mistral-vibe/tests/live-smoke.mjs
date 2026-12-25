#!/usr/bin/env node
// Opt-in live smoke test and latency probe against the real vibe-acp.
//
//   MISTRAL_VIBE_LIVE=1 node tests/live-smoke.mjs [--model mistral-5-0-nano] [--thinking low]
//
// Three one-word prompts: a cold first turn, a prewarmed first turn, and a warm second turn.
// It never writes to ~/.vibe: top-level files are copied into a private temp source home (the core
// then stages its own home from that copy), the cwd is a temp folder, and both are removed at the
// end. Nothing secret is printed. Not part of test.sh.
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { core, host } from "./helpers.mjs";

if (process.env.MISTRAL_VIBE_LIVE !== "1") {
  console.log("Set MISTRAL_VIBE_LIVE=1 to run the live smoke test (it sends three tiny prompts).");
  process.exit(0);
}
const opt = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : fallback;
};
const modelId = opt("--model", "mistral-5-0-nano");
const thinking = opt("--thinking", "low");

const root = mkdtempSync(join(tmpdir(), "mistral-vibe-live-"));
const source = join(root, "vibe-source");
const cwd = join(root, "cwd");
mkdirSync(source, { mode: 0o700 });
mkdirSync(cwd);
const real = process.env.VIBE_HOME || join(homedir(), ".vibe");
for (const name of readdirSync(real)) {
  const from = join(real, name);
  if (statSync(from).isFile() && !name.endsWith(".lock")) copyFileSync(from, join(source, name));
}
process.chdir(cwd);
const env = { ...process.env, VIBE_HOME: source, MISTRAL_VIBE_CACHE_DIR: join(root, "cache") };

const info = core.knownModels(env).find((m) => m.id === modelId);
if (!info) {
  console.error(`Model ${modelId} is not in Vibe's model catalog cache.`);
  process.exit(1);
}
const model = core.toHostModel(info, "mistral-vibe");
const tokens = ({ input, output, cacheRead }) => ({ input, output, cacheRead });
const user = (content) => ({ role: "user", content, timestamp: Date.now() });

async function timedTurn(vibe, messages, key) {
  const started = performance.now();
  let first;
  let last;
  for await (const event of vibe.streamSimple(model, { messages }, { sessionId: key, reasoning: thinking })) {
    if (first === undefined && (event.type === "text_delta" || event.type === "thinking_delta")) first = performance.now() - started;
    last = event;
  }
  if (last?.type !== "done") throw new Error(`turn failed: ${last?.error?.errorMessage ?? last?.type}`);
  return { first: Math.round(first ?? NaN), total: Math.round(performance.now() - started), message: last.message };
}

const results = {};
const turns = [];
const debug = (event, data) => { if (event === "turn") turns.push(data?.path); };
try {
  // 1. Cold: no prewarm, no spare.
  {
    const vibe = core.createVibeCore(host, { env, spare: false, persistHints: false, debug });
    try {
      const t = await timedTurn(vibe, [user("Reply with exactly one word: ready")], "cold");
      results.cold = { firstTokenMs: t.first, totalMs: t.total, usage: tokens(t.message.usage) };
    } finally { await vibe.close(); }
  }
  // 2. Prewarmed first turn, then 3. a warm second turn on the same session.
  {
    const vibe = core.createVibeCore(host, { env, persistHints: false, debug });
    try {
      const warmStart = performance.now();
      await vibe.prewarm({ model, reasoning: thinking, key: "warm" });
      results.prewarmMs = Math.round(performance.now() - warmStart);
      const first = [user("Reply with exactly one word: ready")];
      const t1 = await timedTurn(vibe, first, "warm");
      results.warm = { firstTokenMs: t1.first, totalMs: t1.total, usage: tokens(t1.message.usage) };
      const t2 = await timedTurn(vibe, [...first, t1.message, user("Reply with exactly one word: again")], "warm");
      results.secondTurn = { firstTokenMs: t2.first, totalMs: t2.total, usage: tokens(t2.message.usage) };
      results.stats = vibe.pool.stats;
    } finally { await vibe.close(); }
  }
  results.paths = turns;
  results.model = modelId;
  results.thinking = core.resolveThinking(model, thinking);
  console.log(JSON.stringify(results, null, 2));
} finally {
  core.removeTree(root);
}
