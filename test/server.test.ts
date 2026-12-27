// The LiteLLM provider kind on a test server: a person signs in (the test holds a finished sign-in of the kind's
// flow, as the Make form's key prompt would leave it) and makes a provider; its models are discovered and offered
// like a built-in provider's, `authorize` answers a request's key and address, Refresh models discovers again, and
// the `ModelDefinitions` entry answers a model's definition. The proxy is a stubbed `fetch`: the test server runs in
// this process, so discovery's default fetch is patched for the test's duration.

import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	type PluginName,
	type Reference,
	type SessionId,
	type ThingId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import type { ModelId, ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { makeThing, newToken, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { CredentialSignIns } from "@earendil-works/pi-roam/v1/server/auth";
import { ModelDefinitions } from "@earendil-works/pi-roam/v1/server/providers";
import { person, type TestServer, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { LiteLLMProvider } from "../contract.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const FLOW = flowOf(LiteLLMProvider);
const PROXY = "http://proxy.invalid";

/** The stub proxy's three endpoints. */
const STUB = {
	info: [
		{
			model_name: "gpt-test",
			model_info: { mode: "chat", max_input_tokens: 8_000, supports_vision: true },
		},
	],
	groups: [{ model_group: "team-alias", mode: "chat", max_input_tokens: 50_000 }],
	list: [{ id: "extra-model" }],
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
			case "/model_group/info":
				return Response.json({ data: STUB.groups });
			case "/v1/models":
				return Response.json({ data: STUB.list });
			default:
				return new Response("not found", { status: 404 });
		}
	}) as typeof fetch;
	t.after(() => {
		globalThis.fetch = realFetch;
	});
}

/** Pi's workspace on `server`, read once (its read puts the root's row there: a role write needs it). */
async function piOf(server: TestServer): Promise<WorkspaceId> {
	return (await thingsStore(server.host, context)).pi;
}

/** Waits until the secrets plugin's seed vault is made and provisioned (it lands a beat after the start). */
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

/** Runs `fn` with `principal` holding `thing` in `pi`. */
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

/** Waits until `read()` holds, polling; fails after `ms`. */
async function waitFor<T>(read: () => T, holds: (value: T) => boolean, ms = 15_000): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = read();
		if (holds(value)) return value;
		if (Date.now() > deadline) throw new Error("litellm.proxy test: timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

it("discovers its proxy's models at make and offers them, sorted, with their limits", async (t) => {
	const server = await testServer({ plugins: [ROOT] }, context);
	t.after(async () => server.close(context));
	stubProxy(t);
	const pi = await piOf(server);
	await vaultReady(server);
	const maker = await person(server, { name: "Ann", in: [pi] }, context);
	const thing = await makeProxy(server, maker, pi);
	await holding(server, maker, pi, thing, async (ref) => {
		const models = await ref.models.watch(context);
		// A watched member keeps updating only while its watch is started.
		models.start(async () => {});
		try {
			const list = await waitFor(
				() => models.value,
				({ rows }) => rows.length === 3,
			);
			assert.deepEqual(
				list.rows.map(({ model }: { model: string }) => model),
				["extra-model", "gpt-test", "team-alias"],
			);
			const gpt = list.rows.find(({ model }: { model: string }) => model === "gpt-test");
			assert.equal(gpt?.contextWindow, 8_000);
		} finally {
			await models.stop();
		}
		assert.equal(ref.info.value.status, "signedIn");
		assert.equal(ref.info.value.catalog.kind, "listed");
		assert.equal(ref.info.value.providerName, "LiteLLM");
		assert.equal(ref.modelsRefreshedAt.value.kind, "refreshed");
	});
});

it("answers a request's auth from the stored key, and a model's definition from its catalog", async (t) => {
	const server = await testServer({ plugins: [ROOT] }, context);
	t.after(async () => server.close(context));
	stubProxy(t);
	const pi = await piOf(server);
	await vaultReady(server);
	const maker = await person(server, { name: "Ann", in: [pi] }, context);
	// `authorize` is the agents' Use tick: a session's worker holds it, its agents Viewers here.
	const session = newToken() as SessionId;
	await (await thingsStore(server.host, context)).setRole(
		{
			workspace: pi,
			party: { kind: "agent", session },
			role: "viewer",
			source: { kind: "manual" },
			by: { kind: "plugin", plugin: "pi.testing" as PluginName },
		},
		context,
	);
	const thing = await makeProxy(server, maker, pi);
	await holding(server, { kind: "worker", session }, pi, thing, async (ref) => {
		await waitFor(
			() => ref.modelsRefreshedAt.value.kind,
			(kind) => kind === "refreshed",
		);
		const answer = await ref.authorize!({}, context);
		assert.equal(answer.auth.apiKey, "sk-test");
		assert.equal(answer.auth.baseUrl, `${PROXY}/v1`);
		assert.equal(answer.source, "API key");
	});
	const definition = await server.host.root(async (ctx) => {
		const definitions = await server.host.registry(ModelDefinitions, context);
		const entry = definitions.value.get(LiteLLMProvider.name);
		assert.ok(entry !== undefined, "the kind's entry is registered");
		return entry.value.definition(thing as ProviderId, "gpt-test" as ModelId, ctx);
	}, context);
	assert.ok(definition !== undefined, "the definition of an offered model");
	const model = definition as { id?: string; baseUrl?: string; api?: string };
	assert.equal(model.id, "gpt-test");
	assert.equal(model.api, "openai-completions");
	assert.equal(model.baseUrl, `${PROXY}/v1`);
});

it("refreshes models with Manage only; a reader reads info and models", async (t) => {
	const server = await testServer({ plugins: [ROOT] }, context);
	t.after(async () => server.close(context));
	stubProxy(t);
	const pi = await piOf(server);
	await vaultReady(server);
	const maker = await person(server, { name: "Ann", in: [pi] }, context);
	const reader = await person(server, { name: "Ben", in: [pi], role: "viewer" }, context);
	const thing = await makeProxy(server, maker, pi);
	await holding(server, maker, pi, thing, async (ref) => {
		await waitFor(
			() => ref.modelsRefreshedAt.value.kind,
			(kind) => kind === "refreshed",
		);
		await ref.refreshModels!({}, context);
		assert.equal(ref.modelsRefreshedAt.value.kind, "refreshed");
	});
	await holding(server, reader, pi, thing, async (ref) => {
		assert.equal(ref.info.value.status, "signedIn");
		assert.equal(ref.refreshModels, undefined);
		assert.equal(ref.signInAgain, undefined);
	});
});
