// The LiteLLM provider kind (`litellm.proxy.provider`): a LiteLLM proxy one signs in to with its address and a key.
// It implements the providers plugin's `ModelProvider` interface, so its models are offered to every session like a
// built-in provider's. Data only: every facet imports it.

import { editor, obj, opt, str } from "@earendil-works/pi-roam/v1";
import { AttemptId } from "@earendil-works/pi-roam/v1/auth";
import { ModelProvider, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { proxyPlugin } from "./plugin.ts";

/** The provider type the kind answers with (pi-ai has no LiteLLM provider of its own; the kind's worker code is). */
export const LITELLM_PROVIDER_TYPE = "litellm" as ProviderTypeId;

/** The provider's name for people. */
export const LITELLM_PROVIDER_NAME = "LiteLLM";

/**
 * A LiteLLM proxy as a model provider: its address and key are its sign-in's, its models the proxy's own. The
 * interface's ticks are all it has: Read, Manage (Refresh models, Sign in again, the prompt cache settings) and Use.
 */
export const LiteLLMProvider = proxyPlugin.thing("provider", {
	implements: ModelProvider,
	version: 2,
	make: { atLeast: editor, for: "people" },
	ticks: {},
	input: obj({
		/** The proxy's root address, as typed (the server normalizes it). */
		baseUrl: str({ min: 1, max: 4096 }),
		/** The finished sign-in's attempt; `making` refuses a make without one. */
		attempt: opt(AttemptId),
	}),
});
