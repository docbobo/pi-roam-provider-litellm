// LiteLLM's actual billed cost is the `x-litellm-response-cost` response header (USD). pi-ai computes
// `usage.cost` from the model definition's `cost` table, which is zero for routing groups/aliases and
// may differ from what LiteLLM bills (routing, discounts). Like the original pi extension's
// `src/cost.ts`, capture that header and replace the final message's cost with it, splitting the total
// over the token kinds proportionally to their counts (the header carries only the total).

import type { AssistantMessage } from "@earendil-works/pi-roam/v1/worker";

/** The response header LiteLLM sets for a request's billed cost (USD). */
export const RESPONSE_COST_HEADER = "x-litellm-response-cost";

/** LiteLLM's billed cost in `headers` (USD), or `undefined` when absent or not a finite non-negative number. */
export function reportedCostOf(headers: Readonly<Record<string, string>> | undefined): number | undefined {
	if (headers === undefined) return undefined;
	for (const [name, value] of Object.entries(headers)) {
		if (name.toLowerCase() !== RESPONSE_COST_HEADER) continue;
		const cost = Number.parseFloat(value);
		return Number.isFinite(cost) && cost >= 0 ? cost : undefined;
	}
	return undefined;
}

/**
 * `message` with its `usage.cost` replaced by LiteLLM's reported `total` (USD), split over the token kinds
 * proportionally to their counts; `totalFromProvider` marks it as the billed amount rather than pi-ai's estimate.
 */
export function withReportedCost(message: AssistantMessage, total: number): AssistantMessage {
	const { usage } = message;
	const totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	const fraction = (tokens: number): number => (totalTokens > 0 ? tokens / totalTokens : 0);
	return {
		...message,
		usage: {
			...usage,
			cost: {
				input: total * fraction(usage.input),
				output: total * fraction(usage.output),
				cacheRead: total * fraction(usage.cacheRead),
				cacheWrite: total * fraction(usage.cacheWrite),
				total,
				totalFromProvider: true,
			},
		},
	};
}
