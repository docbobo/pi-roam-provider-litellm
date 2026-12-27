// The LiteLLM provider kind on a session's worker: its request code sends each request through pi-ai's OpenAI code
// of its model's API (chat completions today; responses kept for the definitions that one day ask for it). The
// worker never holds the proxy's key: each request's auth comes from the server (`authorize`).

import type { Api, Provider } from "@earendil-works/pi-roam/v1";
import { defineFacet, PluginError } from "@earendil-works/pi-roam/v1";
import { openAICompletionsApi, openAIResponsesApi, type ProviderStreams } from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { LITELLM_PROVIDER_NAME, LITELLM_PROVIDER_TYPE, LiteLLMProvider } from "./contract.ts";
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
		stream: (model, context, options) => of(model.api).stream(model, context, options),
		streamSimple: (model, context, options) => of(model.api).streamSimple(model, context, options),
	};
}
