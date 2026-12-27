// The LiteLLM provider kind on the page: its Make step (the proxy's address, and its key as the kind's own sign-in),
// its Settings part (its models, when they were last discovered with Refresh models for Manage, Sign in again, and
// its prompt cache settings), and the status line under its name ("Signed in").

import { Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { type AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import {
	ErrorIcon,
	ErrorLine,
	InputRow,
	KeyIcon,
	type MakeProps,
	RowList,
	RowNote,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMakeState,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { SignInForm } from "@earendil-works/pi-roam/v1/web/auth";
import { ModelsRefreshedRow, ModelsRow, PromptCacheSettings } from "@earendil-works/pi-roam/v1/web/providers";
import { useState } from "react";
import { LiteLLMProvider } from "./contract.ts";
import { messages } from "./messages.ts";

/** The kind's credential flow, named as the kind (the same the server adopts). */
const FLOW = flowOf(LiteLLMProvider);

/** What the make step sends (the kind's input). */
type Input = { baseUrl: string; attempt?: AttemptId };

/** The address as typed, as a URL's host (the provider's name); `undefined`: no http(s) address. */
function hostOf(input: string): string | undefined {
	const trimmed = input.trim();
	if (trimmed === "") return undefined;
	try {
		return new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).host;
	} catch {
		return undefined;
	}
}

/** The make step's form: the address row, then the sign-in (its key prompt) as the methods' rows. */
function LiteLLMMake({ onState, prefill }: MakeProps<Input>) {
	const { t } = useMessages(messages);
	const [address, setAddress] = useState(() => prefill?.baseUrl ?? "");
	const [attempt, setAttempt] = useState<AttemptId | undefined>(undefined);
	const host = hostOf(address);
	useMakeState<Input>(
		onState,
		() =>
			host !== undefined && attempt !== undefined
				? { kind: "ready", input: { baseUrl: address.trim(), attempt }, name: host }
				: { kind: "missing", line: t(host === undefined ? "addressHint" : "signInNeeded") },
		[host, attempt, address, t],
	);
	return (
		<RowList data={{ "data-litellm-make": "" }}>
			<InputRow
				autoFocus
				label={t("address")}
				onChange={setAddress}
				placeholder={t("addressPlaceholder")}
				value={address}
			/>
			<RowNote>{t("addressHint")}</RowNote>
			<SignInForm
				flow={FLOW}
				name={t("kindTitle")}
				onDone={(done) => setAttempt(done)}
				onUndone={() => setAttempt(undefined)}
				press="choices"
			/>
		</RowList>
	);
}

/** What the Settings part reads: also its models, when they were refreshed and its prompt cache settings. */
const SETTINGS_READ = ["info", "models", "modelsRefreshedAt", "promptCache"] as const;

/** What the status line reads: the provider's `info`, plain (never drawn again for a model). */
const STATUS_READ = ["info"] as const;

/** The Settings part: see the file's head. */
function LiteLLMSettings({ thing, held, readOnly }: ThingSettingsProps<typeof LiteLLMProvider, typeof SETTINGS_READ>) {
	const { t } = useMessages(messages);
	const { info, models, modelsRefreshedAt: refreshed, promptCache } = held.data;
	const refresh = readOnly ? undefined : held.can.manage?.refreshModels;
	const signInAgain = readOnly ? undefined : held.can.manage?.signInAgain;
	const action = useAction(held.can.manage);
	return (
		<Stack align="stretch" gap="small">
			<RowList data={{ "data-litellm-settings": "" }}>
				{info.catalog.kind === "failed" ? (
					<ValueRow Icon={ErrorIcon} description={info.catalog.details} label={t("catalogFailed")} />
				) : models.rows.length === 0 ? (
					<ValueRow label={t("modelsEmptyLabel")} value={t("modelsEmptyText")} />
				) : null}
				<ModelsRow models={models.rows} providerName={info.providerName} />
				<ModelsRefreshedRow
					refresh={
						refresh === undefined
							? undefined
							: { pending: action.pending, run: () => void action.run((ctx) => refresh({}, ctx)) }
					}
					refreshedAt={refreshed}
				/>
				{signInAgain === undefined ? null : (
					<SignInForm
						flow={FLOW}
						label={t("signInAgain")}
						methods={["api_key"]}
						name={t("kindTitle")}
						onDone={(attempt) => void action.run((ctx) => signInAgain({ attempt }, ctx))}
						press="row"
					/>
				)}
			</RowList>
			<ErrorLine text={action.error} />
			<PromptCacheSettings
				promptCache={promptCache}
				provider={thing}
				set={readOnly ? undefined : held.can.manage?.setPromptCache}
			/>
		</Stack>
	);
}

/** The status line: see the file's head. */
function LiteLLMStatus({ held }: ThingSettingsProps<typeof LiteLLMProvider, typeof STATUS_READ>) {
	const { t } = useMessages(messages);
	const { status } = held.data.info;
	return <Text data-litellm-status={status}>{t(status === "signedIn" ? "signedIn" : "signInAgain")}</Text>;
}

export default defineFacet((_host, self) => {
	thingPage(self, LiteLLMProvider, {
		title: messages.message("kindTitle"),
		icon: KeyIcon,
		make: { component: LiteLLMMake },
		views: [],
		configuration: true,
		settings: { component: LiteLLMSettings, read: SETTINGS_READ },
		status: { component: LiteLLMStatus, read: STATUS_READ },
	});
	self.contribute(Translations, messages.translations);
});
