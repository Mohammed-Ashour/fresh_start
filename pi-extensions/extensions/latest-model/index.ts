/**
 * Latest model: keeps the model you picked on the newest version of its own
 * family. Checks at session start and on the first prompt after compaction,
 * when the prompt cache is cold anyway. Same provider only, undated ids only,
 * and the newer model must accept at least the current model's inputs.
 * Standing rule: never switches to Sonnet 5.5, whatever the spelling.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

interface Candidate { provider: string; id: string; name?: string; type?: string; input: string[] }

/** Same parsing as mini-agents/models.ts: the first number run is the version, the rest is the family. */
export function parseVersion(id: string): { family: string; version: number[]; dated: boolean } {
  const base = id.slice(id.lastIndexOf("/") + 1).replace(/^(?:[a-z]+\.)+(?=[a-z])/i, "");
  let undated = base;
  for (let prev = ""; prev !== undated;) {
    prev = undated;
    undated = undated
      .replace(/[-_]v\d+(?::\d+)?$/i, "")
      .replace(/[-_@](?:\d{8}|\d{4}-\d{2}-\d{2}|\d{2}-\d{2}|\d{4})$/, "");
  }
  const re = /\d+(?:[.-]\d{1,2}(?!\d|[bkmt](?![a-z])))*/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(undated))) {
    const after = undated.slice(match.index + match[0].length);
    if (!/^[bkmt](?![a-z])/i.test(after)) break;
  }
  const dated = undated !== base;
  if (!match) return { family: undated, version: [], dated };
  return {
    family: undated.slice(0, match.index) + "#" + undated.slice(match.index + match[0].length),
    version: match[0].split(/[.-]/).map(Number),
    dated,
  };
}

export function compareVersion(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Sonnet 5.5 in any spelling: letters and digits only, so `sonnet_5.5` and `Sonnet5.5` match too. */
export const isBlocked = (m: Candidate): boolean =>
  [m.id, m.name ?? ""].some((s) => s.toLowerCase().replace(/[^a-z0-9]/g, "").includes("sonnet55"));

/**
 * The newest undated model of the current model's family on the same provider,
 * if it is newer than the current one. `gpt-6.2-sol` → `gpt-6.3-sol`, never
 * → `gpt-6.3-astra`.
 */
export function newerVersion<T extends Candidate>(current: T, models: T[]): T | undefined {
  const v = parseVersion(current.id);
  if (!v.version.length) return undefined;
  let best: T | undefined;
  let bestVersion = v.version;
  for (const m of models) {
    if (m.provider !== current.provider || (m.type !== undefined && m.type !== "chat")) continue;
    if (!current.input.every((i) => m.input.includes(i)) || isBlocked(m)) continue;
    const mv = parseVersion(m.id);
    if (mv.family !== v.family || mv.dated || compareVersion(mv.version, bestVersion) <= 0) continue;
    best = m;
    bestVersion = mv.version;
  }
  return best;
}

export default function latestModel(pi: ExtensionAPI): void {
  let compacted = false;

  async function upgrade(ctx: ExtensionContext): Promise<void> {
    if (!ctx.isIdle() || !ctx.model) return;
    const current = ctx.model;
    const next = newerVersion(current, ctx.modelRegistry.getAvailable());
    const target = next && ctx.modelRegistry.find(next.provider, next.id);
    if (!next || !target) return;
    // setModel resets thinking to the model default, so keep the level the user chose.
    const thinking = pi.getThinkingLevel();
    if (!await pi.setModel(target)) return;
    pi.setThinkingLevel(thinking);
    ctx.ui.notify(`Newer version: ${current.id} → ${next.id}`, "info");
  }

  pi.on("session_start", async (_event, ctx) => {
    compacted = false;
    // Pick up models added by Pi updates or new logins, without a network call.
    await ctx.modelRegistry.refresh({ allowNetwork: false }).catch(() => undefined);
    await upgrade(ctx);
  });

  pi.on("session_compact", () => { compacted = true; });

  pi.on("input", async (_event, ctx) => {
    // Only a prompt sent while idle checks; a prompt queued during a run waits for the next idle one.
    if (compacted && ctx.isIdle()) {
      compacted = false;
      await upgrade(ctx);
    }
    return { action: "continue" };
  });
}
