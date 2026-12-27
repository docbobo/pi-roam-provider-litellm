// The LiteLLM provider kind on a session's worker: its request code sends each request through pi-ai's OpenAI code
// of its model's API (chat completions today; responses kept for the definitions that one day ask for it). The
// worker never holds the proxy's key: each request's auth comes from the server (`authorize`). Each request's billed
// cost, which LiteLLM reports in its `x-litellm-response-cost` header (non-streaming) or in the final usage chunk's
// `cost` (streaming), replaces pi-ai's catalog estimate on the final message (routing groups/auto-router aliases have
// no catalog rates, and LiteLLM's bill can differ from the table).

import { defineFacet, PluginError } from "@earendil-works/pi-roam/v1";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Model,
	openAICompletionsApi,
	openAIResponsesApi,
	type Provider,
	type ProviderResponse,
	type ProviderStreams,
	type StreamOptions,
} from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { LITELLM_PROVIDER_NAME, LITELLM_PROVIDER_TYPE, LiteLLMProvider } from "./contract.ts";
import { reportedCostOf, reportedCostOfEvent, withReportedCost } from "./cost.ts";
import { proxyPlugin } from "./plugin.ts";

/** The APIs the kind's model definitions may speak. */
type LiteLLMApi = "openai-completions" | "openai-responses";

/** pi-ai's request code of each, made at its first use. */
const FACTORIES: Record<LiteLLMApi, () => ProviderStreams> = {
	"openai-completions": openAICompletionsApi,
	"openai-responses": openAIResponsesApi,
};

export default defineFacet((_host, self) => {
	thingHarness(self, LiteLLMProvider);
	self.contribute(ModelProviderCode, [{ kind: LiteLLMProvider.name, load: async () => litellmProvider() }]);
});

/**
 * The kind's request code: pi-ai's provider shape whose requests go through the code of their model's API. It lists
 * no models and resolves no auth of its own: the held provider gives both.
 */
function litellmProvider(): Provider {
	const made = new Map<LiteLLMApi, ProviderStreams>();
	const of = (api: Api): ProviderStreams => {
		if (api !== "openai-completions" && api !== "openai-responses") {
			throw new PluginError(proxyPlugin.id("no-code"), `litellm.proxy: no request code for the API ${api}`);
		}
		const key = api as LiteLLMApi;
		let found = made.get(key);
		if (found === undefined) {
			found = FACTORIES[key]();
			made.set(key, found);
		}
		return found;
	};
	return {
		id: LITELLM_PROVIDER_TYPE,
		name: LITELLM_PROVIDER_NAME,
		auth: { apiKey: { name: "API key", resolve: async () => undefined } },
		chatApis: ["openai-completions", "openai-responses"],
		getModels: () => [],
		stream: (model, context, options) =>
			reportingCost(model, options, (sent) => of(model.api).stream(model, context, sent)),
		streamSimple: (model, context, options) =>
			reportingCost(model, options, (sent) => of(model.api).streamSimple(model, context, sent)),
	};
}

/**
 * Runs `start` with options that record LiteLLM's reported cost — its `x-litellm-response-cost` header, or the
 * final usage chunk's `cost` on a stream — then forwards its events with a `done` message's `usage.cost` replaced by
 * that total when LiteLLM sent one.
 */
function reportingCost<O extends StreamOptions>(
	model: Model<Api>,
	options: O | undefined,
	start: (options: O) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	let reported: number | undefined;
	const givenResponse = options?.onResponse;
	const givenEvent = options?.onProviderStreamEvent;
	const sent = {
		...(options ?? {}),
		onResponse: async (response: ProviderResponse, seen: Model<Api>) => {
			reported = reportedCostOf(response.headers);
			await givenResponse?.(response, seen);
		},
		onProviderStreamEvent: async (data: unknown, seen: Model<Api>) => {
			const cost = reportedCostOfEvent(data);
			if (cost !== undefined) reported = cost;
			await givenEvent?.(data, seen);
		},
	} as O;
	const inner = start(sent);
	const out = createAssistantMessageEventStream();
	void (async () => {
		try {
			for await (const event of inner) {
				if (event.type === "done" && reported !== undefined) {
					out.push({ ...event, message: withReportedCost(event.message, reported) });
				} else {
					out.push(event);
				}
			}
			out.end();
		} catch (error) {
			const message: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "error",
				errorMessage: error instanceof Error ? error.message : String(error),
				timestamp: Date.now(),
			};
			out.push({ type: "error", reason: "error", error: message });
			out.end(message);
		}
	})();
	return out;
}
