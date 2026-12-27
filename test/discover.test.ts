// The discovery's pure core: address normalization, the three endpoints' merge, and the pi-ai definitions each
// route becomes (ports of the original extension's cases, minus the catalogs and protocol probing it does beyond).

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_MAX_TOKENS,
	discoverModels,
	modelsFromDiscovery,
	normalizeBaseUrl,
} from "../discover.ts";

it("normalizes a proxy address: scheme guessed, trailing slashes and /v1 dropped", () => {
	assert.equal(normalizeBaseUrl("http://localhost:4000"), "http://localhost:4000");
	assert.equal(normalizeBaseUrl("http://localhost:4000/"), "http://localhost:4000");
	assert.equal(normalizeBaseUrl("localhost:4000/v1"), "https://localhost:4000");
	assert.equal(normalizeBaseUrl("https://proxy.example.com/litellm/v1/"), "https://proxy.example.com/litellm");
	assert.equal(normalizeBaseUrl("  https://proxy.example.com:4000  "), "https://proxy.example.com:4000");
});

it("refuses an address that is no http(s) URL", () => {
	assert.throws(() => normalizeBaseUrl("not a url"), { code: "invalid" });
	assert.throws(() => normalizeBaseUrl(""), { code: "invalid" });
});

it("maps a /model/info deployment to a chat-completions definition with its limits, costs and capabilities", () => {
	const models = modelsFromDiscovery(
		"http://proxy:4000",
		[
			{
				model_name: "claude-sonnet",
				model_info: {
					mode: "chat",
					max_input_tokens: 200_000,
					max_output_tokens: 64_000,
					input_cost_per_token: 0.000_003,
					output_cost_per_token: 0.000_015,
					cache_read_input_token_cost: 0.000_000_3,
					supports_reasoning: true,
					supports_vision: true,
				},
			},
		],
		[],
		[],
	);
	assert.equal(models.length, 1);
	assert.deepEqual(models[0], {
		id: "claude-sonnet",
		name: "claude-sonnet",
		api: "openai-completions",
		provider: "litellm",
		baseUrl: "http://proxy:4000/v1",
		input: ["text", "image"],
		reasoning: true,
		contextWindow: 200_000,
		maxTokens: 64_000,
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
	});
});

it("skips blocked (paused) deployments, non-chat modes and wildcard routes", () => {
	const models = modelsFromDiscovery(
		"http://proxy:4000",
		[
			{ model_name: "paused-model", model_info: { mode: "chat", blocked: true } },
			{ model_name: "dall-e-3", model_info: { mode: "image_generation" } },
			{ model_name: "openrouter/*", model_info: { mode: "chat" } },
			{ model_name: "kept", model_info: { mode: "chat" } },
		],
		[],
		[],
	);
	assert.deepEqual(
		models.map(({ id }) => id),
		["kept"],
	);
});

it("merges several deployments behind one route: the widest limits, any capability, the first cost", () => {
	const models = modelsFromDiscovery(
		"http://proxy:4000",
		[
			{
				model_name: "gpt",
				model_info: { mode: "chat", max_input_tokens: 100_000, input_cost_per_token: 0.000_001 },
			},
			{
				model_name: "gpt",
				model_info: { mode: "chat", max_input_tokens: 200_000, max_output_tokens: 32_000, supports_vision: true },
			},
		],
		[],
		[],
	);
	assert.equal(models.length, 1);
	assert.equal(models[0]!.contextWindow, 200_000);
	assert.equal(models[0]!.maxTokens, 32_000);
	// 0.000_001 per token is $1 per million tokens.
	assert.equal(models[0]!.cost.input, 1);
	assert.deepEqual(models[0]!.input, ["text", "image"]);
});

it("reads LiteLLM's nested model_info copy when the flat row lacks a field", () => {
	const models = modelsFromDiscovery(
		"http://proxy:4000",
		[
			{
				model_name: "routed",
				model_info: { mode: "chat" },
				litellm_params: {
					model_info: {
						max_input_tokens: 64_000,
						supports_reasoning: true,
						cache_read_input_token_cost: 0.000_000_4,
						cache_creation_input_token_cost: 0.000_000_5,
					},
				},
			},
		],
		[],
		[],
	);
	assert.equal(models[0]!.contextWindow, 64_000);
	assert.equal(models[0]!.reasoning, true);
	assert.ok(Math.abs(models[0]!.cost.cacheRead - 0.4) < 1e-9);
	assert.ok(Math.abs(models[0]!.cost.cacheWrite - 0.5) < 1e-9);
});

it("prices a routing group from deployment_pricing and fills a deployment route's missing costs", () => {
	const models = modelsFromDiscovery(
		"http://proxy:4000",
		[
			{
				model_name: "lite-auto",
				model_info: { mode: "chat", max_input_tokens: 1_024_000, max_output_tokens: 128_000 },
			},
			{
				model_name: "priced",
				model_info: {
					mode: "chat",
					input_cost_per_token: 0.000_001,
					output_cost_per_token: 0.000_002,
					cache_creation_input_token_cost: 0.000_001_5,
				},
			},
		],
		[
			{
				model_group: "lite-auto",
				mode: "chat",
				input_cost_per_token: null,
				output_cost_per_token: null,
				deployment_pricing: [
					{
						provider: "openai",
						costs: {
							input_cost_per_token: 0.000_002,
							output_cost_per_token: 0.000_01,
							cache_read_input_token_cost: 0.000_000_5,
						},
					},
					{
						provider: "anthropic",
						costs: {
							input_cost_per_token: 0.000_004,
							output_cost_per_token: 0.000_02,
							cache_read_input_token_cost: 0.000_001,
						},
					},
				],
			},
			{
				model_group: "priced",
				mode: "chat",
				input_cost_per_token: 0.000_009,
				deployment_pricing: [
					{
						provider: "some-provider",
						costs: { input_cost_per_token: 0.000_009, output_cost_per_token: 0.000_03 },
					},
				],
			},
		],
		[],
	);
	const byId = new Map(models.map((model) => [model.id, model]));
	const auto = byId.get("lite-auto")!;
	// The deployment row's limits win; the group's deployment_pricing supplies the widest rates.
	assert.equal(auto.contextWindow, 1_024_000);
	assert.equal(auto.maxTokens, 128_000);
	assert.deepEqual(auto.cost, { input: 4, output: 20, cacheRead: 1, cacheWrite: 4 });

	const priced = byId.get("priced")!;
	// A deployment's own rate wins; the group only fills the deployment's missing cache-read rate.
	assert.deepEqual(priced.cost, { input: 1, output: 2, cacheRead: 9, cacheWrite: 1.5 });
});

it("adds routing groups /model/info has no deployment for, and ids only /v1/models lists, as fallbacks", () => {
	const models = modelsFromDiscovery(
		"http://proxy:4000",
		[{ model_name: "direct", model_info: { mode: "chat", max_input_tokens: 10_000 } }],
		[
			{ model_group: "direct", max_input_tokens: 999_999 },
			{ model_group: "team-alias", mode: "chat", max_input_tokens: 50_000 },
			{ model_group: "image-group", mode: "image_generation" },
		],
		[{ id: "openrouter/auto" }, { id: "team-alias" }],
	);
	const byId = new Map(models.map((model) => [model.id, model]));
	assert.deepEqual([...byId.keys()].sort(), ["direct", "openrouter/auto", "team-alias"]);
	// A deployment's row wins over its routing group's.
	assert.equal(byId.get("direct")!.contextWindow, 10_000);
	assert.equal(byId.get("team-alias")!.contextWindow, 50_000);
	// A fallback gets the default limits.
	assert.equal(byId.get("openrouter/auto")!.contextWindow, DEFAULT_CONTEXT_WINDOW);
	assert.equal(byId.get("openrouter/auto")!.maxTokens, DEFAULT_MAX_TOKENS);
	assert.equal(byId.get("openrouter/auto")!.reasoning, false);
});

it("treats reasoning_effort_levels as reasoning evidence", () => {
	const models = modelsFromDiscovery(
		"http://proxy:4000",
		[{ model_name: "thinker", model_info: { mode: "chat", reasoning_effort_levels: ["low", "high"] } }],
		[],
		[],
	);
	assert.equal(models[0]!.reasoning, true);
});

it("discovers from a stubbed proxy, skipping an endpoint the key may not read", async () => {
	const answers: Record<string, unknown> = {
		"/model/info": {
			data: [{ model_name: "gpt", model_info: { mode: "chat", max_input_tokens: 8_000 } }],
		},
		"/v1/models": { data: [{ id: "extra" }] },
	};
	const fetchFn = (async (input: RequestInfo | URL) => {
		const path = new URL(String(input)).pathname;
		if (path === "/model_group/info") return new Response("forbidden", { status: 403 });
		return new Response(JSON.stringify(answers[path]), { status: 200 });
	}) as typeof fetch;
	const models = await discoverModels("http://proxy:4000", "sk-test", fetchFn);
	assert.deepEqual(models.map(({ id }) => id).sort(), ["extra", "gpt"]);
	assert.equal(models.find(({ id }) => id === "gpt")!.contextWindow, 8_000);
});

it("fails when no endpoint answers", async () => {
	const fetchFn = (async () => new Response("down", { status: 502 })) as typeof fetch;
	await assert.rejects(discoverModels("http://proxy:4000", "sk-test", fetchFn), /no endpoint/);
});

it("sends the key as a bearer token, and none for an open proxy", async () => {
	const seen: (string | null)[] = [];
	const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		seen.push(new Headers(init?.headers).get("authorization"));
		return new Response(JSON.stringify({ data: [] }), { status: 200 });
	}) as typeof fetch;
	await discoverModels("http://proxy:4000", "sk-secret", fetchFn);
	assert.ok(seen.every((header) => header === "Bearer sk-secret"));
	await discoverModels("http://proxy:4000", "", fetchFn);
	assert.ok(seen.slice(-3).every((header) => header === null));
});
