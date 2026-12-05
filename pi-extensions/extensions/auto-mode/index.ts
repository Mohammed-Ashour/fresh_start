/**
 * Auto mode
 *
 * Model selection without a hardcoded model list. Three modes (saved in
 * ~/.pi/agent/auto-mode.json as `mode`):
 *   latest  (default) keep the model you picked, moved to the newest version of
 *           its family when one appears (at session start and after compaction)
 *   route   pick the model and thinking level per prompt (router.ts)
 *   off     do nothing
 * Independently, background agents (mini-agents) are routed by purpose when they
 * have no explicit model (`subagents`, default on), via the `auto-mode:pick` event.
 *
 *   /auto                      status
 *   /auto on|latest|off        route per prompt | follow newest version | nothing
 *   /auto prefer [add|remove <glob> | clear]   saved favorites
 *   /auto deny [add|remove <glob> | clear]     saved blocked models
 *   /auto why                  explain the last decision
 *   /auto stats                learned per-model outcomes
 *   /auto reset                forget learned outcomes
 *
 * CLI flags apply to one run and never change the saved config:
 *   --auto  --auto-prefer <globs>  --auto-deny <globs>  --auto-providers <list>  --auto-budget <frugal|balanced|max>
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import {
	applyOverrides,
	classify,
	decide,
	DEFAULT_POLICY,
	keyOf,
	matchesAny,
	mergePolicy,
	raiseThinking,
	recordRun,
	statsBonus,
	newerVersion,
	pickForSubagent,
	type Decision,
	type ModelInfo,
	type Policy,
	type StatsTable,
	type Thinking,
	type Tier,
	splitList,
} from "./router.ts";
import { statusText } from "./status.ts";

const STATUS_ID = "auto";

export type Mode = "off" | "latest" | "route";

/** Request on `pi.events` channel `auto-mode:pick`, answered synchronously through `respond`. */
export interface PickRequest {
	purpose: string;
	models: ModelInfo[];
	current?: ModelInfo;
	contextTokens?: number;
	respond: (pick: { provider: string; id: string; thinking: Thinking; tier: Tier; reasons: string[] }) => void;
}

/** Saved mode; the old `enabled: true` means route. */
export function modeOf(raw: Record<string, unknown>): Mode {
	if (raw.mode === "off" || raw.mode === "latest" || raw.mode === "route") return raw.mode;
	if (raw.enabled === true) return "route";
	if (raw.enabled === false) return "off";
	return "latest";
}
const ESCALATE_AFTER_TOOL_ERRORS = 3;

/** `ok: false` means the file exists but isn't valid JSON: never overwrite it. */
function readJsonObject(path: string): { ok: boolean; value: Record<string, unknown> } {
	if (!existsSync(path)) return { ok: true, value: {} };
	try {
		const v = JSON.parse(readFileSync(path, "utf8"));
		return v && typeof v === "object" && !Array.isArray(v) ? { ok: true, value: v } : { ok: false, value: {} };
	} catch {
		return { ok: false, value: {} };
	}
}
function themeOf(ctx: ExtensionContext): Theme | undefined {
	try { return ctx.ui.theme; } catch { return undefined; }
}

/** Atomic write (tmp + rename), so concurrent sessions never read half a file. */
function writeJson(path: string, value: unknown): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
	renameSync(tmp, path);
}

export default function autoMode(pi: ExtensionAPI) {
	const configPath = () => join(getAgentDir(), "auto-mode.json");
	const statsPath = () => join(getAgentDir(), "auto-mode-stats.json");

	let enabled = false;         // route mode
	let latest = false;          // latest mode
	let subagents = true;
	let flagEnabled = false;     // --auto: on for this run without saving
	let flagProblems: string[] = [];
	let flagsRead = false;
	let policy: Policy = mergePolicy(undefined);
	let stats: StatsTable = {};
	let paused = false;          // the user picked a model by hand
	let thinkingPinned = false;  // the user picked a thinking level by hand
	let applying = false;        // our own setModel/setThinkingLevel calls
	// Last values we set. Events can arrive after `applying` is reset (another
	// extension's handler awaited first), so we also match on these.
	let ownModelKey: string | undefined;
	let ownThinking: string | undefined;
	let cacheCold = true;
	let currentTier: Tier | undefined;
	let lastDecision: Decision | undefined;
	let lastRunStruggled = false;
	let run = { toolCalls: 0, toolErrors: 0, failed: false, escalated: false, active: false };

	pi.registerFlag("auto", { description: "Auto mode: pick the model per prompt, for this run only", type: "boolean", default: false });
	pi.registerFlag("auto-prefer", { description: "Auto mode: comma-separated favorite model globs for this run, e.g. \"*-astra*,*luna*\"", type: "string" });
	pi.registerFlag("auto-deny", { description: "Auto mode: comma-separated model globs to never use in this run, e.g. \"*-preview*\"", type: "string" });
	pi.registerFlag("auto-providers", { description: "Auto mode: comma-separated providers to use for this run", type: "string" });
	pi.registerFlag("auto-budget", { description: "Auto mode: frugal, balanced or max for this run", type: "string" });

	const stringFlag = (name: string) => {
		const v = pi.getFlag(name);
		return typeof v === "string" ? v : undefined;
	};

	function readConfig(): Record<string, unknown> {
		return readJsonObject(configPath()).value;
	}

	/** Read-modify-write of the config; refuses to clobber a file it can't parse. */
	function updateConfig(patch: Record<string, unknown>): string | undefined {
		const current = readJsonObject(configPath());
		if (!current.ok) return `${configPath()} is not valid JSON; fix it first (nothing was saved).`;
		try {
			writeJson(configPath(), { ...current.value, ...patch });
			return undefined;
		} catch (error) {
			return `could not save ${configPath()}: ${String(error)}`;
		}
	}

	function loadConfig() {
		const raw = readConfig();
		const mode = flagEnabled ? "route" : modeOf(raw);
		enabled = mode === "route";
		latest = mode === "latest";
		subagents = raw.subagents !== false;
		const merged = applyOverrides(mergePolicy(raw), {
			prefer: stringFlag("auto-prefer"),
			deny: stringFlag("auto-deny"),
			providers: stringFlag("auto-providers"),
			budget: stringFlag("auto-budget"),
		});
		policy = merged.policy;
		flagProblems = merged.problems;
		if (!readJsonObject(configPath()).ok) flagProblems.push(`${configPath()} is not valid JSON; using defaults`);
		stats = readJsonObject(statsPath()).value as StatsTable;
	}

	function saveMode(mode: Mode): string | undefined {
		if (mode !== "route") flagEnabled = false;
		enabled = mode === "route";
		latest = mode === "latest";
		// `enabled` is the old key; drop it so it can't contradict `mode`.
		const problem = updateConfig({ mode, enabled: undefined });
		return problem;
	}

	/** Latest mode: move to a newer version of the selected model's family. */
	async function followLatest(ctx: ExtensionContext) {
		const current = ctx.model as ModelInfo | undefined;
		if (!latest || !current) return;
		const newer = newerVersion(current, ctx.modelRegistry.getAvailable() as ModelInfo[], policy);
		const model = newer && ctx.modelRegistry.find(newer.provider, newer.id);
		if (!model) return;
		applying = true;
		try {
			const thinking = pi.getThinkingLevel();  // setModel resets it to the model default
			ownModelKey = keyOf(newer);
			if (!await pi.setModel(model)) return;
			ownThinking = thinking;
			pi.setThinkingLevel(thinking);
			ctx.ui.notify(`Auto: newer version ${current.id} → ${newer.id}`, "info");
		} finally {
			applying = false;
		}
	}

	pi.events.on("auto-mode:pick", (data) => {
		const req = data as PickRequest;
		if (!subagents || typeof req?.respond !== "function" || !Array.isArray(req.models)) return;
		const pick = pickForSubagent({ purpose: String(req.purpose ?? ""), models: req.models, current: req.current, contextTokens: req.contextTokens ?? 0, policy, stats });
		if (pick) req.respond({ provider: pick.model.provider, id: pick.model.id, thinking: pick.thinking, tier: pick.tier, reasons: pick.reasons });
	});

	type ListKey = "prefer" | "deny";
	const LIST_NAMES: Record<ListKey, string> = { prefer: "favorites", deny: "blocked" };

	/** Saved patterns only; --auto-prefer / --auto-deny patterns are not written back. */
	function savedList(key: ListKey): string[] {
		const p = readConfig()[key];
		return Array.isArray(p) ? p.filter((x): x is string => typeof x === "string") : [];
	}

	function saveList(key: ListKey, list: string[]): string | undefined {
		const problem = updateConfig({ [key]: list });
		loadConfig();
		return problem;
	}

	function listCommand(key: ListKey, rest: string, models: ModelInfo[]): string {
		const [action = "", ...args] = rest.trim().split(/\s+/);
		const argText = rest.trim().slice(action.length).trim();
		// Commas separate patterns when given, so a pattern may contain spaces
		// ("*Claude Sonnet*,*luna*"); otherwise whitespace does.
		const patterns = argText.includes(",") ? splitList(argText) : args.filter(Boolean);
		const saved = savedList(key);
		const notes: string[] = [];
		const save = (list: string[]) => { const problem = saveList(key, list); if (problem) notes.push(`Not saved: ${problem}`); };
		if (action === "add" && patterns.length) {
			save([...new Set([...saved, ...patterns])]);
			const hits = models.filter((m) => matchesAny(m, patterns)).map(keyOf);
			notes.push(hits.length ? `Matches now: ${hits.join(", ")}` : "Matches no available model yet; it will apply when one appears.");
		} else if (action === "remove" && patterns.length) {
			const builtIn = key === "deny" ? patterns.filter((p) => DEFAULT_POLICY.deny.includes(p)) : [];
			const missing = patterns.filter((p) => !saved.includes(p) && !builtIn.includes(p));
			save(saved.filter((p) => !patterns.includes(p)));
			if (builtIn.length) notes.push(`Built in, can't be removed: ${builtIn.join(", ")}`);
			if (missing.length) notes.push(`Not in saved ${LIST_NAMES[key]}: ${missing.join(", ")}`);
		} else if (action === "clear") {
			save([]);
		} else if (action) {
			return `Usage: /auto ${key} [add <glob>... | remove <glob>... | clear]`;
		}
		return [...notes, describeList(key)].join("\n");
	}

	function describeList(key: ListKey): string {
		const saved = savedList(key);
		const builtIn = key === "deny" ? DEFAULT_POLICY.deny : [];
		const session = policy[key].filter((p) => !saved.includes(p) && !builtIn.includes(p));
		const name = LIST_NAMES[key];
		const lines = [`Saved ${name}: ${saved.length ? saved.join(", ") : "none"}`];
		if (builtIn.length) lines.push(`Always ${name}: ${builtIn.join(", ")}`);
		if (session.length) lines.push(`This run only (--auto-${key}): ${session.join(", ")}`);
		return lines.join("\n");
	}

	function status(ctx: ExtensionContext) {
		if (!ctx.hasUI) return;
		const theme = themeOf(ctx);
		const model = ctx.model;
		ctx.ui.setStatus(STATUS_ID, statusText({
			enabled,
			latest,
			paused,
			tier: currentTier,
			model: model && { provider: model.provider, id: model.id },
			thinking: model?.reasoning === false ? "off" : pi.getThinkingLevel(),
			escalated: run.escalated,
			thinkingPinned,
			showProvider: !policy.stickyProvider,
		}, (color, text) => theme ? theme.fg(color, text) : text));
	}

	async function apply(decision: Decision, ctx: ExtensionContext): Promise<boolean> {
		applying = true;
		try {
			// Pi resets thinking to the model default on setModel; keep a level the user pinned.
			const pinned = thinkingPinned ? pi.getThinkingLevel() : undefined;
			if (decision.switched) {
				let ok = false;
				for (const candidate of [decision.model, ...decision.fallbacks]) {
					const model = ctx.modelRegistry.find(candidate.provider, candidate.id);
					if (!model) continue;
					ownModelKey = keyOf(candidate);
					if (await pi.setModel(model)) {
						if (candidate !== decision.model) decision = { ...decision, model: candidate, reasons: [...decision.reasons, `fell back: ${keyOf(decision.model)} unavailable`] };
						ok = true;
						break;
					}
				}
				if (!ok) return false;
			}
			ownThinking = pinned ?? decision.thinking;
			pi.setThinkingLevel(ownThinking as Thinking);
			lastDecision = decision;
			currentTier = decision.tier;
			cacheCold = false;
			return true;
		} finally {
			applying = false;
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		// Read --auto once, so /auto off sticks across /new in the same run.
		if (!flagsRead) { flagsRead = true; flagEnabled = pi.getFlag("auto") === true; }
		loadConfig();
		for (const problem of flagProblems) ctx.ui.notify(`Auto mode: ${problem}`, "warning");
		paused = false;
		thinkingPinned = false;
		cacheCold = true;
		currentTier = undefined;
		lastDecision = undefined;
		lastRunStruggled = false;
		// Pick up models added by Pi updates or new logins, without a network call.
		await ctx.modelRegistry.refresh({ allowNetwork: false }).catch(() => undefined);
		await followLatest(ctx);
		status(ctx);
	});

	pi.on("input", async (event, ctx) => {
		if (event.streamingBehavior) return { action: "continue" };
		// Latest mode re-checks only while the cache is cold (after compaction).
		if (latest && cacheCold) { await followLatest(ctx); cacheCold = false; status(ctx); }
		// Only route fresh prompts; never switch under a running agent.
		if (!enabled || paused) return { action: "continue" };
		// Extension and built-in commands never reach `input`; `/skill:…` and
		// templates do, and are routed on their raw text.
		const text = event.text ?? "";
		run.escalated = false;
		const need = classify(text, event.images?.length ?? 0, { lastRunStruggled, previousTier: currentTier });
		const current = ctx.model as ModelInfo | undefined;
		const decision = decide({
			models: ctx.modelRegistry.getAvailable() as ModelInfo[],
			policy,
			stats,
			need,
			current,
			currentTier,
			contextTokens: ctx.getContextUsage()?.tokens ?? 0,
			cacheCold,
		});
		if (!decision) {
			ctx.ui.notify(need.images
				? "Auto mode: no allowed image-capable model fits this context; keeping the current one."
				: "Auto mode: no allowed model fits this context; keeping the current one.", "warning");
			return { action: "continue" };
		}
		if (!await apply(decision, ctx)) ctx.ui.notify("Auto mode: could not switch model (no auth); keeping the current one.", "warning");
		else if (decision.switched && ctx.hasUI) ctx.ui.notify(`Auto: ${decision.tier} → ${keyOf(lastDecision!.model)} (${lastDecision!.thinking})`, "info");
		status(ctx);
		return { action: "continue" };
	});

	pi.on("model_select", async (event, ctx) => {
		const ours = applying || keyOf(event.model) === ownModelKey ||
			// Same model id re-selected (e.g. codex-accounts moving a selection to
			// the native provider after an auth change) is not a user pick.
			(event.previousModel !== undefined && event.previousModel.id === event.model.id);
		if (ours || !enabled) { status(ctx); return; }
		paused = true;
		ctx.ui.notify("Auto mode paused: you picked a model. /auto on resumes.", "info");
		status(ctx);
	});

	pi.on("thinking_level_select", async (event, ctx) => {
		if (!applying && enabled && event.level !== ownThinking) thinkingPinned = true;
		status(ctx);
	});

	pi.on("session_compact", async () => { cacheCold = true; });

	pi.on("agent_start", async () => {
		if (!run.active) run = { toolCalls: 0, toolErrors: 0, failed: false, escalated: false, active: true };
	});

	pi.on("tool_execution_end", async (event) => {
		run.toolCalls++;
		if (event.isError) run.toolErrors++;
	});

	pi.on("turn_end", async (event, ctx) => {
		const message = event.message as { role?: string; stopReason?: string };
		// A later successful turn (e.g. after Pi's auto-retry) clears an earlier error.
		if (message.role === "assistant") run.failed = message.stopReason === "error";
		// In-run escalation changes only the thinking level; the model (and its cache) stays.
		if (enabled && !paused && !thinkingPinned && !run.escalated && run.toolErrors >= ESCALATE_AFTER_TOOL_ERRORS) {
			run.escalated = true;
			applying = true;
			ownThinking = raiseThinking(pi.getThinkingLevel() as Thinking);
			try { pi.setThinkingLevel(ownThinking as Thinking); } finally { applying = false; }
			status(ctx);
		}
	});

	pi.on("agent_settled", async (event, ctx) => {
		if (!run.active) return;
		// Pressing Esc is the user's call, not a model failure.
		const struggled = run.failed || run.toolErrors >= ESCALATE_AFTER_TOOL_ERRORS;
		lastRunStruggled = enabled && struggled;
		if (enabled && ctx.model) {
			// Re-read before writing so other sessions' runs and /auto reset aren't lost.
			const fresh = readJsonObject(statsPath());
			stats = recordRun(fresh.value as StatsTable, keyOf(ctx.model), { aborted: event.aborted, toolCalls: run.toolCalls, toolErrors: run.toolErrors, failed: run.failed });
			if (fresh.ok) try { writeJson(statsPath(), stats); } catch { /* stats are best effort */ }
		}
		run.active = false;
	});

	pi.registerCommand("auto", {
		description: "Auto model selection: /auto [on|latest|off|prefer|deny|why|stats|reset]",
		getArgumentCompletions: (prefix) => {
			const p = prefix.trimStart();
			for (const key of ["prefer", "deny"] as const) {
				if (!p.startsWith(`${key} `)) continue;
				const sub = p.slice(key.length + 1);
				const options = sub.startsWith("remove ") ? savedList(key).map((g) => `${key} remove ${g}`) : [`${key} add `, `${key} remove `, `${key} clear`];
				return options.filter((c) => c.startsWith(p)).map((c) => ({ value: c, label: c.slice(key.length + 1) }));
			}
			return ["on", "latest", "off", "prefer", "deny", "why", "stats", "reset"]
				.filter((c) => c.startsWith(p))
				.map((c) => ({ value: c, label: c }));
		},
		handler: async (args, ctx) => {
			const cmd = args.trim();
			const listKey = (["prefer", "deny"] as const).find((k) => cmd === k || cmd.startsWith(`${k} `));
			if (listKey) {
				ctx.ui.notify(listCommand(listKey, cmd.slice(listKey.length).trim(), ctx.modelRegistry.getAvailable() as ModelInfo[]), "info");
			} else if (cmd === "on") {
				const problem = saveMode("route");
				if (problem) ctx.ui.notify(`Auto mode on for this session only: ${problem}`, "warning");
				paused = false;
				thinkingPinned = false;
				ctx.ui.notify("Auto mode on. It picks the model and thinking level for each new prompt.", "info");
			} else if (cmd === "latest") {
				const problem = saveMode("latest");
				if (problem) ctx.ui.notify(`Latest mode for this session only: ${problem}`, "warning");
				ctx.ui.notify("Latest mode: your model stays, moved to its newest version when one appears.", "info");
				await followLatest(ctx);
			} else if (cmd === "off") {
				const problem = saveMode("off");
				if (problem) ctx.ui.notify(`Auto mode off for this session only: ${problem}`, "warning");
				ctx.ui.notify("Auto mode off. The current model stays selected.", "info");
			} else if (cmd === "why") {
				ctx.ui.notify(lastDecision
					? `Last pick: ${keyOf(lastDecision.model)} · tier ${lastDecision.tier} · thinking ${lastDecision.thinking}\nBecause: ${lastDecision.reasons.join("; ")}`
					: "Auto mode has not made a decision in this session yet.", "info");
			} else if (cmd === "stats") {
				const rows = Object.entries(stats)
					.sort((a, b) => b[1].runs - a[1].runs)
					.map(([k, s]) => `${k}  runs ${s.runs}  aborted ${s.aborted}  failed ${s.failedRuns}  tool errors ${s.toolErrors}/${s.toolCalls}  bonus ${statsBonus(s).toFixed(2)}`);
				ctx.ui.notify(rows.length ? rows.join("\n") : "No learned outcomes yet.", "info");
			} else if (cmd === "reset") {
				stats = {};
				try {
					writeJson(statsPath(), stats);
					ctx.ui.notify("Auto mode: learned outcomes cleared.", "info");
				} catch (error) {
					ctx.ui.notify(`Auto mode: could not clear ${statsPath()}: ${String(error)}`, "error");
				}
			} else {
				const state = latest ? "latest (newest version of your model)" : !enabled ? "off" : paused ? "paused (manual model choice)" : flagEnabled ? "on (this run, --auto)" : "on";
				const models = ctx.modelRegistry.getAvailable().length;
				ctx.ui.notify(`Auto mode ${state} · budget ${policy.budget} · ${models} available models · tier ${currentTier ?? "-"}${thinkingPinned ? " · thinking pinned by you" : ""}${policy.providers.length ? `\nProviders: ${policy.providers.join(", ")}` : ""}\nBackground agents: ${subagents ? "routed by purpose" : "parent model"}\n${describeList("prefer")}\n${describeList("deny")}`, "info");
			}
			status(ctx);
		},
	});
}
