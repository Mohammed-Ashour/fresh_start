/**
 * Purpose-based model routing for background agents. Pure functions, no Pi
 * imports, so they can be unit-tested.
 *
 * Nothing here names a model. Candidates come from the registry (reasoning,
 * price, output limit, context window). Older versions are dropped when a newer
 * version of the same family exists, so new models join as soon as Pi lists them.
 */

export type Tier = "fast" | "default" | "strong";
export type Budget = "frugal" | "balanced" | "max";
export type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const THINKING_LEVELS: Thinking[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const BUDGETS: Budget[] = ["frugal", "balanced", "max"];
export const TIERS: Tier[] = ["fast", "default", "strong"];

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

export interface ModelSettings {
  /** Route agents that have no explicit or saved model by their purpose. */
  routing: boolean;
  /** Glob patterns (`*`, `?`) of models routing must not use. */
  deny: string[];
  /** Where in the capability range each tier lands: frugal, balanced or max. */
  budget: Budget;
  /** Allow zero-priced models from providers that also sell priced ones. */
  includeFree: boolean;
  thinking: Record<Tier, Thinking>;
}

export const DEFAULT_SETTINGS: ModelSettings = {
  routing: true,
  deny: [],
  budget: "balanced",
  includeFree: false,
  thinking: { fast: "low", default: "medium", strong: "high" },
};

/** Lenient: any bad value falls back to its default. Never throws. */
export function parseSettings(raw: unknown): ModelSettings {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const t = (r.thinking && typeof r.thinking === "object" ? r.thinking : {}) as Record<string, unknown>;
  const level = (value: unknown, fallback: Thinking): Thinking =>
    THINKING_LEVELS.includes(value as Thinking) ? value as Thinking : fallback;
  return {
    routing: typeof r.routing === "boolean" ? r.routing : DEFAULT_SETTINGS.routing,
    deny: Array.isArray(r.deny)
      ? [...new Set(r.deny.filter((x): x is string => typeof x === "string").map(unquote).filter(Boolean))]
      : [],
    budget: BUDGETS.includes(r.budget as Budget) ? r.budget as Budget : DEFAULT_SETTINGS.budget,
    includeFree: typeof r.includeFree === "boolean" ? r.includeFree : DEFAULT_SETTINGS.includeFree,
    thinking: {
      fast: level(t.fast, DEFAULT_SETTINGS.thinking.fast),
      default: level(t.default, DEFAULT_SETTINGS.thinking.default),
      strong: level(t.strong, DEFAULT_SETTINGS.thinking.strong),
    },
  };
}

export const keyOf = (m: Pick<ModelInfo, "provider" | "id">) => `${m.provider}/${m.id}`;

export function globToRegExp(glob: string): RegExp {
  const body = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`, "i");
}

/** Matches `provider/id`, the id, or the display name. */
export function matchesAny(m: ModelInfo, patterns: string[]): boolean {
  return patterns.some((p) => {
    const re = globToRegExp(p);
    return re.test(keyOf(m)) || re.test(m.id) || (!!m.name && re.test(m.name));
  });
}

/**
 * Always blocked, matched on a normalized form (lowercase, letters and digits
 * only) so separators can't slip past: `sonnet_5.5`, `Sonnet5.5`, `sonnet-55`.
 * Standing rule: never route to Sonnet 5.5. Cannot be removed by settings.
 */
/** Trims a pattern and drops one pair of surrounding quotes: `"*astra*"` → `*astra*`. */
export function unquote(pattern: string): string {
  const t = pattern.trim();
  return /^(["'`]).*\1$/.test(t) && t.length >= 2 ? t.slice(1, -1).trim() : t;
}

export const ALWAYS_DENY_NORMALIZED = ["*sonnet55*"];
const ALWAYS_DENY_RE = ALWAYS_DENY_NORMALIZED.map(globToRegExp);
const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export function alwaysDenied(m: ModelInfo): boolean {
  const forms = [normalize(m.id), normalize(m.name ?? "")];
  return ALWAYS_DENY_RE.some((re) => forms.some((f) => re.test(f)));
}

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
  const keep = new Set([...best.values()].map((b) => b.model));
  return models.filter((m) => keep.has(m));
}

const price = (m: ModelInfo) => (m.cost?.input ?? 0) + (m.cost?.output ?? 0);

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

/** Weakest → strongest with a 0..1 percentile. */
export interface Ranked { model: ModelInfo; percentile: number }

export function rank(pool: ModelInfo[]): Ranked[] {
  const sorted = [...pool].sort(compareCapability);
  const n = sorted.length;
  return sorted.map((model, i) => ({ model, percentile: n === 1 ? 1 : i / (n - 1) }));
}

const STRONG = /\b(architect\w*|design(?:ing)?|refactor\w*|debug\w*|investigat\w*|root[- ]cause|race conditions?|deadlocks?|memory leaks?|leaks?|security|vulnerab\w*|migrat\w*|optimi[sz]\w*|performance|bottlenecks?|prove|trade-?offs?|review\w*|strategy|concurren\w*|flaky|intermittent\w*|shard\w*|scal(?:e|ing|ability))\b/i;
/**
 * "why" about behavior ("why does X…", "why is it…") or breakage, not trivia
 * like "why is the sky blue".
 */
const WHY_BROKEN = /\bwhy\b(?:\s+(?:does|do|did|would|won't|doesn't|isn't|is (?:it|this|that|my|our))\b|.*\b(?:fail\w*|break\w*|broke|crash\w*|error\w*|hang\w*|slow\w*|wrong|not|never|empty|null|undefined)\b)/i;
const FAST = /^\s*(?:rename|fix (?:the )?typo|typo|format|list|show|print|what(?:'s| is)|where is|run|commit|push|git (?:status|log|diff|add|commit|push|pull|branch|stash|show)\b|ls|cat|open|bump|update the version|translate|summari[sz]e)\b/i;
/** Asking for judgement or multi-step work: never fast. */
const NOT_FAST = /\b(how|why|best|way|should|which|compare|resolve|conflicts?|and then|design|approach)\b/i;

/** Tier from the purpose text alone. Long or multi-file work is strong; short mechanical requests are fast. */
export function classify(text: string): { tier: Tier; reason: string } {
  const t = text.trim();
  if (t.length > 1500) return { tier: "strong", reason: "long purpose" };
  const paths = (t.match(/(?:^|\s)[\w.-]*\/[\w./-]+\.\w+/g) ?? []).length;
  if (paths >= 3) return { tier: "strong", reason: `${paths} files referenced` };
  const keyword = t.match(STRONG) ?? t.match(WHY_BROKEN);
  if (keyword) return { tier: "strong", reason: `keyword "${keyword[0]}"` };
  if (t.length < 120 && FAST.test(t) && !NOT_FAST.test(t)) return { tier: "fast", reason: "short, mechanical request" };
  return { tier: "default", reason: "no strong signal" };
}

const TARGETS: Record<Budget, Record<Tier, number>> = {
  frugal: { fast: 0, default: 0.35, strong: 0.75 },
  balanced: { fast: 0.15, default: 0.55, strong: 1 },
  max: { fast: 0.4, default: 0.8, strong: 1 },
};

/** Tokens kept free on top of the agent's prompt when checking a model fits. */
export const RESERVE_TOKENS = 16_384;

export interface RouteInput {
  purpose: string;
  models: ModelInfo[];
  /** The main session's model: a fitting model on its provider is preferred. */
  parent?: ModelInfo;
  /** Estimated tokens the agent's prompt will hold. */
  contextTokens: number;
  settings: ModelSettings;
  /** Pick for this tier instead of the purpose's tier (used when escalating a failed or unsure run). */
  forceTier?: Tier;
}

export interface Route { model: ModelInfo; tier: Tier; thinking: Thinking; reason: string }

/** The next tier up for escalation. Strong has none. */
export function nextTier(tier: Tier): Tier | undefined {
  return tier === "fast" ? "default" : tier === "default" ? "strong" : undefined;
}

/**
 * Model and thinking level for one agent purpose. Ranks the newest frontier
 * models, then applies blocks, context fit and free-tier rules. A block removes
 * only the newest version; older versions are never revived. Returns undefined
 * when nothing qualifies.
 */
export function pickModel(input: RouteInput): Route | undefined {
  const { purpose, models, parent, contextTokens, settings, forceTier } = input;
  const chat = models.filter((m) => m.type === undefined || m.type === "chat");
  // Leave room for what the child adds (prompt, skills, files it reads): it can't compact.
  const candidates = frontier(chat).filter((m) =>
    m.contextWindow >= contextTokens + Math.max(RESERVE_TOKENS, m.contextWindow / 4) &&
    !alwaysDenied(m) && !matchesAny(m, settings.deny) &&
    (settings.includeFree || !isFreeTier(m, chat)));
  if (candidates.length === 0) return undefined;

  const sameProvider = parent ? candidates.filter((m) => m.provider === parent.provider) : [];
  const pool = sameProvider.length > 0 ? sameProvider : candidates;
  const need = classify(purpose);
  const tier = forceTier ?? need.tier;
  const target = TARGETS[settings.budget][tier];
  const ranked = rank(pool);
  // Ascending order and `<=`: on a tie the stronger model wins.
  let best = ranked[0];
  let gap = Math.abs(best.percentile - target);
  for (const r of ranked) {
    const d = Math.abs(r.percentile - target);
    if (d <= gap) { best = r; gap = d; }
  }
  const reasons = [forceTier ? `escalated to ${forceTier}` : need.reason, `${settings.budget} budget`];
  if (parent && sameProvider.length === 0) reasons.push(`no fitting ${parent.provider} model, leaving provider`);
  return { model: best.model, tier, thinking: settings.thinking[tier], reason: reasons.join("; ") };
}
