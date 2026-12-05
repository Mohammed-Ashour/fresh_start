/**
 * Footer status for auto mode. Pure: colors come in through `paint`, so tests
 * can render plain text.
 *
 *   auto ● strong  gpt-6.2-astra · high
 *   auto ● strong  gpt-6.2-astra · xhigh ↑      (escalated this run)
 *   auto ○ ready   gpt-6.2-sol · medium          (on, no prompt routed yet)
 *   auto ⏸ manual  gpt-6.2-sol · medium          (paused by a /model choice)
 *   auto ⇡ latest  gpt-6.2-sol · high            (latest mode: newest version of your model)
 */

import type { Thinking, Tier } from "./router.ts";

export type Color =
	| "accent" | "success" | "warning" | "muted" | "dim" | "text"
	| "thinkingOff" | "thinkingMinimal" | "thinkingLow" | "thinkingMedium" | "thinkingHigh" | "thinkingXhigh" | "thinkingMax";

export type Paint = (color: Color, text: string) => string;

export interface StatusState {
	/** Per-prompt routing is on. */
	enabled: boolean;
	/** Latest mode is on (follow the newest version of the selected model). */
	latest?: boolean;
	paused: boolean;
	tier?: Tier;
	model?: { provider: string; id: string };
	thinking?: string;
	escalated: boolean;
	thinkingPinned: boolean;
	/** Show `provider/` before the model id (when routing may leave the provider). */
	showProvider: boolean;
}

const TIER_COLOR: Record<Tier, Color> = { fast: "success", default: "accent", strong: "warning" };

const THINKING_COLOR: Record<Thinking, Color> = {
	off: "thinkingOff", minimal: "thinkingMinimal", low: "thinkingLow", medium: "thinkingMedium",
	high: "thinkingHigh", xhigh: "thinkingXhigh", max: "thinkingMax",
};

export function statusText(s: StatusState, paint: Paint): string | undefined {
	if (!s.enabled && !s.latest) return undefined;
	const label = paint("accent", "auto");
	const mode = !s.enabled ? paint("success", "⇡ latest")
		: s.paused ? paint("muted", "⏸ manual")
		: s.tier ? paint(TIER_COLOR[s.tier], `● ${s.tier}`)
		: paint("dim", "○ ready");
	const parts = [`${label} ${mode}`];
	if (s.model) {
		const name = s.showProvider ? `${paint("dim", `${s.model.provider}/`)}${paint("text", s.model.id)}` : paint("text", s.model.id);
		let detail = name;
		if (s.thinking) {
			const color = THINKING_COLOR[s.thinking as Thinking] ?? "muted";
			const marks = (s.escalated ? " ↑" : "") + (s.thinkingPinned ? " (pinned)" : "");
			detail += `${paint("dim", " · ")}${paint(color, s.thinking)}${marks ? paint("dim", marks) : ""}`;
		}
		parts.push(detail);
	}
	return parts.join("  ");
}
