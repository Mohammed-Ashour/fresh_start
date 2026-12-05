/**
 * Auto mode routing: pure functions, no Pi imports, so they can be unit-tested.
 *
 * Nothing here names a model. Models are ranked from registry metadata
 * (reasoning, price, output limit, context window, input modalities). Older
 * versions are dropped when a newer one of the same family is available, and
 * learned per-model outcomes nudge the ranking. New models join automatically once Pi's catalog lists them.
 */

export type Tier = "fast" | "default" | "strong";
export type Budget = "frugal" | "balanced" | "max";
export type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const TIERS: Tier[] = ["fast", "default", "strong"];
export const THINKING_LEVELS: Thinking[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface ModelInfo {
	provider: string;
	id: string;
	name?: string;
	type?: string;
	reasoning: boolean;
	input: string[];
	contextWindow: number;
	maxTokens: number;
	cost: { input: number; output: number };
}

export interface Policy {
	/** Providers auto mode may use. Empty means every authenticated provider. */
	providers: string[];
	/** Glob patterns (`*`, `?`) matched against `provider/id` and the display name. */
	deny: string[];
	/** Glob patterns that get a small ranking bonus. */
	prefer: string[];
	budget: Budget;
	/** Stay with the current provider while it has a fitting model (keeps the prompt cache warm). */
	stickyProvider: boolean;
	/** Use zero-priced models from providers that also sell priced ones (free tiers, contributor models). */
	includeFree: boolean;
	/** Tokens kept free on top of the current context when checking a model fits. */
	reserveTokens: number;
	/** Below this many context tokens a downgrade is cheap enough to re-cache. */
	cheapSwitchTokens: number;
	thinking: Record<Tier, Thinking>;
}

export const DEFAULT_POLICY: Policy = {
	providers: [],
	// Standing personal rule: never route to Sonnet 5.5, whatever the provider or alias.
	deny: ["*sonnet-5?5*", "*sonnet 5.5*"],
	prefer: [],
	budget: "balanced",
	stickyProvider: true,
	includeFree: false,
	reserveTokens: 16384,
	cheapSwitchTokens: 30_000,
	thinking: { fast: "low", default: "medium", strong: "high" },
};

/**
 * Always blocked, matched on a normalized form (lowercase, letters and digits
 * only) so separators can't slip past: `sonnet_5.5`, `Sonnet5.5`, `sonnet-55`.
 */
export const ALWAYS_DENY_NORMALIZED = ["*sonnet55*"];

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export function alwaysDenied(m: ModelInfo): boolean {
	const forms = [m.id, m.name ?? ""].map(normalize);
	return ALWAYS_DENY_NORMALIZED.some((p) => forms.some((f) => globToRegExp(p).test(f)));
}

export const keyOf = (m: Pick<ModelInfo, "provider" | "id">) => `${m.provider}/${m.id}`;

export function globToRegExp(glob: string): RegExp {
	const body = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
	return new RegExp(`^${body}$`, "i");
}

export function matchesAny(m: ModelInfo, patterns: string[]): boolean {
	return patterns.some((p) => {
		const re = globToRegExp(p);
		return re.test(keyOf(m)) || re.test(m.id) || (!!m.name && re.test(m.name));
	});
}

/** Chat models the policy allows. */
export function eligible(models: ModelInfo[], policy: Policy): ModelInfo[] {
	return models.filter((m) =>
		(m.type === undefined || m.type === "chat") &&
		(policy.providers.length === 0 || policy.providers.includes(m.provider)) &&
		!matchesAny(m, policy.deny) && !alwaysDenied(m));
}

const price = (m: ModelInfo) => (m.cost?.input ?? 0) + (m.cost?.output ?? 0);

/**
 * Generic version parsing, no model names: the first number run in the id is
 * the version, the rest is the family. `x-opus-4-8` and `x-opus-5` share the
 * family `x-opus-#`; `gpt-6.2-sol` is `gpt-#-sol` version [6, 2]. Dated
 * snapshots (`-20251001`, `-2025-10-01`) count as their alias.
 */
export function parseVersion(id: string): { family: string; version: number[]; dated: boolean } {
	// Drop routing prefixes (`vendor/`, Bedrock `us.anthropic.`) and snapshot
	// suffixes (`-v1:0`, `-20251001`, `@20241022`, `-2025-10-01`, `-05-06`, `-0709`).
	const base = id.slice(id.lastIndexOf("/") + 1).replace(/^(?:[a-z]+\.)+(?=[a-z])/i, "");
	let undated = base;
	for (let prev = ""; prev !== undated;) {
		prev = undated;
		undated = undated
			.replace(/[-_]v\d+(?::\d+)?$/i, "")
			.replace(/[-_@](?:\d{8}|\d{4}-\d{2}-\d{2}|\d{2}-\d{2}|\d{4})$/, "");
	}
	// The version is the first number run that isn't a size (`120b`, `8b`, `a3b`, `32k`).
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

/**
 * Keeps the newest version of each model family per provider, preferring the
 * undated alias over a dated snapshot of the same version. Price can't spot
 * legacy models (successors are often cheaper), version numbers can.
 */
export function latestPerFamily(models: ModelInfo[]): ModelInfo[] {
	const best = new Map<string, { model: ModelInfo; version: number[]; dated: boolean }>();
	for (const model of models) {
		const v = parseVersion(model.id);
		const key = `${model.provider}\u0000${v.family}`;
		const seen = best.get(key);
		const cmp = seen ? compareVersion(v.version, seen.version) : 1;
		if (!seen || cmp > 0 || (cmp === 0 && seen.dated && !v.dated)) best.set(key, { model, version: v.version, dated: v.dated });
	}
	return models.filter((m) => [...best.values()].some((b) => b.model === m));
}

/**
 * Non-reasoning chat models are dropped when the same provider has a reasoning
 * model that is no more expensive and at least as large. Catches legacy chat
 * models whose family has no newer version.
 */
export function dominates(a: ModelInfo, b: ModelInfo): boolean {
	return a.provider === b.provider && a.reasoning && !b.reasoning &&
		b.input.every((i) => a.input.includes(i)) &&
		a.contextWindow >= b.contextWindow && a.maxTokens >= b.maxTokens && price(a) <= price(b);
}

/** Candidates worth ranking: newest per family, without dominated legacy models. */
export function frontier(models: ModelInfo[]): ModelInfo[] {
	const latest = latestPerFamily(models);
	return latest.filter((b) => !latest.some((a) => a !== b && dominates(a, b)));
}

const VARIANT = /(?:^|[-_.])(?:preview|beta|alpha|exp(?:erimental)?|contributor|free|test)(?:$|[-_.])/i;

/**
 * Capability proxy within a provider: reasoning first, then price, then
 * limits. On a full tie the GA release beats a preview/free variant, then the
 * shorter id (the alias) wins.
 */
export function compareCapability(a: ModelInfo, b: ModelInfo): number {
	return (Number(a.reasoning) - Number(b.reasoning)) ||
		(price(a) - price(b)) ||
		(a.maxTokens - b.maxTokens) ||
		(a.contextWindow - b.contextWindow) ||
		(Number(VARIANT.test(b.id)) - Number(VARIANT.test(a.id))) ||
		(b.id.length - a.id.length) ||
		keyOf(a).localeCompare(keyOf(b), undefined, { numeric: true });
}

/** Zero-priced models in a provider that also has priced ones (free tiers, contributor programs). */
export function isFreeTier(m: ModelInfo, all: ModelInfo[]): boolean {
	return price(m) === 0 && all.some((o) => o.provider === m.provider && price(o) > 0);
}

// ---------------------------------------------------------------- learned stats

export interface ModelStats { runs: number; aborted: number; toolCalls: number; toolErrors: number; failedRuns: number }
export type StatsTable = Record<string, ModelStats>;

export const emptyStats = (): ModelStats => ({ runs: 0, aborted: 0, toolCalls: 0, toolErrors: 0, failedRuns: 0 });

export function recordRun(table: StatsTable, key: string, run: { aborted: boolean; toolCalls: number; toolErrors: number; failed: boolean }): StatsTable {
	const s = { ...(table[key] ?? emptyStats()) };
	s.runs++;
	s.aborted += Number(run.aborted);
	s.toolCalls += run.toolCalls;
	s.toolErrors += run.toolErrors;
	s.failedRuns += Number(run.failed);
	return { ...table, [key]: s };
}

/**
 * Ranking nudge in [-0.6, +0.1]. Untried models get a small exploration bonus;
 * models that keep failing sink, with confidence growing to full at 10 runs.
 */
export function statsBonus(s: ModelStats | undefined): number {
	if (!s || s.runs === 0) return 0.05;
	const confidence = Math.min(s.runs, 10) / 10;
	const errorRate = s.toolCalls ? s.toolErrors / s.toolCalls : 0;
	// Aborts (Esc) are recorded but not held against the model.
	const badRate = s.failedRuns / s.runs;
	const raw = 0.1 - 0.6 * badRate - 0.6 * Math.max(0, errorRate - 0.1);
	return Math.max(-0.6, Math.min(0.1, raw * confidence));
}

// ---------------------------------------------------------------- classification

export interface Signals {
	/** The last run on this session failed or hit repeated tool errors. */
	lastRunStruggled: boolean;
	previousTier?: Tier;
}

export interface Need { tier: Tier; images: boolean; reasons: string[] }

const STRONG = /\b(architect\w*|design(?:ing)?|refactor\w*|debug\w*|investigat\w*|root[- ]cause|race conditions?|deadlocks?|memory leaks?|leaks?|security|vulnerab\w*|migrat\w*|optimi[sz]\w*|performance|bottlenecks?|prove|trade-?offs?|review\w*|strategy|concurren\w*|flaky|intermittent\w*|shard\w*|scal(?:e|ing|ability))\b/i;
/**
 * "why" about behavior ("why does X…", "why is it…") or breakage, not trivia
 * like "why is the sky blue".
 */
const WHY_BROKEN = /\bwhy\b(?:\s+(?:does|do|did|would|won't|doesn't|isn't|is (?:it|this|that|my|our))\b|.*\b(?:fail\w*|break\w*|broke|crash\w*|error\w*|hang\w*|slow\w*|wrong|not|never|empty|null|undefined)\b)/i;
const FAST = /^\s*(?:rename|fix (?:the )?typo|typo|format|list|show|print|what(?:'s| is)|where is|run|commit|push|git (?:status|log|diff|add|commit|push|pull|branch|stash|show)\b|ls|cat|open|bump|update the version|translate|summari[sz]e)\b/i;
/** Asking for judgement or multi-step work: never fast. */
const NOT_FAST = /\b(how|why|best|way|should|which|compare|resolve|conflicts?|and then|design|approach)\b/i;
const CONTINUATION = /^\s*(?:y|yes|yep|ok(?:ay)?|sure|go(?: ahead)?|continue|proceed|do it|ship it|sounds good|lgtm|next|and\b|also\b|then\b|now\b|great|thanks?)\b/i;

export function classify(text: string, images: number, signals: Signals): Need {
	const reasons: string[] = [];
	const t = text.trim();
	const paths = (t.match(/(?:^|\s)[\w.-]*\/[\w./-]+\.\w+/g) ?? []).length;
	let tier: Tier;
	if (signals.lastRunStruggled) {
		tier = "strong"; reasons.push("last run struggled");
	} else if (t.length > 1500 || paths >= 3) {
		tier = "strong"; reasons.push(t.length > 1500 ? "long prompt" : `${paths} files referenced`);
	} else if (STRONG.test(t) || WHY_BROKEN.test(t)) {
		tier = "strong"; reasons.push(`keyword "${(t.match(STRONG) ?? t.match(WHY_BROKEN))![0]}"`);
	} else if (signals.previousTier && CONTINUATION.test(t) && t.replace(CONTINUATION, "").trim().length < 40) {
		// Only a short go-ahead inherits; "and then add X to Y" is a new task.
		tier = signals.previousTier; reasons.push("continues the previous task");
	} else if (t.length < 120 && FAST.test(t) && !NOT_FAST.test(t)) {
		tier = "fast"; reasons.push("short, mechanical request");
	} else {
		tier = "default"; reasons.push("no strong signal");
	}
	if (images > 0) reasons.push("needs image input");
	return { tier, images: images > 0, reasons };
}

// ---------------------------------------------------------------- selection

const TARGETS: Record<Budget, Record<Tier, number>> = {
	frugal: { fast: 0, default: 0.35, strong: 0.75 },
	balanced: { fast: 0.15, default: 0.55, strong: 1 },
	max: { fast: 0.4, default: 0.8, strong: 1 },
};

/**
 * Favorites move a model about half a tier in a small pool and several places
 * in a large one; they don't override a clearly different tier.
 */
export const PREFER_BONUS = 0.25;

export interface Ranked { model: ModelInfo; percentile: number; score: number }

/** Frontier of `pool`, sorted weakest → strongest, with a 0..1 percentile. */
export function rank(pool: ModelInfo[]): Ranked[] {
	const front = frontier(pool).sort(compareCapability);
	const n = front.length;
	return front.map((model, i) => ({ model, percentile: n === 1 ? 1 : i / (n - 1), score: 0 }));
}

export interface Decision {
	model: ModelInfo;
	tier: Tier;
	thinking: Thinking;
	switched: boolean;
	reasons: string[];
	/** Other fitting candidates, best first, to try if the chosen one cannot be set. */
	fallbacks: ModelInfo[];
}

export interface DecideInput {
	models: ModelInfo[];
	policy: Policy;
	stats: StatsTable;
	need: Need;
	current?: ModelInfo;
	currentTier?: Tier;
	/** Tokens currently in context, if known. */
	contextTokens: number;
	/** The prompt cache is cold anyway (new session, just compacted). */
	cacheCold: boolean;
}

export function decide(input: DecideInput): Decision | undefined {
	const { policy, need, current, stats } = input;
	const reasons = [...need.reasons];
	const required = input.contextTokens + policy.reserveTokens;
	const fits = (m: ModelInfo) => m.contextWindow >= required && (!need.images || m.input.includes("image"));
	// Legacy filtering runs on the whole catalog first, so denying the newest
	// version of a family removes only that version, never revives an older one.
	const chat = input.models.filter((m) => m.type === undefined || m.type === "chat");
	const frontierSet = new Set(frontier(chat));
	const all = eligible(chat, policy)
		.filter((m) => frontierSet.has(m) && fits(m) && (policy.includeFree || !isFreeTier(m, chat)));
	if (all.length === 0) return undefined;

	let pool = all;
	if (policy.stickyProvider && current) {
		const same = all.filter((m) => m.provider === current.provider);
		if (same.length > 0) pool = same;
		else reasons.push(`no fitting ${current.provider} model, leaving provider`);
	}

	const target = TARGETS[policy.budget][need.tier];
	const ranked = rank(pool).map((r) => ({
		...r,
		score: -Math.abs(r.percentile - target) + statsBonus(stats[keyOf(r.model)]) + (matchesAny(r.model, policy.prefer) ? PREFER_BONUS : 0),
	}));
	ranked.sort((a, b) => b.score - a.score || compareCapability(b.model, a.model));
	let pick = ranked[0];

	// Hysteresis: a switch drops the prompt cache. Keep the current model when
	// it is close enough, or when it is a downgrade and the context is large.
	const cur = current && ranked.find((r) => keyOf(r.model) === keyOf(current));
	if (cur && cur !== pick) {
		const upgrade = TIERS.indexOf(need.tier) > TIERS.indexOf(input.currentTier ?? need.tier) || pick.percentile > cur.percentile;
		const expensive = !input.cacheCold && input.contextTokens >= policy.cheapSwitchTokens;
		if (pick.score - cur.score < 0.1) { pick = cur; reasons.push("current model is close enough"); }
		else if (!upgrade && expensive) { pick = cur; reasons.push("kept to preserve the prompt cache"); }
	}

	return {
		model: pick.model,
		tier: need.tier,
		thinking: policy.thinking[need.tier],
		switched: !current || keyOf(current) !== keyOf(pick.model),
		reasons,
		fallbacks: ranked.filter((r) => r !== pick).map((r) => r.model),
	};
}

/** One thinking step up, for in-run escalation. */
export function raiseThinking(level: Thinking): Thinking {
	const i = THINKING_LEVELS.indexOf(level);
	// One step, capped at xhigh: max is left for an explicit choice.
	return THINKING_LEVELS[Math.max(i, Math.min(THINKING_LEVELS.length - 2, i + 1))];
}

export function mergePolicy(raw: unknown): Policy {
	const r = (raw && typeof raw === "object" ? raw : {}) as Partial<Policy>;
	const list = (v: unknown, d: string[]) => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : d;
	const num = (v: unknown, d: number) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d;
	const level = (v: unknown, d: Thinking) => THINKING_LEVELS.includes(v as Thinking) ? v as Thinking : d;
	const thinking = (r.thinking ?? {}) as Partial<Record<Tier, unknown>>;
	return {
		providers: list(r.providers, DEFAULT_POLICY.providers),
		// User deny patterns add to the defaults; they never remove them.
		deny: [...new Set([...DEFAULT_POLICY.deny, ...list(r.deny, [])])],
		prefer: list(r.prefer, DEFAULT_POLICY.prefer),
		budget: (["frugal", "balanced", "max"] as const).includes(r.budget as Budget) ? r.budget as Budget : DEFAULT_POLICY.budget,
		stickyProvider: typeof r.stickyProvider === "boolean" ? r.stickyProvider : DEFAULT_POLICY.stickyProvider,
		includeFree: typeof r.includeFree === "boolean" ? r.includeFree : DEFAULT_POLICY.includeFree,
		reserveTokens: num(r.reserveTokens, DEFAULT_POLICY.reserveTokens),
		cheapSwitchTokens: num(r.cheapSwitchTokens, DEFAULT_POLICY.cheapSwitchTokens),
		thinking: {
			fast: level(thinking.fast, DEFAULT_POLICY.thinking.fast),
			default: level(thinking.default, DEFAULT_POLICY.thinking.default),
			strong: level(thinking.strong, DEFAULT_POLICY.thinking.strong),
		},
	};
}

export interface Overrides { prefer?: string; deny?: string; providers?: string; budget?: string }

export const splitList = (value: string | undefined) =>
	(value ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/**
 * Applies per-session CLI overrides on top of the saved policy. Lists are
 * comma-separated; favorites and blocks add to the saved ones. Returns
 * problems instead of throwing so a bad flag never blocks startup.
 */
export function applyOverrides(policy: Policy, o: Overrides): { policy: Policy; problems: string[] } {
	const problems: string[] = [];
	const next = { ...policy };
	const prefer = splitList(o.prefer);
	if (prefer.length) next.prefer = [...new Set([...policy.prefer, ...prefer])];
	const deny = splitList(o.deny);
	if (deny.length) next.deny = [...new Set([...policy.deny, ...deny])];
	const providers = splitList(o.providers);
	if (providers.length) next.providers = providers;
	if (o.budget) {
		if ((["frugal", "balanced", "max"] as const).includes(o.budget as Budget)) next.budget = o.budget as Budget;
		else problems.push(`--auto-budget must be frugal, balanced or max (got "${o.budget}")`);
	}
	return { policy: next, problems };
}

/**
 * "Latest" mode: the newest allowed version of the current model's own family
 * (same provider, same family, at least the same inputs), if one is newer.
 * `gpt-6.2-sol` → `gpt-6.3-sol`, never → `gpt-6.3-astra`.
 */
export function newerVersion(current: ModelInfo, models: ModelInfo[], policy: Policy): ModelInfo | undefined {
	const v = parseVersion(current.id);
	if (!v.version.length) return undefined;
	let best: ModelInfo | undefined;
	let bestVersion = v.version;
	for (const m of eligible(models, policy)) {
		if (m.provider !== current.provider || !current.input.every((i) => m.input.includes(i))) continue;
		const mv = parseVersion(m.id);
		if (mv.family !== v.family || mv.dated) continue;
		if (compareVersion(mv.version, bestVersion) > 0) { best = m; bestVersion = mv.version; }
	}
	return best;
}

export interface SubagentPick { model: ModelInfo; tier: Tier; thinking: Thinking; reasons: string[] }

/**
 * Model for a background agent from its purpose. Children start with a fresh
 * context, so there is no cache to protect: only the tier, policy and fit count.
 */
export function pickForSubagent(input: { purpose: string; models: ModelInfo[]; current?: ModelInfo; contextTokens: number; policy: Policy; stats: StatsTable }): SubagentPick | undefined {
	const need = classify(input.purpose, 0, { lastRunStruggled: false });
	const d = decide({ models: input.models, policy: input.policy, stats: input.stats, need, current: input.current, contextTokens: input.contextTokens, cacheCold: true });
	return d && { model: d.model, tier: d.tier, thinking: d.thinking, reasons: d.reasons };
}
