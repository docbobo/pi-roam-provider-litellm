// The LiteLLM provider kind on the server: each provider's address and sign-in token (a `details` value, written at
// the make's sign-in and at Sign in again), its discovered models (a `catalog` value: the models, when they were last
// discovered, the last failure), and its `ModelProvider` implementation.
// `authorize` reads the sign-in's key from Secrets and answers it with the address's /v1, for a session's agents
// (Use); `refreshModels` and `signInAgain` discover again / replace the sign-in (Manage); `models`, `info`,
// `modelsRefreshedAt` and `promptCache` are read like every provider's. A discovery that fails keeps the last models
// and records its problem: the Settings face shows it, a request keeps working with the models there are.

import {
	type Api,
	arr,
	type Ctx,
	defineFacet,
	epochOf,
	type IdOf,
	invalid,
	type JsonValue,
	type Model,
	method,
	nullable,
	num,
	obj,
	opt,
	PersonId,
	type PiRoamPrincipal,
	PluginError,
	type Reference,
	type Schema,
	str,
	ThingId,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import {
	DEFAULT_PROMPT_CACHE,
	type ModelCatalog,
	ModelCatalog as ModelCatalogSchema,
	ModelId,
	type ModelProviderInfo,
	type ModelsRefreshedAt,
	ModelsRefreshedAt as ModelsRefreshedAtSchema,
	PromptCache,
} from "@earendil-works/pi-roam/v1/providers";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { type CredentialFlow, CredentialFlows, saveSignInCredential } from "@earendil-works/pi-roam/v1/server/auth";
import {
	type ModelDefinitionSource,
	ModelDefinitions,
	ModelRows,
	modelDefinition,
	modelInfo,
	modelRows,
	setPromptCache,
} from "@earendil-works/pi-roam/v1/server/providers";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { LITELLM_PROVIDER_NAME, LITELLM_PROVIDER_TYPE, LiteLLMProvider } from "./contract.ts";
import { discoverModels, normalizeBaseUrl } from "./discover.ts";
import { messages } from "./messages.ts";
import { proxyPlugin } from "./plugin.ts";

/** A provider kind's thing id, from a local's plain one. */
type ProviderThing = IdOf<typeof LiteLLMProvider>;

/** A provider's address and its sign-in's Secrets token, per thing (`undefined` token: an open proxy, no key). */
const DetailsValue = proxyPlugin.thingValue(LiteLLMProvider, "details", {
	version: 1,
	schema: obj({ baseUrl: str(), token: opt(str()) }),
	empty: { baseUrl: "" },
});

/** A provider's catalog as stored: the models of its last successful discovery (pi-ai definitions, plain JSON:
 * `modelDefinition` makes them so; the schema checks rows only), when it ran, and the last failure's. */
const CatalogStored = obj({
	models: arr(unknown()),
	refreshedAt: nullable(num()),
	problem: nullable(str()),
	failedAt: nullable(num()),
});
type StoredCatalog = {
	models: JsonValue[];
	refreshedAt: number | null;
	problem: string | null;
	failedAt: number | null;
};

/** A provider's models (`undefined` values dropped, as pi-ai's definitions carry them), per thing. */
const CatalogValue = proxyPlugin.thingValue(LiteLLMProvider, "catalog", {
	version: 1,
	// The models are pi-ai definitions, plain JSON (`modelDefinition` makes them so); the row is checked as read.
	schema: CatalogStored as unknown as Schema<StoredCatalog>,
	empty: { models: [], refreshedAt: null, problem: null, failedAt: null },
});

/** The stored models, as pi-ai definitions (what `discoverModels` wrote). */
function storedModels(now: StoredCatalog): Model<Api>[] {
	return now.models as unknown as Model<Api>[];
}

/** The provider's prompt cache settings: pi's defaults until its Manage changes them. */
const PromptCacheValue = proxyPlugin.thingValue(LiteLLMProvider, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

/** The kind's credential flow, named as the kind (the sign-in form asks its one prompt: the key). */
const FLOW = flowOf(LiteLLMProvider);

/**
 * A provider's catalog on the server: its models as the `models` list's rows (`rows`), whether they can be listed
 * (`catalog`: the last refresh's failure), when they were last discovered (`refreshedAt`: `never` until the first
 * discovery), its address and sign-in token for its own object's `authorize` (`details`), a model's definition
 * (`null`: not offered), a discovery now (`refresh`, with the failure's words when it fails), and a new sign-in's
 * adoption (`signIn`). Server code of this plugin only.
 */
const ProxyCatalog = proxyPlugin.local("proxy-catalog", {
	version: 1,
	params: { thing: ThingId },
	members: {
		rows: ModelRows,
		catalog: ModelCatalogSchema,
		refreshedAt: ModelsRefreshedAtSchema,
		details: obj({ baseUrl: str(), token: opt(str()) }),
		definition: method(obj({ model: ModelId }), unknown()),
		refresh: method(obj({})),
		signIn: method(obj({ attempt: AttemptId, person: PersonId })),
	},
});

/** The key of the sign-in Secrets token `token` holds ("" for an open proxy's `none`). */
function keyOf(
	secrets: Reference<typeof Secrets>,
	thing: ThingId,
	token: string,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<string> {
	return withSecret(
		secrets,
		{ thing, token },
		(bytes) => {
			const credential: unknown = JSON.parse(new TextDecoder().decode(bytes));
			if (typeof credential !== "object" || credential === null || !("type" in credential))
				throw invalid("args", "litellm.proxy: the stored credential is no JSON object");
			const { type } = credential as { type: string };
			if (type === "none") return "";
			if (type !== "api_key" || !("key" in credential)) throw invalid("args", `litellm.proxy: no key for ${type}`);
			const { key } = credential as { key: unknown };
			if (typeof key !== "string") throw invalid("args", "litellm.proxy: the stored key is no string");
			return key;
		},
		ctx,
	);
}

/** The refusal of a refresh whose discovery failed, in the providers plugin's words every Refresh models shows. */
function refreshFailed(cause: unknown): PluginError {
	const details = cause instanceof Error ? cause.message : String(cause);
	return new PluginError("failed", `litellm.proxy: discovery failed: ${details}`, {
		message: messages.message("catalogFailed"),
	});
}

export default defineFacet((host, self) => {
	host.serve(ProxyCatalog, ({ thing }, own) => {
		const id = thing as ProviderThing;
		const stored = CatalogValue.at(own, id);
		const details = DetailsValue.at(own, id);
		// A member's `own.get` runs only while the factory declares it: bound here, used in the methods.
		const secrets = own.get(Secrets, {});
		const infos = own.derive([stored.value], ([now]) => storedModels(now).map(modelInfo));
		/** Discovers the proxy's models now; a failure is recorded on the catalog and refused with its words. */
		const refresh = async (ctx: Ctx<PiRoamPrincipal>): Promise<null> => {
			const { baseUrl, token } = details.value.value;
			if (baseUrl === "") throw invalid("args", "litellm.proxy: the provider is not set up");
			const key = token === undefined ? "" : await keyOf(secrets, thing, token, ctx);
			try {
				const models = await discoverModels(baseUrl, key);
				await stored.update(
					(): StoredCatalog => ({
						models: models.map((model) => modelDefinition(model)),
						refreshedAt: Date.now(),
						problem: null,
						failedAt: null,
					}),
					ctx,
				);
				return null;
			} catch (cause) {
				const problem = cause instanceof Error ? cause.message : String(cause);
				await stored.update((now): StoredCatalog => ({ ...now, problem, failedAt: Date.now() }), ctx);
				throw refreshFailed(cause);
			}
		};
		// A discovery runs at the make, on Refresh models and at a sign-in; the list keeps until then.
		return {
			rows: modelRows(own, infos),
			catalog: own.derive([stored.value], ([now]): ModelCatalog => {
				if (now.problem === null) return { kind: "listed" };
				return { kind: "failed", message: messages.message("catalogFailed"), details: now.problem };
			}),
			refreshedAt: own.derive(
				[stored.value],
				([now]): ModelsRefreshedAt =>
					now.refreshedAt === null ? { kind: "never" } : { kind: "refreshed", at: epochOf(now.refreshedAt) },
			),
			details: own.derive([details.value], ([now]) => now),
			definition: async ({ model }) => {
				const found = storedModels(stored.value.value).find((offered) => offered.id === model);
				// The definitions are plain JSON (`modelDefinition` makes them so).
				return found === undefined ? null : modelDefinition(found);
			},
			refresh: (_args, ctx) => refresh(ctx),
			signIn: async ({ attempt, person }, ctx) => {
				// Adopts the attempt and stores the key under the provider, bound to it ("" kept: an open proxy).
				const { token } = await saveSignInCredential(
					{ attempt, flow: FLOW, person, thing, binding: "unbound" },
					(credential: unknown) => ({ value: credential, metadata: null }),
					ctx,
				);
				await details.update((now) => ({ ...now, token }), ctx);
				// The new key's models are discovered with the caller waiting: its failure is the sign-in's answer.
				await refresh(ctx);
				return null;
			},
		};
	});
	thingServer(host, LiteLLMProvider, {
		values: [DetailsValue, CatalogValue, PromptCacheValue],
		/** A make signs in with it: the address is checked, the attempt's key stored, before the commit. */
		making: async ({ thing, input, by }, ctx) => {
			if (by.kind !== "person" || by.person === undefined)
				throw invalid("args", "litellm.proxy: a person makes a LiteLLM provider", {
					message: messages.message("signInNeeded"),
				});
			let baseUrl: string;
			try {
				baseUrl = normalizeBaseUrl(input.baseUrl);
			} catch {
				throw invalid("args", `litellm.proxy: no http(s) address: ${input.baseUrl}`, {
					message: messages.message("addressInvalid"),
				});
			}
			const attempt = input.attempt;
			if (attempt === undefined)
				throw invalid("args", "litellm.proxy: a LiteLLM provider is made signed in", {
					message: messages.message("signInNeeded"),
				});
			const { token } = await saveSignInCredential(
				{ attempt, flow: FLOW, person: by.person, thing, binding: "unbound" },
				(credential: unknown) => ({ value: credential, metadata: null }),
				ctx,
			);
			await DetailsValue.start(thing, { baseUrl, token }, ctx);
		},
		/** The first discovery right after the make; its failure is recorded on the catalog, not the make's. */
		made: async ({ thing }, ctx) => {
			try {
				await (await ctx.get(ProxyCatalog, { thing })).refresh({}, ctx);
			} catch {
				// The catalog carries the failure (the Settings face shows it); the made provider stands.
			}
		},
		implement: ({ thing, caller, self: object }) => {
			const catalog = object.get(ProxyCatalog, { thing });
			const promptCache = PromptCacheValue.at(object, thing);
			return {
				info: object.derive(
					[catalog.catalog],
					([now]): ModelProviderInfo => ({
						providerType: LITELLM_PROVIDER_TYPE,
						providerName: LITELLM_PROVIDER_NAME,
						method: "api_key",
						status: "signedIn",
						catalog: now,
					}),
				),
				// Read whole: a model list shows every model of its provider.
				models: object.list("models", catalog.rows).value,
				authorize: async (_args, ctx) => {
					const { baseUrl, token } = catalog.details.value;
					if (baseUrl === "")
						throw new PluginError("not-signed-in", "litellm.proxy: the provider is not signed in", {
							message: messages.message("notSignedIn"),
						});
					return {
						auth: {
							apiKey: token === undefined ? "" : await keyOf(await ctx.get(Secrets, {}), thing, token, ctx),
							baseUrl: `${baseUrl}/v1`,
						},
						source: "API key",
					};
				},
				signInAgain: async ({ attempt }, ctx) => {
					if (caller.kind !== "person" || caller.person === undefined)
						throw invalid("args", "litellm.proxy: a person signs in to LiteLLM", {
							message: messages.message("noAttempt"),
						});
					await catalog.signIn({ attempt, person: caller.person }, ctx);
					return null;
				},
				// A member is a derive (the reference's member is the other object's).
				modelsRefreshedAt: object.derive([catalog.refreshedAt], ([at]) => at),
				refreshModels: (_args, ctx) => catalog.refresh({}, ctx),
				promptCache: promptCache.value,
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
			};
		},
	});
	// The kind's model definitions: model `model` of provider `thing` as offered now (`undefined`: not offered).
	self.contribute(ModelDefinitions, [
		{
			kind: LiteLLMProvider.name,
			definition: async (thing, model, ctx) =>
				(await (await ctx.get(ProxyCatalog, { thing })).definition({ model }, ctx)) as JsonValue | undefined,
		} satisfies ModelDefinitionSource,
	]);
	// The kind's sign-in: one prompt, the proxy's API key (empty allowed: an open proxy), stored on Sign in.
	self.contribute(CredentialFlows, [litellmFlow()]);
});

/** The kind's `CredentialFlow`: one method, the key the person types (empty allowed: an open proxy). */
function litellmFlow(): CredentialFlow {
	return {
		flow: FLOW,
		methods: [{ method: "api_key", label: messages.message("kindTitle") }],
		// Its one failure is the person's own cancel: nothing of a provider's to keep out.
		failures: "own",
		run: async (interaction) => {
			const key = await interaction.prompt({
				type: "secret",
				message: "API key (leave empty for a proxy without one)",
			});
			// pi-ai's API key credential, JSON.
			return { type: "api_key", key };
		},
	};
}
