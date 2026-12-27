// Discovering a LiteLLM proxy's models, a port of the pi extension's `src/discover.ts` reduced to its core: the
// proxy's three read-only endpoints are asked, their routes merged, and each chat route mapped to a pi-ai model
// definition. Left out of the port: the models.dev public catalog, wildcard family evidence, the proxy version probe
// and its per-model reasoning quirks, and the Responses API preference — every model speaks OpenAI chat completions,
// which a LiteLLM route always accepts. Paused and blocked deployments publish nothing, as in the original.

import type { Api, Model } from "@earendil-works/pi-roam/v1";
import { invalid } from "@earendil-works/pi-roam/v1";
import { LITELLM_PROVIDER_NAME, LITELLM_PROVIDER_TYPE } from "./contract.ts";

/** How long one endpoint's answer may take. */
const FETCH_TIMEOUT_MS = 20_000;

/** A model whose route tells no limits gets these (the original extension defaults the same way, with a warning). */
export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_TOKENS = 8_192;

/** The `mode`s of a route chat agents use; every other mode (image, audio, embeddings, …) publishes nothing. */
const CHAT_MODES: ReadonlySet<string> = new Set(["chat", "completion", "responses"]);

/** One endpoint's JSON answer, or why it has none (`undefined`: the proxy has no such endpoint for this key). */
type Fetched = { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly status: number };

/** One deployment's row of LiteLLM's `/model/info` (all fields optional: the proxy fills what it knows). */
export interface ModelInfoEntry {
	readonly model_name?: unknown;
	readonly model_info?: {
		readonly mode?: unknown;
		readonly blocked?: unknown;
		readonly max_input_tokens?: unknown;
		readonly max_output_tokens?: unknown;
		readonly input_cost_per_token?: unknown;
		readonly output_cost_per_token?: unknown;
		readonly cache_read_input_token_cost?: unknown;
		readonly input_cost_per_token_cached?: unknown;
		readonly cache_creation_input_token_cost?: unknown;
		readonly supports_reasoning?: unknown;
		readonly supports_vision?: unknown;
		readonly supports_prompt_caching?: unknown;
		readonly reasoning_effort_levels?: unknown;
		readonly supports_low_reasoning_effort?: unknown;
		readonly supports_medium_reasoning_effort?: unknown;
		readonly supports_high_reasoning_effort?: unknown;
	};
	readonly litellm_params?: {
		readonly model_info?: {
			readonly mode?: unknown;
			readonly blocked?: unknown;
			readonly max_input_tokens?: unknown;
			readonly max_output_tokens?: unknown;
			readonly input_cost_per_token?: unknown;
			readonly output_cost_per_token?: unknown;
			readonly cache_read_input_token_cost?: unknown;
			readonly input_cost_per_token_cached?: unknown;
			readonly cache_creation_input_token_cost?: unknown;
			readonly supports_reasoning?: unknown;
			readonly supports_vision?: unknown;
			readonly reasoning_effort_levels?: unknown;
		};
	};
}

/** One deployment's pricing in a routing group's `/model_group/info` row (`costs`: per-token USD). */
export interface RoutingGroupPricing {
	readonly provider?: unknown;
	readonly costs?: Readonly<Record<string, unknown>>;
}

/** One routing group's row of LiteLLM's `/model_group/info` (a deployment merge the proxy makes itself). */
export interface ModelGroupInfoEntry {
	readonly model_group?: unknown;
	readonly mode?: unknown;
	readonly max_input_tokens?: unknown;
	readonly max_output_tokens?: unknown;
	readonly input_cost_per_token?: unknown;
	readonly output_cost_per_token?: unknown;
	readonly deployment_pricing?: readonly RoutingGroupPricing[] | null;
	readonly supports_reasoning?: unknown;
	readonly supports_vision?: unknown;
}

/** One row of LiteLLM's `/v1/models`. */
export interface ModelsListEntry {
	readonly id?: unknown;
}

/** What a route's rows say, merged: the widest limits, any capability flag, the first cost known. */
interface RouteFacts {
	contextWindow?: number;
	maxTokens?: number;
	inputCost?: number;
	outputCost?: number;
	cacheReadCost?: number;
	cacheWriteCost?: number;
	reasoning: boolean;
	vision: boolean;
}

/** `input` as a LiteLLM root address (no trailing slash, no `/v1` suffix); throws `invalid` when it is no http(s) URL. */
export function normalizeBaseUrl(input: string): string {
	let text = input.trim();
	if (!/^https?:\/\//i.test(text)) text = `https://${text}`;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw invalid("args", `litellm.proxy: ${input} is no http(s) address`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw invalid("args", `litellm.proxy: ${input} is no http(s) address`);
	}
	let root = url.origin + url.pathname.replace(/\/+$/, "");
	if (root.endsWith("/v1")) root = root.slice(0, -"/v1".length);
	return root;
}

/**
 * The proxy's chat models as pi-ai definitions: `/model/info`'s deployments (its richest rows), the routing groups of
 * `/model_group/info` it has no deployment for, and `/v1/models`' ids nothing else lists (a wildcard route's
 * expansions; each a fallback definition). Endpoints the key may not read (a virtual key without model info rights,
 * say) are skipped; all three failing throws. `key` may be "" (an open proxy).
 */
export async function discoverModels(
	baseUrl: string,
	key: string,
	fetchFn: typeof fetch = fetch,
): Promise<Model<Api>[]> {
	const root = normalizeBaseUrl(baseUrl);
	const [info, groups, list] = await Promise.all([
		fetchJson(`${root}/model/info`, key, fetchFn),
		fetchJson(`${root}/model_group/info`, key, fetchFn),
		fetchJson(`${root}/v1/models`, key, fetchFn),
	]);
	if (!info.ok && !groups.ok && !list.ok) {
		throw new Error(
			`litellm.proxy: no endpoint of ${root} answered (statuses ${info.status}, ${groups.status}, ${list.status})`,
		);
	}
	const infoEntries = info.ok ? arrayField(info.data, "data") : [];
	const groupEntries = groups.ok ? arrayField(groups.data, "data") : [];
	const listed = list.ok ? arrayField(list.data, "data") : [];
	return modelsFromDiscovery(
		root,
		infoEntries as readonly ModelInfoEntry[],
		groupEntries as readonly ModelGroupInfoEntry[],
		listed as readonly ModelsListEntry[],
	);
}

/** The merge of the three endpoints' rows, pure (tested without a proxy). */
export function modelsFromDiscovery(
	root: string,
	infoEntries: readonly ModelInfoEntry[],
	groupEntries: readonly ModelGroupInfoEntry[],
	listed: readonly ModelsListEntry[],
): Model<Api>[] {
	const routes = new Map<string, RouteFacts>();
	for (const entry of infoEntries) {
		const route = wireString(entry.model_name);
		// A wildcard route is not addressable; `/v1/models` publishes its expansions. A blocked or paused deployment
		// publishes nothing.
		if (route === undefined || route.includes("*") || blocked(entry)) continue;
		const facts = factsOf(entry.model_info ?? {}, entry.litellm_params?.model_info ?? {});
		if (facts === undefined) continue;
		merge(routes, route, facts);
	}
	for (const entry of groupEntries) {
		const route = wireString(entry.model_group);
		if (route === undefined || route.includes("*")) continue;
		const mode = wireString(entry.mode);
		if (mode !== undefined && !CHAT_MODES.has(mode)) continue;
		const costs = {
			inputCost: routingGroupCost(entry, "input_cost_per_token", false),
			outputCost: routingGroupCost(entry, "output_cost_per_token", false),
			cacheReadCost: routingGroupCost(entry, "cache_read_input_token_cost", true),
			cacheWriteCost: routingGroupCost(entry, "cache_creation_input_token_cost", true),
		};
		const found = routes.get(route);
		if (found !== undefined) {
			// A deployment's row wins; the group only fills costs the deployment rows did not state.
			found.inputCost ??= costs.inputCost;
			found.outputCost ??= costs.outputCost;
			found.cacheReadCost ??= costs.cacheReadCost;
			found.cacheWriteCost ??= costs.cacheWriteCost;
			continue;
		}
		routes.set(route, {
			contextWindow: wireNumber(entry.max_input_tokens),
			maxTokens: wireNumber(entry.max_output_tokens),
			...costs,
			reasoning: entry.supports_reasoning === true,
			vision: entry.supports_vision === true,
		});
	}
	for (const entry of listed) {
		const id = wireString(entry.id);
		if (id === undefined || id.includes("*") || routes.has(id)) continue;
		routes.set(id, { reasoning: false, vision: false });
	}
	return [...routes].map(([route, facts]) => modelOf(root, route, facts));
}

/** `facts` merged into `routes[route]` (several deployments behind one callable name). */
function merge(routes: Map<string, RouteFacts>, route: string, facts: RouteFacts): void {
	const found = routes.get(route);
	if (found === undefined) {
		routes.set(route, facts);
		return;
	}
	found.contextWindow = widest(found.contextWindow, facts.contextWindow);
	found.maxTokens = widest(found.maxTokens, facts.maxTokens);
	found.inputCost ??= facts.inputCost;
	found.outputCost ??= facts.outputCost;
	found.cacheReadCost ??= facts.cacheReadCost;
	found.cacheWriteCost ??= facts.cacheWriteCost;
	found.reasoning ||= facts.reasoning;
	found.vision ||= facts.vision;
}

/** The wider of two limits, either possibly unknown. */
function widest(a: number | undefined, b: number | undefined): number | undefined {
	if (a === undefined) return b;
	if (b === undefined) return a;
	return Math.max(a, b);
}

/** One deployment's facts from its `/model/info` row (`fallback`: LiteLLM's nested copy); `undefined` for a non-chat mode. */
function factsOf(
	info: NonNullable<ModelInfoEntry["model_info"]>,
	fallback: NonNullable<NonNullable<ModelInfoEntry["litellm_params"]>["model_info"]>,
): RouteFacts | undefined {
	const mode = wireString(info.mode) ?? wireString(fallback.mode);
	if (mode !== undefined && !CHAT_MODES.has(mode)) return undefined;
	const reasoningLevels = Array.isArray(info.reasoning_effort_levels) && info.reasoning_effort_levels.length > 0;
	return {
		contextWindow: wireNumber(info.max_input_tokens) ?? wireNumber(fallback.max_input_tokens),
		maxTokens: wireNumber(info.max_output_tokens) ?? wireNumber(fallback.max_output_tokens),
		inputCost: wireNumber(info.input_cost_per_token) ?? wireNumber(fallback.input_cost_per_token),
		outputCost: wireNumber(info.output_cost_per_token) ?? wireNumber(fallback.output_cost_per_token),
		cacheReadCost:
			wireNumber(info.cache_read_input_token_cost) ??
			wireNumber(info.input_cost_per_token_cached) ??
			wireNumber(fallback.cache_read_input_token_cost) ??
			wireNumber(fallback.input_cost_per_token_cached),
		cacheWriteCost:
			wireNumber(info.cache_creation_input_token_cost) ?? wireNumber(fallback.cache_creation_input_token_cost),
		reasoning:
			info.supports_reasoning === true ||
			fallback.supports_reasoning === true ||
			reasoningLevels ||
			info.supports_low_reasoning_effort === true ||
			info.supports_medium_reasoning_effort === true ||
			info.supports_high_reasoning_effort === true,
		vision: info.supports_vision === true || fallback.supports_vision === true,
	};
}

/**
 * `field`'s per-token rate for routing group `entry`; `cache` fields come only from `deployment_pricing` (LiteLLM
 * reports no top-level cache rate). A member that omits a cache rate is billed at its input rate (never understate),
 * and the rate is unknown unless every member states it. The top-level input and output rates are the group's widest.
 */
function routingGroupCost(entry: ModelGroupInfoEntry, field: string, cache: boolean): number | undefined {
	if (!cache) {
		const direct =
			field === "input_cost_per_token"
				? wireNumber(entry.input_cost_per_token)
				: wireNumber(entry.output_cost_per_token);
		if (direct !== undefined) return direct;
	}
	const pricing: readonly RoutingGroupPricing[] = Array.isArray(entry.deployment_pricing)
		? entry.deployment_pricing
		: [];
	if (pricing.length === 0) return undefined;
	const rates = pricing.map((member) => {
		const costs = member.costs;
		if (typeof costs !== "object" || costs === null) return undefined;
		const rate = wireNumber(costs[field]);
		if (rate !== undefined) return rate;
		return cache ? wireNumber(costs.input_cost_per_token) : undefined;
	});
	return rates.every((rate): rate is number => rate !== undefined) ? Math.max(...rates) : undefined;
}

/** Whether the deployment is blocked (or paused: LiteLLM marks a paused one's row blocked to callers). */
function blocked(entry: ModelInfoEntry): boolean {
	return (
		entry.model_info?.blocked === true ||
		(entry.litellm_params?.model_info as { blocked?: unknown } | undefined)?.blocked === true
	);
}

/** Route `route`'s pi-ai definition: OpenAI chat completions through the proxy, costs from per-token to per-million. */
function modelOf(root: string, route: string, facts: RouteFacts): Model<Api> {
	return {
		id: route,
		name: route,
		api: "openai-completions",
		provider: LITELLM_PROVIDER_TYPE as string,
		baseUrl: `${root}/v1`,
		input: facts.vision ? ["text", "image"] : ["text"],
		reasoning: facts.reasoning,
		contextWindow: facts.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
		maxTokens: facts.maxTokens ?? DEFAULT_MAX_TOKENS,
		cost: {
			input: perMillion(facts.inputCost),
			output: perMillion(facts.outputCost),
			cacheRead: perMillion(facts.cacheReadCost),
			cacheWrite: perMillion(facts.cacheWriteCost),
		},
	};
}

/** A per-token cost as pi-ai carries it (per million tokens; unknown: none). */
function perMillion(perToken: number | undefined): number {
	return perToken === undefined ? 0 : perToken * 1_000_000;
}

/** `data`'s array field `field`, or none. */
function arrayField(data: unknown, field: string): readonly unknown[] {
	if (typeof data !== "object" || data === null) return [];
	const value = (data as Record<string, unknown>)[field];
	return Array.isArray(value) ? value : [];
}

/** A wire value as a non-empty string, else `undefined`. */
function wireString(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

/** A wire value as a positive finite number, else `undefined`. */
function wireNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** One GET of a discovery endpoint, its key as bearer; never throws (its status stands for it). */
async function fetchJson(url: string, key: string, fetchFn: typeof fetch): Promise<Fetched> {
	try {
		const response = await fetchFn(url, {
			headers: {
				accept: "application/json",
				...(key === "" ? {} : { authorization: `Bearer ${key}` }),
			},
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!response.ok) return { ok: false, status: response.status };
		return { ok: true, data: (await response.json()) as unknown };
	} catch {
		return { ok: false, status: 0 };
	}
}

/** The name shown for the provider (used by messages and the worker's provider). */
export const PROVIDER_NAME = LITELLM_PROVIDER_NAME;
