// LiteLLM reported cost: the response header and replacing a final message's catalog-derived cost with it.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-roam/v1/worker";
import { reportedCostOf, reportedCostOfEvent, withReportedCost } from "../cost.ts";

it("reads LiteLLM's response cost header case-insensitively, rejecting unusable values", () => {
	assert.equal(reportedCostOf({ "x-litellm-response-cost": "0.0123" }), 0.0123);
	assert.equal(reportedCostOf({ "X-Litellm-Response-Cost": "2.5" }), 2.5);
	assert.equal(reportedCostOf({ "x-litellm-response-cost": "0" }), 0);
	assert.equal(reportedCostOf({}), undefined);
	assert.equal(reportedCostOf(undefined), undefined);
	assert.equal(reportedCostOf({ "x-litellm-response-cost": "not a number" }), undefined);
	assert.equal(reportedCostOf({ "x-litellm-response-cost": "-1" }), undefined);
});

it("reads LiteLLM's cost from a streaming usage chunk, chat completions or responses shaped", () => {
	// The final usage chunk of a LiteLLM streaming chat completion carries the billed cost as `usage.cost`.
	assert.equal(
		reportedCostOfEvent({ usage: { prompt_tokens: 9, completion_tokens: 35, cost: 0.000_026_556 } }),
		0.000_026_556,
	);
	// A chunk without usage, or a non-object, carries none.
	assert.equal(reportedCostOfEvent({ choices: [{ delta: { content: "ok" } }] }), undefined);
	assert.equal(reportedCostOfEvent(null), undefined);
	assert.equal(reportedCostOfEvent("data"), undefined);
	// Responses-shaped events may nest usage in the response, and LiteLLM also names the field `response_cost`.
	assert.equal(reportedCostOfEvent({ response: { usage: { cost: 0.01 } } }), 0.01);
	assert.equal(reportedCostOfEvent({ usage: { response_cost: 0.02 } }), 0.02);
	assert.equal(reportedCostOfEvent({ usage: { cost: -1 } }), undefined);
	assert.equal(reportedCostOfEvent({ usage: { cost: "0.01" } }), undefined);
});

it("replaces usage.cost with LiteLLM's total, split over the token kinds by their counts", () => {
	const message = {
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "litellm",
		model: "lite-auto",
		usage: {
			input: 250,
			output: 500,
			cacheRead: 250,
			cacheWrite: 0,
			totalTokens: 1000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false },
		},
		stopReason: "stop",
		timestamp: 1,
	} as AssistantMessage;
	const withCost = withReportedCost(message, 0.04);
	assert.deepEqual(withCost.usage.cost, {
		input: 0.01,
		output: 0.02,
		cacheRead: 0.01,
		cacheWrite: 0,
		total: 0.04,
		totalFromProvider: true,
	});
	// The original message is not mutated.
	assert.equal(message.usage.cost.total, 0);
	assert.equal(message.usage.cost.totalFromProvider, false);
});

it("charges the whole reported total when no tokens were counted", () => {
	const message = {
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "litellm",
		model: "lite-auto",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	} as AssistantMessage;
	const withCost = withReportedCost(message, 0.5);
	assert.deepEqual(withCost.usage.cost, {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: 0.5,
		totalFromProvider: true,
	});
});
