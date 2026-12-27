// LiteLLM's actual billed cost is reported on its responses: `x-litellm-response-cost` on non-streaming
// responses, and a `usage.cost` (or `usage.response_cost`) field on the final usage chunk of a streaming
// response (LiteLLM omits the header on streams because headers are sent before the stream is consumed).
// pi-ai computes `usage.cost` from the model definition's `cost` table, which is zero for routing groups and
// LiteLLM auto-router aliases and may differ from what LiteLLM bills (routing, discounts). Like the original
// pi extension's `src/cost.ts`, capture LiteLLM's reported cost and replace the final message's cost with it,
// splitting the total over the token kinds proportionally to their counts (LiteLLM reports only the total).

import type { AssistantMessage } from "@earendil-works/pi-roam/v1/worker";

/** The response header LiteLLM sets for a request's billed cost on non-streaming responses (USD). */
export const RESPONSE_COST_HEADER = "x-litellm-response-cost";

/** A finite non-negative number as a cost, else `undefined`. */
function costNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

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

/** `usage`'s LiteLLM-reported cost, if any (`cost` on streaming chat completions, `response_cost` where LiteLLM uses it). */
function costInUsage(usage: unknown): number | undefined {
	if (typeof usage !== "object" || usage === null) return undefined;
	const record = usage as Record<string, unknown>;
	return costNumber(record.cost) ?? costNumber(record.response_cost);
}

/**
 * LiteLLM's billed cost carried by one raw provider stream event (USD): the final usage chunk of a streaming
 * response has `usage.cost` (or `usage.response_cost`), OpenAI chat completions or responses shaped.
 */
export function reportedCostOfEvent(event: unknown): number | undefined {
	if (typeof event !== "object" || event === null) return undefined;
	const record = event as Record<string, unknown>;
	const direct = costInUsage(record.usage);
	if (direct !== undefined) return direct;
	const response = record.response;
	return typeof response === "object" && response !== null
		? costInUsage((response as Record<string, unknown>).usage)
		: undefined;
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
