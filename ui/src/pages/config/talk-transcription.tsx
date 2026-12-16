import type { TalkCatalogResult } from "@openclaw/gateway-protocol";
import { asOptionalRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString as readTrimmedString } from "@openclaw/normalization-core/string-coerce";
import { createMemo, createSignal, Show } from "solid-js";
import type { ModelAuthStatusResult } from "../../api/types.ts";
import { pathForPluginSettings } from "../../app-route-paths.ts";
import { providerDisplayLabel } from "../../components/provider-icon-data.ts";
import { Picker } from "../../components/select-picker.ts";
import { ModelPicker } from "../../components/solid/model-picker.tsx";
import {
  SettingsRow,
  SettingsSection,
  SettingsStatus,
} from "../../components/solid/settings-ui.tsx";
import { configSettingId } from "../../lib/config-setting-id.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { navigateToModelProvider } from "../model-providers/navigation.ts";
import { TalkInput, TalkSpeechLocale } from "./talk-curated-fields.tsx";
import { talkProviderStatus } from "./talk-status.ts";

const AUTOMATIC = "";

type TalkTranscriptionCatalog = TalkCatalogResult["transcription"];

type AudioModelEntry = { provider: string; model: string };

function resolveTalkTranscriptionSelection(configObject: Record<string, unknown>) {
  const media = readRecord(readRecord(configObject.tools)?.media);
  const rawModels = Array.isArray(media?.models) ? media.models : [];
  const entries: AudioModelEntry[] = [];
  for (const raw of rawModels) {
    const entry = readRecord(raw);
    const provider = readTrimmedString(entry?.provider);
    const model = readTrimmedString(entry?.model);
    const capabilities = Array.isArray(entry?.capabilities) ? entry.capabilities : [];
    if (provider && model && capabilities.includes("audio")) {
      entries.push({ provider, model });
    }
  }
  return {
    modelCount: rawModels.length,
    entries,
    preferredModel: readTrimmedString(readRecord(media?.audio)?.preferredModel),
  };
}

function splitModelRef(ref: string): AudioModelEntry | null {
  const match = /^([^\s/]+)\/(\S+)$/.exec(ref);
  return match ? { provider: match[1]!, model: match[2]! } : null;
}

function providerCapability(entries: ModelAuthStatusResult["providerCapabilities"], id: string) {
  const canonical = canonicalModelAuthProviderId(id);
  return entries?.find((entry) => canonicalModelAuthProviderId(entry.provider) === canonical);
}

type TranscriptionProps = {
  configObject: Record<string, unknown>;
  catalog: TalkTranscriptionCatalog | "loading" | "unavailable" | { failed: unknown };
  modelCapabilities?: ModelAuthStatusResult["providerCapabilities"];
  retrySetup?: () => void;
  retryMediaSetup?: () => void;
  mediaCapabilities?: ModelAuthStatusResult["providerCapabilities"];
  configBusy: boolean;
  showTalkRows: boolean;
  showVoiceNotes: boolean;
  providerWritable: boolean;
};

const MEDIA_UNDERSTANDING = "media-understanding";

type TranscriptionOption = {
  value: string;
  label: string;
  description: string;
  badgeText?: string;
  setup?: "plugins" | "models" | "retry";
  setupProvider?: string;
  selectionId?: string;
  ready?: boolean;
};

function canonicalChoice(
  catalog: TalkTranscriptionCatalog | undefined,
  id: string,
  committed?: string,
) {
  const providers =
    catalog?.source === MEDIA_UNDERSTANDING ? catalog.streamingProviders : catalog?.providers;
  const normalized = id.toLowerCase();
  if (!normalized || normalized === MEDIA_UNDERSTANDING) {
    return id;
  }
  // Only the saved Talk route has been resolved by the Gateway. A draft may differ.
  if (id === committed && catalog?.source === "talk" && catalog.activeProvider) {
    const active = providers?.find((item) => item.id === catalog.activeProvider);
    if (active?.aliases?.some((alias) => alias.trim().toLowerCase() === normalized)) {
      return active.id;
    }
  }
  return (
    providers?.find((item) => item.id.trim().toLowerCase() === normalized)?.id ??
    providers?.find((item) =>
      item.aliases?.some((alias) => alias.trim().toLowerCase() === normalized),
    )?.id ??
    id
  );
}

function transcriptionOptions(
  catalog: TalkTranscriptionCatalog | undefined,
  saved: string,
  modelCapabilities: ModelAuthStatusResult["providerCapabilities"],
  setupFailed: boolean,
  committed: string,
): TranscriptionOption[] {
  const hasKeyOwner = Boolean(catalog?.keyOwnerAgentId);
  const media = catalog?.source === MEDIA_UNDERSTANDING;
  const providers = media ? catalog.streamingProviders : catalog?.providers;
  const selected = canonicalChoice(catalog, saved, committed);
  // The catalog describes the saved route, not edits in the voice notes form.
  const voiceNotesDescription =
    !media || catalog.ready === undefined
      ? t("talkPage.transcription.voiceNotesHint")
      : !catalog.ready
        ? t("talkPage.transcription.voiceNotesNotReady")
        : catalog.activeProvider
          ? t("talkPage.transcription.talkUses", {
              provider: providerDisplayLabel(catalog.activeProvider),
            })
          : t("talkPage.transcription.readyWithoutProvider");
  const automatic: TranscriptionOption = {
    value: "",
    label: t("talkPage.revamp.defaultValue"),
    description: t("talkPage.transcription.automaticHint"),
  };
  const choices: TranscriptionOption[] = [
    automatic,
    {
      value: MEDIA_UNDERSTANDING,
      label: t("talkPage.transcription.useVoiceNotes"),
      ready: media ? catalog.ready : undefined,
      description: voiceNotesDescription,
    },
  ];
  for (const provider of providers ?? []) {
    const status = talkProviderStatus(media ? undefined : catalog, provider);
    const option: TranscriptionOption = {
      value: provider.id,
      selectionId: provider.selectionId,
      label: provider.label,
      badgeText:
        provider.local === undefined
          ? undefined
          : t(provider.local ? "talkPage.revamp.groupLocal" : "talkPage.revamp.groupCloud"),
      ready: status === "configured" ? undefined : status === "ready",
      description: t(
        status === "ready" ? "talkPage.status.ready" : "talkPage.transcription.untested",
      ),
    };
    if (status === "notConfigured" || status === "notReady") {
      const capability = providerCapability(modelCapabilities, provider.id);
      const hasLogin = Boolean(capability?.loginOptions?.length);
      const quickKey = Boolean(capability?.quickApiKeySetup);
      if (
        !modelCapabilities &&
        (!provider.local || provider.authRoute === "api-key" || provider.apiKeyRequired)
      ) {
        option.description = t(
          setupFailed
            ? "talkPage.transcription.setupFailed"
            : "talkPage.transcription.checkingSetup",
        );
        option.setup = setupFailed ? "retry" : undefined;
      } else if (provider.authRoute === "api-key" || provider.apiKeyRequired) {
        option.description = t(
          quickKey && !hasKeyOwner
            ? "talkPage.transcription.noKeyOwner"
            : quickKey
              ? "talkPage.transcription.checkKey"
              : "talkPage.transcription.checkEnvironment",
        );
        option.setup = hasKeyOwner && quickKey ? "models" : undefined;
      } else if (!provider.local && (hasLogin || quickKey)) {
        option.description = t(
          hasKeyOwner ? "talkPage.transcription.checkAuth" : "talkPage.transcription.noKeyOwner",
        );
        if (hasKeyOwner) {
          option.setup = "models";
        }
      } else {
        option.description = t(
          provider.local
            ? "talkPage.transcription.localSetup"
            : "talkPage.transcription.checkSetup",
        );
        option.setup = "plugins";
      }
    }
    choices.push(option);
  }
  if (!selected && !committed && media) {
    automatic.description = voiceNotesDescription;
  } else if (!selected && !committed && catalog?.source && catalog.source !== "talk") {
    const active = choices.find((choice) => choice.value === catalog.activeProvider);
    if (catalog.ready === false) {
      automatic.description = catalog.activeProvider
        ? t("talkPage.transcription.inheritedNotReady", {
            provider: active?.label ?? providerDisplayLabel(catalog.activeProvider),
            guidance: active?.description ?? t("talkPage.transcription.unavailableProvider"),
          })
        : t("talkPage.transcription.noneReady");
      automatic.setup = active?.setup;
      automatic.setupProvider = active?.value;
    } else if (catalog.activeProvider) {
      automatic.description = talkRowState(catalog, undefined).description;
    }
  }
  if (!choices.some((choice) => choice.value === selected)) {
    choices.push({
      value: selected,
      label: selected,
      description: t("talkPage.transcription.unavailableProvider"),
      setup: "plugins",
    });
  }
  const rank = (option: TranscriptionOption) =>
    option.value === selected ? 0 : option.ready ? 1 : option.ready === false ? 3 : 2;
  return choices.toSorted((a, b) => rank(a) - rank(b));
}

function TalkProviderPicker(props: {
  catalog: CatalogState;
  configObject: Record<string, unknown>;
  disabled: boolean;
  modelCapabilities?: ModelAuthStatusResult["providerCapabilities"];
  retrySetup?: () => void;
}) {
  const context = useApplication();
  const loaded = () => loadedCatalog(props.catalog);
  const providerId = (config: unknown) =>
    readTrimmedString(readRecord(readRecord(readRecord(config)?.talk)?.transcription)?.provider) ??
    "";
  const committed = () => providerId(context.runtimeConfig.state.configSnapshot?.config);
  const keyOwner = () => loaded()?.keyOwnerAgentId;
  const options = createMemo(() =>
    transcriptionOptions(
      loaded(),
      providerId(props.configObject),
      props.modelCapabilities,
      Boolean(props.retrySetup),
      committed(),
    ),
  );
  const selected = () => options()[0]!;
  const changeProvider = (next: string) => {
    // Confirming a displayed alias must preserve its provider-specific config.
    if (next && next === selected().value) {
      return;
    }
    if (next) {
      const original = committed();
      const evaluated = options().find((option) => option.value === next)?.selectionId;
      context.runtimeConfig.patchForm(
        ["talk", "transcription", "provider"],
        canonicalChoice(loaded(), original, original) === next
          ? original
          : evaluated && canonicalChoice(loaded(), evaluated) === next
            ? evaluated
            : next,
      );
    } else {
      context.runtimeConfig.removeFormValue(["talk", "transcription", "provider"]);
    }
  };
  return (
    <Show
      when={loaded()}
      fallback={
        <TalkInput
          config={props.configObject}
          disabled={props.disabled}
          title={t("talkPage.provider.title")}
          path={["talk", "transcription", "provider"]}
        />
      }
    >
      <SettingsRow
        setting={configSettingId(["talk", "transcription", "provider"])}
        title={t("talkPage.provider.title")}
        description={selected().description}
        control={
          <>
            <Picker<TranscriptionOption>
              params={{
                label: t("talkPage.provider.title"),
                value: selected().value,
                options: options(),
                disabled: props.disabled,
                onChange: changeProvider,
              }}
            />
            <Show when={selected().setup}>
              {(setup) => (
                <button
                  type="button"
                  class="btn"
                  disabled={props.disabled}
                  onClick={() => {
                    if (setup() === "retry") {
                      props.retrySetup?.();
                    } else if (setup() === "models") {
                      navigateToModelProvider(
                        context,
                        keyOwner() ?? null,
                        selected().setupProvider ?? selected().value,
                        {
                          connect: true,
                        },
                      );
                    } else {
                      context.navigate("plugin-settings");
                    }
                  }}
                >
                  {t(
                    setup() === "retry"
                      ? "talkPage.transcription.retrySetup"
                      : setup() === "models"
                        ? "talkPage.transcription.openModels"
                        : "talkPage.transcription.openPlugins",
                  )}
                </button>
              )}
            </Show>
          </>
        }
      />
    </Show>
  );
}

function changeTranscriptionModel(
  runtimeConfig: ReturnType<typeof useApplication>["runtimeConfig"],
  configObject: Record<string, unknown>,
  value: string,
): boolean {
  const ref = value.trim();
  if (!ref) {
    runtimeConfig.removeFormValue(["tools", "media", "audio", "preferredModel"]);
    return true;
  }
  const parsed = splitModelRef(ref);
  if (!parsed) {
    return false;
  }
  const selection = resolveTalkTranscriptionSelection(
    runtimeConfig.state.configForm ?? configObject,
  );
  if (
    !selection.entries.some(
      (entry) => entry.provider === parsed.provider && entry.model === parsed.model,
    )
  ) {
    runtimeConfig.patchForm(["tools", "media", "models", selection.modelCount], {
      provider: parsed.provider,
      model: parsed.model,
      capabilities: ["audio"],
    });
  }
  runtimeConfig.patchForm(["tools", "media", "audio", "preferredModel"], ref);
  return true;
}

type CatalogState = TranscriptionProps["catalog"];

function loadedCatalog(catalog: CatalogState) {
  return typeof catalog === "object" && !("failed" in catalog) ? catalog : undefined;
}

type TalkLink = "voice-call" | "voice-model";

function talkRowState(
  catalog: CatalogState,
  preferredProviderId: string | undefined,
): { kind: "muted" | "ok" | "warn"; label: string; description: string; link?: TalkLink } {
  if (catalog === "loading" || catalog === "unavailable") {
    return {
      kind: "muted" as const,
      label: t(catalog === "loading" ? "common.loading" : "talkPage.status.unavailable"),
      description:
        catalog === "unavailable" ? t("talkPage.transcription.unavailableHint") : "\u00a0",
      link: undefined,
    };
  }
  if ("failed" in catalog) {
    return {
      kind: "muted" as const,
      label: t("talkPage.status.unavailable"),
      description: formatUiError(catalog.failed, t("talkPage.transcription.failedHint")),
      link: undefined,
    };
  }
  const loaded = catalog;
  const status = {
    kind: loaded.ready ? ("ok" as const) : ("warn" as const),
    label: t(loaded.ready ? "talkPage.status.ready" : "talkPage.status.notReady"),
  };
  const provider = loaded.activeProvider ? providerDisplayLabel(loaded.activeProvider) : null;
  if (loaded.source === "media-understanding") {
    const fallback =
      provider && preferredProviderId && loaded.activeProvider !== preferredProviderId;
    return {
      ...status,
      description: fallback
        ? t("talkPage.transcription.talkUsesFallback", { provider })
        : t("talkPage.transcription.talkUsesVoiceNotes"),
      link: undefined,
    };
  }
  if (!provider) {
    return loaded.ready
      ? {
          ...status,
          description: t("talkPage.transcription.readyWithoutProvider"),
          link: undefined,
        }
      : {
          ...status,
          description: t("talkPage.transcription.talkNotSetUp"),
          link: "voice-call",
        };
  }
  if (!loaded.source || loaded.source === "talk") {
    return {
      ...status,
      description: t("talkPage.transcription.talkUses", { provider }),
      link: undefined,
    };
  }
  if (loaded.source === "voice-model") {
    return {
      ...status,
      description: t("talkPage.transcription.talkVoiceModel", { provider }),
      link: "voice-model",
    };
  }
  if (loaded.source === "streaming") {
    return {
      ...status,
      description: t("talkPage.transcription.talkVoiceCall", { provider }),
      link: "voice-call",
    };
  }
  return {
    ...status,
    description: t("talkPage.transcription.talkAutomatic", { provider }),
    link: "voice-call",
  };
}

function TalkRow(props: { catalog: CatalogState; preferredProviderId: string | undefined }) {
  const context = useApplication();
  const state = createMemo(() => talkRowState(props.catalog, props.preferredProviderId));
  const open = (link: TalkLink) => {
    if (link === "voice-call") {
      context.navigate("plugin-settings", {
        pathname: pathForPluginSettings("voice-call", context.basePath),
        search: "",
        hash: "#configuration",
      });
    } else {
      context.navigate("ai-agents", { search: "?section=agents" });
    }
  };
  return (
    <SettingsRow
      setting="talkPage.talkTranscription"
      title={t("talkPage.provider.title")}
      description={state().description}
      control={
        <>
          <SettingsStatus kind={state().kind} label={state().label} />
          <Show when={state().link}>
            {(link) => (
              <button type="button" class="btn" onClick={() => open(link())}>
                {t(
                  state().kind === "warn"
                    ? "talkPage.transcription.setUp"
                    : "talkPage.transcription.change",
                )}
              </button>
            )}
          </Show>
        </>
      }
    />
  );
}

function preferredProviderEntry(catalog: CatalogState, preferredModel: string | null) {
  const loaded = loadedCatalog(catalog);
  if (!loaded || !preferredModel) {
    return undefined;
  }
  const providers =
    loaded.source === "media-understanding" ? loaded.providers : (loaded.mediaProviders ?? []);
  const id = splitModelRef(preferredModel)?.provider;
  return id ? providers.find((entry) => entry.id === id || entry.aliases?.includes(id)) : undefined;
}

export function TalkTranscriptionSection(props: TranscriptionProps) {
  const context = useApplication();
  const [rejectedModel, setRejectedModel] = createSignal<string | null>(null);
  const selection = createMemo(() => resolveTalkTranscriptionSelection(props.configObject));
  const preferredProvider = createMemo(() =>
    preferredProviderEntry(props.catalog, selection().preferredModel),
  );
  const preferredProviderId = () =>
    preferredProvider()?.id ?? splitModelRef(selection().preferredModel ?? "")?.provider;
  const voiceSetup = createMemo(() => {
    const provider = preferredProvider();
    if (!provider || provider.configured) {
      return undefined;
    }
    if (!props.mediaCapabilities) {
      return props.retryMediaSetup ? "retry" : "loading";
    }
    const capability = providerCapability(props.mediaCapabilities, provider.id);
    if (capability?.quickApiKeySetup) {
      return "key";
    }
    if (
      capability?.loginOptions?.length &&
      provider.authRoute !== "api-key" &&
      !provider.apiKeyRequired
    ) {
      return "login";
    }
    return "external";
  });
  const voiceNotesDescription = () => {
    const setup = voiceSetup();
    if (!setup) {
      return undefined;
    }
    const keys = {
      loading: "talkPage.transcription.checkingSetup",
      retry: "talkPage.transcription.setupFailed",
      key: "talkPage.transcription.providerNotReadyDescription",
      login: "talkPage.transcription.providerSignIn",
      external: "talkPage.transcription.providerKeyOutsideModels",
    } as const;
    return t(keys[setup], { provider: providerDisplayLabel(preferredProvider()!.id) });
  };
  const options = createMemo(() => {
    const { entries, preferredModel } = selection();
    const values = [
      { value: AUTOMATIC, label: t("talkPage.transcription.automatic") },
      ...entries.map((entry) => ({
        value: `${entry.provider}/${entry.model}`,
        label: entry.model,
        provider: entry.provider,
      })),
    ];
    if (preferredModel && !values.some((option) => option.value === preferredModel)) {
      values.push({ value: preferredModel, label: preferredModel });
    }
    return values;
  });
  return (
    <SettingsSection title={t("talkPage.transcription.title")}>
      <Show when={props.showTalkRows}>
        <Show
          when={props.providerWritable}
          fallback={<TalkRow catalog={props.catalog} preferredProviderId={preferredProviderId()} />}
        >
          <TalkProviderPicker
            modelCapabilities={props.modelCapabilities}
            retrySetup={props.retrySetup}
            catalog={props.catalog}
            configObject={props.configObject}
            disabled={props.configBusy}
          />
        </Show>
        <TalkSpeechLocale config={props.configObject} disabled={props.configBusy} />
      </Show>
      <Show when={props.showVoiceNotes}>
        <SettingsRow
          setting="tools.media.audio.preferredModel"
          title={t("talkPage.transcription.voiceNotesTitle")}
          description={
            rejectedModel() === null
              ? voiceNotesDescription()
              : t("talkPage.transcription.invalidModel", { value: rejectedModel()! })
          }
          role={rejectedModel() === null ? undefined : "alert"}
          control={
            <>
              <Show when={preferredProvider()}>
                {(provider) => (
                  <SettingsStatus
                    kind={provider().configured ? "ok" : "warn"}
                    label={t(
                      provider().configured
                        ? "talkPage.status.ready"
                        : "talkPage.transcription.providerNotReady",
                    )}
                  />
                )}
              </Show>
              <ModelPicker
                label={t("talkPage.transcription.modelTitle")}
                value={selection().preferredModel ?? AUTOMATIC}
                options={options()}
                disabled={props.configBusy}
                custom={{
                  label: t("talkPage.transcription.custom"),
                  placeholder: "openrouter/openai/whisper-large-v3-turbo",
                  commit: "change",
                  invalid: rejectedModel() !== null,
                }}
                onChange={(value) =>
                  setRejectedModel(
                    changeTranscriptionModel(context.runtimeConfig, props.configObject, value)
                      ? null
                      : value.trim(),
                  )
                }
              />
              <Show when={voiceSetup() === "retry"}>
                <button
                  type="button"
                  class="btn"
                  disabled={props.configBusy}
                  onClick={() => props.retryMediaSetup?.()}
                >
                  {t("talkPage.transcription.retryVoiceNotes")}
                </button>
              </Show>
              <Show
                when={(voiceSetup() === "key" || voiceSetup() === "login") && preferredProvider()}
              >
                {(provider) => (
                  <button
                    type="button"
                    class="btn"
                    onClick={() =>
                      navigateToModelProvider(
                        context,
                        loadedCatalog(props.catalog)?.mediaOwnerAgentId ?? null,
                        provider().id,
                        {
                          connect: true,
                        },
                      )
                    }
                  >
                    {t("talkPage.transcription.openModels")}
                  </button>
                )}
              </Show>
            </>
          }
        />
      </Show>
    </SettingsSection>
  );
}
