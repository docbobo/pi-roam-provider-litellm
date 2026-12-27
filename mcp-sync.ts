// The MCP server this plugin keeps in Pi for each LiteLLM provider (`McpSync`): while the provider's key has MCP
// tools at the proxy, one MCP server named "litellm" at the proxy's aggregate `<baseUrl>/mcp`, signed in through the
// provider's own sign-in — the sign-in source `litellm.proxy.<provider>`, whose address is the provider's and whose
// token is the provider's key, so the key goes nowhere else and a Sign in again reaches the server by itself.
//
// What counts as an error: the proxy's answer decides. `GET /v1/mcp/tools` with the provider's key names the key's
// tools; none means the key has no MCP grants — no error: no server is made and none shows. A probe that fails keeps
// what stands (a kept server's own connection shows its problem; none kept shows nothing). Syncs run at a provider's
// Refresh models and sign-in, at the start for every provider the plugin knows, and at a provider's deletion (its
// server goes too). A server a person deletes by hand is made again at the next sync: it is the plugin's, managed.
//
// Server code of this plugin only. The pattern follows the Radius plugin's `mcp-sync.ts`.

import {
	type Context,
	type Ctx,
	contribute,
	type FacetHost,
	map,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	reportError,
	ThingId,
	union,
} from "@earendil-works/pi-roam/v1";
import { McpServerKind } from "@earendil-works/pi-roam/v1/mcp";
import { makeThing, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { type McpSignInSource, McpSignInSources } from "@earendil-works/pi-roam/v1/server/mcp";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { messages } from "./messages.ts";
import { keyOf, ProxyCatalog } from "./own.ts";
import { proxyPlugin } from "./plugin.ts";

/** How long one probe's answer may take. */
const FETCH_TIMEOUT_MS = 20_000;

/** What the plugin names each provider's MCP server (its tools' names start `mcp__litellm__`). */
export const MCP_NAME = "litellm";

/** The sign-in source of provider `provider` (a make's input names it). */
export function mcpSourceName(provider: ThingId): string {
	return `litellm.proxy.${provider}`;
}

/** The key provider `provider`'s MCP server is made under: its id derives from it, the same after a make again. */
export function mcpServerKey(provider: ThingId): string {
	return proxyPlugin.id(`mcp-${provider}`);
}

/** Which providers the plugin knows, and each one's MCP server (`null`: none kept), over restarts. */
const KeptServers = proxyPlugin.document("mcp-servers", {
	version: 1,
	schema: obj({ known: map(obj({ server: union([ThingId, nul()]) })) }),
	initial: () => ({ known: {} }),
	persist: true,
	// A tiny map: a checkpoint each change keeps it one row.
	checkpointWhen: () => true,
});

/**
 * The sync: `sync` makes, follows or drops provider `provider`'s MCP server with the proxy (see the file's head);
 * `dropped` lets go of a provider that went (its server too). Server code of this plugin only.
 */
export const McpSync = proxyPlugin.local("mcp-sync", {
	version: 1,
	params: {},
	members: {
		sync: method(obj({ provider: ThingId })),
		dropped: method(obj({ provider: ThingId })),
	},
});

/**
 * How many tools the proxy's aggregate MCP endpoint has for a key (`undefined`: no answer to judge by — a network
 * failure, a refusal, or a shape this probe doesn't read; the caller keeps what stands). `key` may be "" (an open
 * proxy).
 */
export async function probeMcpToolCount(
	baseUrl: string,
	key: string,
	fetchFn: typeof fetch = fetch,
): Promise<number | undefined> {
	try {
		const response = await fetchFn(`${baseUrl}/v1/mcp/tools`, {
			headers: {
				accept: "application/json",
				...(key === "" ? {} : { authorization: `Bearer ${key}` }),
			},
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!response.ok) return undefined;
		const data: unknown = await response.json();
		if (typeof data !== "object" || data === null) return undefined;
		const { tools } = data as { tools?: unknown };
		return Array.isArray(tools) ? tools.length : undefined;
	} catch {
		return undefined;
	}
}

/** Serves `McpSync` on `host`, contributes the providers' sign-in sources, and holds them live at the start. */
export function serveMcpSync(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(McpSync, (_params, self) => {
		const things = self.get(Things, {});
		const secrets = self.get(Secrets, {});
		const kept = self.document(KeptServers);
		// The sources contributed, one per provider known this run.
		const sources = self.writable<readonly McpSignInSource[]>([]);
		self.contribute(McpSignInSources, sources);
		// One watchable for every source (writables are factory-only): a change of any provider's address or sign-in
		// bumps it, and each server follows its own source then (a rare extra reconnect of the others).
		const changes = self.writable(0);
		const bump = () => changes.set(changes.value + 1);

		/** A provider's live state: its address and sign-in token id for the source, and its source. */
		interface ProviderState {
			url: string | undefined;
			tokenId: string | undefined;
			source: McpSignInSource;
		}
		const states = new Map<ThingId, ProviderState>();

		/** The key behind provider `provider`'s stored token, for a request of the MCP connection; `undefined`: none
		 * now (an open proxy, or a vault failing now: the connection asks again). */
		const tokenFor = async (provider: ThingId, context: Context): Promise<string | undefined> => {
			const tokenId = states.get(provider)?.tokenId;
			if (tokenId === undefined) return undefined;
			try {
				return await keyOf(secrets, provider, tokenId, context);
			} catch {
				return undefined;
			}
		};

		/** The doc written by `change` (one provider's entry at a time). */
		const writeKnown = (
			change: (known: Record<string, { server: ThingId | null }>) => void,
			ctx: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				const draft = await tx.draft(kept);
				change(draft.known as Record<string, { server: ThingId | null }>);
			}, ctx);

		/** `provider`'s state and source, made at first need and contributed from then on. */
		const stateOf = (provider: ThingId): ProviderState => {
			const found = states.get(provider);
			if (found !== undefined) return found;
			const state: ProviderState = {
				url: undefined,
				tokenId: undefined,
				source: {
					source: mcpSourceName(provider),
					maker: proxyPlugin.name,
					label: messages.message("mcpSource"),
					signedOut: messages.message("mcpSignedOut"),
					url: () => states.get(provider)?.url,
					token: (context) => tokenFor(provider, context),
					changes,
					gone: (server, ctx) => serverGone(provider, server, ctx),
				},
			};
			states.set(provider, state);
			sources.set([...sources.value, state.source]);
			return state;
		};

		/** `provider`'s server `server` was deleted: none kept until the next sync (the plugin makes it again). */
		const serverGone = async (provider: ThingId, server: ThingId, ctx: Ctx<PiRoamPrincipal>): Promise<void> => {
			if (kept.value.known[provider]?.server !== server) return;
			await writeKnown((known) => {
				const entry = known[provider];
				if (entry !== undefined) entry.server = null;
			}, ctx);
		};

		/** Deletes `provider`'s kept server if it has one (a refusal is reported and retried at the next sync). */
		const dropKept = async (provider: ThingId, ctx: Ctx<PiRoamPrincipal>): Promise<void> => {
			const server = kept.value.known[provider]?.server;
			if (server === undefined || server === null) return;
			try {
				await things.remove({ thing: server }, ctx);
			} catch (error) {
				reportError(`litellm.proxy: the MCP server of ${provider} could not be removed`, error, ctx);
				return;
			}
			await writeKnown((known) => {
				const entry = known[provider];
				if (entry !== undefined) entry.server = null;
			}, ctx);
		};

		/** Makes `provider`'s server at `url` when none stands (a keyed make: a live one of the id is answered). */
		const keepKept = async (provider: ThingId, url: string, ctx: Ctx<PiRoamPrincipal>): Promise<void> => {
			const existing = kept.value.known[provider]?.server;
			if (existing !== undefined && existing !== null) {
				if ((await things.nameOf({ thing: existing }, ctx)) !== null) return;
			}
			const workspace = await things.pi({}, ctx);
			const { thing } = await makeThing(
				things,
				McpServerKind,
				{
					workspace,
					name: MCP_NAME,
					input: { transport: { kind: "http", url }, source: mcpSourceName(provider) },
					by: { kind: "plugin", plugin: proxyPlugin.name },
					key: mcpServerKey(provider),
				},
				ctx,
			);
			await writeKnown((known) => {
				if (known[provider] === undefined) known[provider] = { server: null };
				known[provider].server = thing;
			}, ctx);
		};

		/** One sync pass for `provider` (see the file's head). */
		const syncOne = async (provider: ThingId, ctx: Ctx<PiRoamPrincipal>): Promise<null> => {
			if ((await things.nameOf({ thing: provider }, ctx)) === null) return dropped(provider, ctx);
			const catalog = await ctx.get(ProxyCatalog, { thing: provider });
			const { baseUrl, token } = catalog.details.value;
			const url = baseUrl === "" ? undefined : `${baseUrl}/mcp`;
			// The source follows the address and sign-in at once; the MCP plugin moves a kept server whose source's
			// address changed.
			const state = stateOf(provider);
			if (state.url !== url || state.tokenId !== token) {
				state.url = url;
				state.tokenId = token;
				bump();
			}
			await writeKnown((known) => {
				known[provider] ??= { server: null };
			}, ctx);
			if (url === undefined) {
				await dropKept(provider, ctx);
				return null;
			}
			// The probe with the provider's key; an unreadable token or a failed probe keeps what stands.
			const key =
				token === undefined ? "" : await keyOf(secrets, provider, token, ctx).catch((): undefined => undefined);
			if (key === undefined) return null;
			const count = await probeMcpToolCount(baseUrl, key);
			if (count === undefined) return null;
			if (count === 0) await dropKept(provider, ctx);
			else await keepKept(provider, url, ctx);
			return null;
		};

		/** `provider` went: its server too, and no source of it stays. */
		const dropped = async (provider: ThingId, ctx: Ctx<PiRoamPrincipal>): Promise<null> => {
			await dropKept(provider, ctx);
			await writeKnown((known) => {
				delete known[provider];
			}, ctx);
			const state = states.get(provider);
			if (state !== undefined) {
				states.delete(provider);
				sources.set(sources.value.filter((source) => source !== state.source));
			}
			return null;
		};

		// Every provider the plugin knows is synced at the start, one after another.
		const runtime = self.registry(ServerRuntime);
		self.open(
			(context) =>
				runtime.value.host.root(async (ctx) => {
					for (const provider of Object.keys(kept.value.known) as ThingId[]) {
						try {
							await syncOne(provider, ctx);
						} catch (error) {
							reportError(`litellm.proxy: the MCP sync of ${provider} failed`, error, ctx);
						}
					}
				}, context),
			() => {},
		);

		return {
			sync: ({ provider }, ctx) => syncOne(provider, ctx),
			dropped: ({ provider }, ctx) => dropped(provider, ctx),
		};
	});
	// Holds the sync's object live from the start, so the sign-in sources are there when a make needs them.
	contribute(host, proxyPlugin.id("mcp-holder"), (object) => {
		object.get(McpSync, {});
	});
}
