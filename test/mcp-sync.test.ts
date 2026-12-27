// The MCP sync on a test server: a provider whose key has MCP tools at the proxy gets an MCP server at the proxy's
// aggregate `/mcp`, signed in through the provider's own key (its sign-in source answers the address and the key).
// A key without tools gets no server and no error; granting tools makes the server at the next Refresh models,
// revoking them drops it, and deleting the provider drops it too. The proxy is a stubbed `fetch`, as in
// server.test.ts.

import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	type Reference,
	type ThingId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import { McpServerKind } from "@earendil-works/pi-roam/v1/mcp";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { makeThing, OneThing, Things, thingIdFor } from "@earendil-works/pi-roam/v1/server";
import { CredentialSignIns } from "@earendil-works/pi-roam/v1/server/auth";
import { McpSignInSources } from "@earendil-works/pi-roam/v1/server/mcp";
import { person, type TestServer, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { LiteLLMProvider } from "../contract.ts";
import { mcpServerKey, mcpSourceName } from "../mcp-sync.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const FLOW = flowOf(LiteLLMProvider);
const PROXY = "http://proxy.invalid";

/** The stub proxy's answers: the model discovery's, and the MCP probe's tools (mutable per test). */
const STUB = {
	info: [{ model_name: "gpt-test", model_info: { mode: "chat", max_input_tokens: 8_000 } }],
	mcpTools: [] as unknown[],
};

/** Patches the global fetch for `t`'s duration: the stub proxy answers, every other request goes through. */
function stubProxy(t: TestContext): void {
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		if (url.origin !== PROXY) return realFetch(input, init);
		switch (url.pathname) {
			case "/model/info":
				return Response.json({ data: STUB.info });
			case "/v1/mcp/tools":
				return Response.json({ tools: STUB.mcpTools });
			default:
				return new Response("not found", { status: 404 });
		}
	}) as typeof fetch;
	t.after(() => {
		globalThis.fetch = realFetch;
	});
}

/** Pi's workspace on `server`. */
async function piOf(server: TestServer): Promise<WorkspaceId> {
	return (await thingsStore(server.host, context)).pi;
}

/** Waits until the secrets plugin's seed vault is made and provisioned. */
async function vaultReady(server: TestServer): Promise<void> {
	await server.host.root(async (ctx) => {
		const one = await ctx.get(OneThing, { kind: FileVaultKind.name });
		await waitFor(
			() => one.thing.value,
			(thing) => thing !== "",
		);
	}, context);
}

/** A finished sign-in of `maker`'s with key `key`, as the form's prompt would leave it; the attempt's id. */
async function holdAttempt(
	server: TestServer,
	maker: Extract<PiRoamPrincipal, { kind: "person" }>,
	key: string,
): Promise<AttemptId> {
	return server.host.root(
		async (ctx) => {
			const signIns = await ctx.get(CredentialSignIns, { person: maker.person });
			return signIns.hold({ flow: FLOW, credential: { type: "api_key", key } }, ctx);
		},
		context,
		{ principal: maker },
	);
}

/** A provider made and signed in by `maker`, against the stub proxy. */
async function makeProxy(
	server: TestServer,
	maker: Extract<PiRoamPrincipal, { kind: "person" }>,
	pi: WorkspaceId,
): Promise<ThingId> {
	const attempt = await holdAttempt(server, maker, "sk-test");
	return server.host.root(
		async (ctx) => {
			const { thing } = await makeThing(
				await ctx.get(Things, {}),
				LiteLLMProvider,
				{
					workspace: pi,
					name: "Test proxy",
					input: { baseUrl: PROXY, attempt },
					by: { kind: "person", person: maker.person },
				},
				ctx,
			);
			return thing;
		},
		context,
		{ principal: maker },
	);
}

/** Runs `fn` with `maker` holding `thing` in `pi`. */
async function holding<T>(
	server: TestServer,
	principal: PiRoamPrincipal,
	pi: WorkspaceId,
	thing: ThingId,
	fn: (ref: Reference<typeof LiteLLMProvider.contract>) => Promise<T>,
): Promise<T> {
	return server.host.root(
		async (ctx) => {
			const ref = await ctx.get(LiteLLMProvider.contract, { workspace: pi, thing });
			return fn(ref);
		},
		context,
		{ principal },
	);
}

/** The name of thing `thing` on `server` (`null`: gone). */
async function nameOf(server: TestServer, thing: ThingId): Promise<string | null> {
	return server.host.root(async (ctx) => (await ctx.get(Things, {})).nameOf({ thing }, ctx), context);
}

/** Waits until `read()` holds, polling; fails after `ms`. */
async function waitFor<T>(read: () => T, holds: (value: T) => boolean, ms = 15_000): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await read();
		if (holds(value)) return value;
		if (Date.now() > deadline) throw new Error("litellm.proxy test: timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

it("keeps an MCP server while the key has tools, drops it when it has none, makes it again when granted", async (t) => {
	const server = await testServer({ plugins: [ROOT] }, context);
	t.after(async () => server.close(context));
	stubProxy(t);
	const pi = await piOf(server);
	await vaultReady(server);
	const maker = await person(server, { name: "Ann", in: [pi] }, context);
	STUB.mcpTools = [{ name: "exa-web_search_exa" }];
	const thing = await makeProxy(server, maker, pi);
	const mcpServer = thingIdFor(pi, McpServerKind, mcpServerKey(thing));
	// The make's discovery runs the first sync: the MCP server stands once it ran.
	await waitFor(
		() => nameOf(server, mcpServer),
		(name) => name !== null,
	);
	// Its sign-in source answers the provider's address and key.
	const sources = await server.host.registry(McpSignInSources, context);
	const source = sources.value.get(mcpSourceName(thing));
	assert.ok(source !== undefined, "the provider's sign-in source is contributed");
	assert.equal(source.url(), `${PROXY}/mcp`);
	assert.equal(await source.token(context), "sk-test");
	// Revoked: the next Refresh models drops the server (no error, nothing shows).
	STUB.mcpTools = [];
	await holding(server, maker, pi, thing, async (ref) => {
		await waitFor(
			() => ref.modelsRefreshedAt.value.kind,
			(kind) => kind === "refreshed",
		);
		await ref.refreshModels!({}, context);
	});
	await waitFor(
		() => nameOf(server, mcpServer),
		(name) => name === null,
	);
	assert.equal(sources.value.get(mcpSourceName(thing))?.url(), `${PROXY}/mcp`, "the source stays, its url unchanged");
	// Granted again: the next Refresh models makes the server again.
	STUB.mcpTools = [{ name: "exa-web_search_exa" }, { name: "exa-web_fetch_exa" }];
	await holding(server, maker, pi, thing, async (ref) => {
		await ref.refreshModels!({}, context);
	});
	await waitFor(
		() => nameOf(server, mcpServer),
		(name) => name !== null,
	);
});

it("makes no MCP server for a key without tools, and drops it with the provider", async (t) => {
	const server = await testServer({ plugins: [ROOT] }, context);
	t.after(async () => server.close(context));
	stubProxy(t);
	const pi = await piOf(server);
	await vaultReady(server);
	const maker = await person(server, { name: "Ann", in: [pi] }, context);
	// No tools: no server, and the provider's make still stands (no error).
	STUB.mcpTools = [];
	const thing = await makeProxy(server, maker, pi);
	const mcpServer = thingIdFor(pi, McpServerKind, mcpServerKey(thing));
	await holding(server, maker, pi, thing, async (ref) => {
		await waitFor(
			() => ref.modelsRefreshedAt.value.kind,
			(kind) => kind === "refreshed",
		);
	});
	// Give the sync a moment in case a server wrongly appears.
	await new Promise((resolve) => setTimeout(resolve, 500));
	assert.equal(await nameOf(server, mcpServer), null);
	// Tools granted, then the provider deleted: its server goes with it.
	STUB.mcpTools = [{ name: "exa-web_search_exa" }];
	await holding(server, maker, pi, thing, async (ref) => {
		await ref.refreshModels!({}, context);
	});
	await waitFor(
		() => nameOf(server, mcpServer),
		(name) => name !== null,
	);
	await (await thingsStore(server.host, context)).remove({ workspace: pi, thing }, context);
	await waitFor(
		() => nameOf(server, mcpServer),
		(name) => name === null,
	);
	const sources = await server.host.registry(McpSignInSources, context);
	assert.equal(sources.value.get(mcpSourceName(thing)), undefined, "the provider's source went with it");
});
