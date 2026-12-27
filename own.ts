// The LiteLLM provider kind's server-side data its own object (server.ts) and its MCP sync (mcp-sync.ts) share: the
// catalog object contract (`ProxyCatalog`: the `details` member both read), and `keyOf`, the key behind a stored
// Secrets token. Server code of this plugin only: every import of it is a server facet's.

import {
	type Context,
	invalid,
	method,
	obj,
	opt,
	PersonId,
	type Reference,
	str,
	ThingId,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { AttemptId } from "@earendil-works/pi-roam/v1/auth";
import {
	ModelCatalog as ModelCatalogSchema,
	ModelId,
	ModelsRefreshedAt as ModelsRefreshedAtSchema,
} from "@earendil-works/pi-roam/v1/providers";
import { ModelRows } from "@earendil-works/pi-roam/v1/server/providers";
import { type Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { proxyPlugin } from "./plugin.ts";

/**
 * A provider's catalog on the server: its models as the `models` list's rows (`rows`), whether they can be listed
 * (`catalog`: the last refresh's failure), when they were last discovered (`refreshedAt`: `never` until the first
 * discovery), its address and sign-in token for its own object's `authorize` (`details`), a model's definition
 * (`null`: not offered), a discovery now (`refresh`, with the failure's words when it fails), and a new sign-in's
 * adoption (`signIn`). Server code of this plugin only.
 */
export const ProxyCatalog = proxyPlugin.local("proxy-catalog", {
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
export function keyOf(
	secrets: Reference<typeof Secrets>,
	thing: ThingId,
	token: string,
	ctx: Context,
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
