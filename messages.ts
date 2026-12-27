// The plugin's words, for the translator (`t` in the web facet; `message` on the server): the kind's title, its make
// step's and Settings part's rows, and the server's refusals in the person's words.

import { proxyPlugin } from "./plugin.ts";

export const messages = proxyPlugin.messages({
	en: {
		kindTitle: "LiteLLM",
		address: "Address",
		addressPlaceholder: "https://litellm.example.com",
		addressHint: "The proxy's address, as opened in the browser (no /v1 needed).",
		addressInvalid: "That is no http(s) address.",
		signInAgain: "Sign in again",
		signedIn: "Signed in",
		signInNeeded: "Sign in with the proxy's key to make the provider.",
		noAttempt: "No sign-in is running. Start it on the provider's Settings face.",
		notSignedIn: "The provider is not signed in.",
		modelsEmptyLabel: "No models discovered",
		modelsEmptyText: "The proxy offers no models yet",
		catalogFailed: "The proxy could not be reached",
		mcpSource: "The LiteLLM provider's key",
		mcpSignedOut: "The LiteLLM provider's key is not available.",
	},
	de: {
		kindTitle: "LiteLLM",
		address: "Adresse",
		addressPlaceholder: "https://litellm.example.com",
		addressHint: "Die Adresse des Proxys, wie im Browser geöffnet (ohne /v1).",
		addressInvalid: "Das ist keine http(s)-Adresse.",
		signInAgain: "Erneut anmelden",
		signedIn: "Angemeldet",
		signInNeeded: "Melde dich mit dem Schlüssel des Proxys an, um den Anbieter anzulegen.",
		noAttempt: "Es läuft keine Anmeldung. Starte sie auf der Einstellungen-Seite des Anbieters.",
		notSignedIn: "Der Anbieter ist nicht angemeldet.",
		modelsEmptyLabel: "Keine Modelle entdeckt",
		modelsEmptyText: "Der Proxy bietet noch keine Modelle an",
		catalogFailed: "Der Proxy war nicht erreichbar",
		mcpSource: "Der Schlüssel des LiteLLM-Anbieters",
		mcpSignedOut: "Der Schlüssel des LiteLLM-Anbieters ist nicht verfügbar.",
	},
});
