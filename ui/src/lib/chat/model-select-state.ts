import { normalizeAgentModelRefForConfig } from "../../../../src/config/model-input.js";
import type {
  FastMode,
  GatewaySessionRow,
  ModelAuthStatusResult,
  ModelCatalogEntry,
  ModelCatalogResult,
  SessionsListResult,
} from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { registerModelControlsEnglish } from "../../i18n/locales/en-model-controls.ts";
import { resolveModelRuntimeEntry } from "../model-runtime-choice.ts";
import {
  buildCatalogDisplayLookup,
  buildChatModelOptionFromLookup,
  buildQualifiedChatModelValue,
  formatCatalogChatModelDisplayFromLookup,
  normalizeChatModelProviderId,
  normalizeChatModelOverrideValue,
  resolvePreferredServerChatModelValue,
} from "./model-ref.ts";

registerModelControlsEnglish();

type ChatModelSelectStateInput = {
  activeSession?: Pick<GatewaySessionRow, "model" | "modelProvider" | "modelOverrideSource">;
  agentDefaultModel?: string;
  chatModelCatalog: ModelCatalogEntry[];
  modelOverrides: Readonly<Record<string, string | null | undefined>>;
  sessionKey: string;
  sessionsResult: {
    defaults: Partial<Pick<SessionsListResult["defaults"], "model" | "modelProvider">>;
  } | null;
  modelSelectionPolicy?: ModelCatalogResult["modelSelectionPolicy"];
  catalogRetired?: boolean;
  catalogInitialized?: boolean;
};

type ChatModelSelectOption = {
  value: string;
  label: string;
  disabled?: boolean;
  unavailableReason?: ModelCatalogEntry["unavailableReason"];
};

export type ChatFastModeSelectValue = "" | "on" | "off" | "auto" | "ultrafast";

export type ChatFastModeSelectState = {
  /** Fast output is effectively enabled (explicitly or via auto/inherited default). */
  active: boolean;
  /** Effective selection shown after defaults and capability recovery. */
  currentOverride: ChatFastModeSelectValue;
  /** Saved session choice; an empty value still inherits the configured tier. */
  persistedOverride: ChatFastModeSelectValue;
  selectionUnavailable?: boolean;
  fastUnavailable?: boolean;
  disabled: boolean;
  /** Resolved speed label, separate from the saved preference. */
  label: string;
  hint?: string;
  /** The provider declined Fast for this session's model; choosing Fast again retries it. */
  declined?: true;
  /** Value the toggle commits when clicked. */
  nextValue: ChatFastModeSelectValue;
  supported: boolean;
  /** True: offered; false: model-restricted; undefined: capability not confirmed. */
  ultrafastSupported?: boolean;
};

export type ChatFastModePresentation = Pick<
  ChatFastModeSelectState,
  "active" | "currentOverride" | "label" | "supported"
>;

export type ChatFastModeTarget = Pick<
  GatewaySessionRow,
  "effectiveFastMode" | "fastMode" | "model" | "modelProvider" | "agentRuntime"
> &
  Partial<Pick<GatewaySessionRow, "fastModeDeclinedReason">>;

// Preserve existing controls only when the selected request's applicability is unknown.
const FAST_MODE_PROVIDER_IDS = new Set(["anthropic", "openai", "xai"]);

export function isChatFastModeProviderSupported(provider: string | null | undefined): boolean {
  return FAST_MODE_PROVIDER_IDS.has(normalizeChatModelProviderId(provider ?? ""));
}

function resolveModelOverrideSource(state: ChatModelSelectStateInput) {
  // A local selection is newer than the row that still reports the previous
  // provenance, so it owns the answer until the refreshed row lands.
  if (Object.hasOwn(state.modelOverrides, state.sessionKey)) {
    return state.modelOverrides[state.sessionKey] == null ? null : "user";
  }
  return state.activeSession?.modelOverrideSource;
}

export function resolveChatModelOverrideValue(state: ChatModelSelectStateInput): string {
  const catalog = state.chatModelCatalog;

  const sharedOverrides = state.modelOverrides;
  if (Object.hasOwn(sharedOverrides, state.sessionKey)) {
    return normalizeChatModelOverrideValue(sharedOverrides[state.sessionKey], catalog);
  }

  const active = state.activeSession;
  return resolvePreferredServerChatModelValue(active?.model, active?.modelProvider, catalog);
}

function resolveDefaultModelValue(state: ChatModelSelectStateInput): string {
  if (state.catalogRetired || state.catalogInitialized === false) {
    return "";
  }
  if (state.modelSelectionPolicy?.restricted) {
    return state.modelSelectionPolicy.defaultModel ?? "";
  }
  const agentDefault = resolvePreferredServerChatModelValue(
    state.agentDefaultModel,
    undefined,
    state.chatModelCatalog,
  );
  if (agentDefault) {
    return agentDefault;
  }
  return resolvePreferredServerChatModelValue(
    state.sessionsResult?.defaults?.model,
    state.sessionsResult?.defaults?.modelProvider,
    state.chatModelCatalog,
  );
}

function normalizeChatModelAvailabilityKey(value: string): string {
  const normalized = value.trim().toLowerCase();
  const separator = normalized.indexOf("/");
  if (separator <= 0) {
    return normalized;
  }
  return `${normalizeChatModelProviderId(normalized.slice(0, separator))}/${normalized.slice(
    separator + 1,
  )}`;
}

function catalogModelAvailabilityKey(entry: ModelCatalogEntry): string {
  return normalizeChatModelAvailabilityKey(buildQualifiedChatModelValue(entry.id, entry.provider));
}

function resolveCatalogChatModelValue(value: string, options: ChatModelSelectOption[]): string {
  const exactValue = value.trim().toLowerCase();
  if (!exactValue) {
    return value;
  }
  const normalizedValue = normalizeChatModelAvailabilityKey(value);
  for (const disabled of [false, true]) {
    const match = options.find(
      (option) =>
        Boolean(option.disabled) === disabled &&
        (option.value.trim().toLowerCase() === exactValue ||
          normalizeChatModelAvailabilityKey(option.value) === normalizedValue),
    );
    if (match) {
      return match.value;
    }
  }
  return value;
}

function buildChatModelOptions(
  catalog: ModelCatalogEntry[],
  displayLookup: ReturnType<typeof buildCatalogDisplayLookup>,
): ChatModelSelectOption[] {
  const seen = new Set<string>();
  const options: ChatModelSelectOption[] = [];

  for (const entry of catalog.toSorted(
    (left, right) =>
      Number(left.available === false) - Number(right.available === false) ||
      Number(left.provider.trim().toLowerCase() !== normalizeChatModelProviderId(left.provider)) -
        Number(
          right.provider.trim().toLowerCase() !== normalizeChatModelProviderId(right.provider),
        ),
  )) {
    if (entry.manualSelectionAllowed === false) {
      continue;
    }
    const option = buildChatModelOptionFromLookup(entry, displayLookup);
    const value = option.value.trim();
    const key = value.toLowerCase();
    if (!value || seen.has(key)) {
      continue;
    }
    seen.add(key);
    options.push({
      ...option,
      ...(entry.available === false
        ? { disabled: true, unavailableReason: entry.unavailableReason }
        : {}),
    });
  }
  return options;
}

export function resolveChatModelUnavailableReason(
  model: string | null | undefined,
  provider: string | null | undefined,
  catalog: ModelCatalogEntry[],
  agentRuntime?: string,
): ModelCatalogEntry["unavailableReason"] {
  const value = resolvePreferredServerChatModelValue(model, provider, catalog);
  const key = normalizeChatModelAvailabilityKey(value);
  let reason: ModelCatalogEntry["unavailableReason"];
  for (const catalogEntry of catalog) {
    // A session on a runtime choice is served by that route, not the model's default route.
    const entry =
      catalogModelAvailabilityKey(catalogEntry) === key
        ? resolveModelRuntimeEntry(catalogEntry, agentRuntime)
        : undefined;
    if (!entry) {
      continue;
    }
    if (entry.available !== false || !entry.unavailableReason) {
      return undefined;
    }
    // Any recovering route can still serve the selection. Do not let an alias's
    // permanent auth failure turn a transient catalog snapshot into a send gate.
    if (!reason || entry.unavailableReason === "cooldown") {
      reason = entry.unavailableReason;
    } else if (reason !== "cooldown" && entry.unavailableReason === "auth-failed") {
      reason = "auth-failed";
    }
  }
  return reason;
}

export function hasChatModelCatalogSelection(
  model: string | null | undefined,
  provider: string | null | undefined,
  catalog: ModelCatalogEntry[],
): boolean {
  const key = normalizeChatModelAvailabilityKey(
    resolvePreferredServerChatModelValue(model, provider, catalog),
  );
  return catalog.some(
    (entry) => entry.manualSelectionAllowed !== false && catalogModelAvailabilityKey(entry) === key,
  );
}

function hasConfiguredChatModelRoute(
  entry: Pick<ModelCatalogEntry, "available" | "unavailableReason">,
): boolean {
  // Failed credentials and cooldowns still describe a configured route.
  return (
    entry.available !== false ||
    entry.unavailableReason === "auth-failed" ||
    entry.unavailableReason === "cooldown"
  );
}

/** An empty catalog alone cannot establish that a configured model needs initial setup. */
export function hasNoConnectedChatModel(
  catalog: readonly ModelCatalogEntry[],
  auth: ModelAuthStatusResult | null | undefined,
): boolean {
  return Boolean(
    catalog.length > 0 &&
    auth &&
    auth.ts > 0 &&
    !auth.unavailable &&
    auth.providers.every(
      (provider) =>
        provider.status === "missing" &&
        provider.profiles.length === 0 &&
        !provider.apiKey &&
        !provider.nativeAuth,
    ) &&
    !catalog.some(
      (entry) =>
        hasConfiguredChatModelRoute(entry) ||
        entry.runtimeChoices?.some(hasConfiguredChatModelRoute),
    ),
  );
}

export function chatModelUnavailableMessage(
  reason: ModelCatalogEntry["unavailableReason"],
  inference?: "worker",
): string | undefined {
  if (inference === "worker" && (reason === "missing-auth" || reason === "auth-failed")) {
    return undefined;
  }
  if (reason === "missing-auth") {
    return t("modelSetup.missingAuth");
  }
  if (reason === "unsupported-runtime") {
    return t("chat.modelControls.runtimeUnavailable");
  }
  return reason === "auth-failed"
    ? `${t("modelSetup.failure.auth")}. ${t("modelSetup.failureGuidance.auth")}`
    : undefined;
}

export function prepareChatModelSelectCatalog(catalog: ModelCatalogEntry[]) {
  const availableKeys = new Set(
    catalog.filter((entry) => entry.available !== false).map(catalogModelAvailabilityKey),
  );
  // Catalog members already have a qualified identity. Prepare one retained inventory
  // so unavailable aliases cannot disambiguate labels for their selectable sibling.
  const pickerCatalog = catalog.filter(
    (entry) => entry.available !== false || !availableKeys.has(catalogModelAvailabilityKey(entry)),
  );
  const displayLookup = buildCatalogDisplayLookup(pickerCatalog);
  return { displayLookup, options: buildChatModelOptions(pickerCatalog, displayLookup) };
}

export function resolveChatModelSelectValues(
  state: ChatModelSelectStateInput,
  preparedOptions?: ChatModelSelectOption[],
) {
  let options = preparedOptions;
  const currentOverride = resolveChatModelOverrideValue(state);
  const defaultModel = resolveDefaultModelValue(state);
  if (!options) {
    const currentKey = normalizeChatModelAvailabilityKey(currentOverride);
    const defaultKey = normalizeChatModelAvailabilityKey(defaultModel);
    // Only these identities can change the returned values. Keep their aliases
    // together so the existing availability and canonical-provider ordering applies.
    const candidates = state.chatModelCatalog.filter((entry) => {
      const key = catalogModelAvailabilityKey(entry);
      return key === currentKey || key === defaultKey;
    });
    options = prepareChatModelSelectCatalog(candidates).options;
  }
  return {
    currentOverride: resolveCatalogChatModelValue(currentOverride, options),
    defaultModel: resolveCatalogChatModelValue(defaultModel, options),
  };
}

export function resolveChatModelSelectState(
  state: ChatModelSelectStateInput,
  { displayLookup, options } = prepareChatModelSelectCatalog(state.chatModelCatalog),
) {
  const { currentOverride, defaultModel } = resolveChatModelSelectValues(state, options);
  const defaultLabel = formatCatalogChatModelDisplayFromLookup(defaultModel, displayLookup);

  return {
    currentOverride,
    defaultModel,
    brandedLabel: displayLookup.get(
      normalizeAgentModelRefForConfig(currentOverride || defaultModel),
    )?.brandedLabel,
    defaultLabel: defaultModel ? `Default (${defaultLabel})` : t("chat.modelControls.defaultModel"),
    modelOverrideSource: resolveModelOverrideSource(state),
    options,
  };
}

export function normalizeChatFastModeInput(raw: string): FastMode | undefined {
  if (raw === "auto" || raw === "ultrafast") {
    return raw;
  }
  if (raw === "ultra") {
    return "ultrafast";
  }
  if (raw === "on") {
    return true;
  }
  if (raw === "off") {
    return false;
  }
  return undefined;
}

/** Plain-language reason a provider declined Fast for the session's model. */
function formatChatFastModeDeclined(reason: string, provider: string | null | undefined): string {
  return t(
    reason === "extra_usage_disabled"
      ? "chat.modelControls.fastDeclinedUsageCredits"
      : "chat.modelControls.fastDeclined",
    { provider: provider === "anthropic" ? "Anthropic" : (provider ?? ""), reason },
  );
}

export function resolveChatFastModeStatus(session: GatewaySessionRow | undefined): string {
  const mode = session?.effectiveFastMode ?? session?.fastMode;
  const value =
    mode === "auto"
      ? t("chat.commandResults.fast.autoValue", {
          seconds: String(session?.fastAutoOnSeconds ?? 60),
        })
      : mode === "ultrafast"
        ? t("chat.modelControls.ultrafast")
        : t(mode === true ? "chat.commandResults.fast.on" : "chat.commandResults.fast.off");
  const source = session?.effectiveFastModeSource;
  const sourceSuffix =
    source === "session"
      ? t("chat.commandResults.fast.sourceSession")
      : source === "agent"
        ? t("chat.commandResults.fast.sourceAgent")
        : source === "config"
          ? t("chat.commandResults.fast.sourceModel")
          : source === "default"
            ? t("chat.commandResults.fast.sourceDefault")
            : "";
  const status = `${t("chat.commandResults.fast.current", { value })}${sourceSuffix}.`;
  return session?.fastModeDeclinedReason
    ? `${status} ${formatChatFastModeDeclined(session.fastModeDeclinedReason, session.modelProvider)}`
    : status;
}

function resolveFastModeProvider(
  value: string,
  catalog: ModelCatalogEntry[],
  sessionProvider: string | null,
  defaultProvider: string | null,
): string | null {
  const normalizedValue = value.trim().toLowerCase();
  if (!normalizedValue) {
    return sessionProvider ?? defaultProvider;
  }
  const idProviders = new Set<string>();
  const qualifiedProviders = new Set<string>();
  let hasCatalogMatch = false;
  for (const entry of catalog) {
    const matchesId = entry.id.trim().toLowerCase() === normalizedValue;
    const matchesQualified =
      buildQualifiedChatModelValue(entry.id, entry.provider).trim().toLowerCase() ===
      normalizedValue;
    if (!matchesId && !matchesQualified) {
      continue;
    }
    hasCatalogMatch = true;
    const provider = normalizeChatModelProviderId(entry.provider);
    if (provider) {
      if (matchesId) {
        idProviders.add(provider);
      }
      if (matchesQualified) {
        qualifiedProviders.add(provider);
      }
    }
  }
  if (qualifiedProviders.size === 1) {
    return [...qualifiedProviders][0] ?? null;
  }
  if (
    sessionProvider &&
    idProviders.has(sessionProvider) &&
    !qualifiedProviders.has(sessionProvider)
  ) {
    return sessionProvider;
  }
  if (idProviders.size === 1) {
    return [...idProviders][0] ?? null;
  }
  // An ambiguous catalog match must not be replaced by a stale session/default provider.
  return hasCatalogMatch ? null : (sessionProvider ?? defaultProvider);
}

function isChatStandardOnlySpeed(
  entry: Pick<ModelCatalogEntry, "supportsFastMode" | "serviceTiers"> | undefined,
  canRecoverRejectedTier: boolean,
): boolean {
  return (
    entry?.serviceTiers !== undefined &&
    !entry.serviceTiers.some((tier) => tier === "priority" || tier === "ultrafast") &&
    (canRecoverRejectedTier ||
      (entry.supportsFastMode === false &&
        entry.serviceTiers.length === 1 &&
        entry.serviceTiers[0] === "default"))
  );
}

export function resolveChatFastModeSelectState(input: {
  catalog: ModelCatalogEntry[];
  connected: boolean;
  currentModelOverride: string;
  fastModeTarget?: Omit<ChatFastModeTarget, "agentRuntime"> & {
    agentRuntime?: Pick<NonNullable<ChatFastModeTarget["agentRuntime"]>, "id">;
  };
  gatewayAvailable: boolean;
  loading: boolean;
  sessionsResult: {
    defaults: Partial<Pick<SessionsListResult["defaults"], "model" | "modelProvider">>;
  } | null;
}): ChatFastModeSelectState {
  const activeRow = input.fastModeTarget;
  const activeProvider = normalizeChatModelProviderId(activeRow?.modelProvider ?? "") || null;
  const defaultProvider =
    normalizeChatModelProviderId(input.sessionsResult?.defaults?.modelProvider ?? "") || null;
  const effectiveProvider = resolveFastModeProvider(
    input.currentModelOverride,
    input.catalog,
    activeProvider,
    defaultProvider,
  );
  const configuredOverride =
    activeRow?.fastMode === "auto" || activeRow?.fastMode === "ultrafast"
      ? activeRow.fastMode
      : activeRow?.fastMode === true
        ? "on"
        : activeRow?.fastMode === false
          ? "off"
          : "";
  const isOpenAI = effectiveProvider === "openai";
  const savedMode = activeRow?.effectiveFastMode ?? activeRow?.fastMode;
  const selectedValue = normalizeChatModelAvailabilityKey(
    input.currentModelOverride
      ? normalizeChatModelOverrideValue(input.currentModelOverride, input.catalog)
      : resolvePreferredServerChatModelValue(
          activeRow?.model ?? input.sessionsResult?.defaults?.model,
          effectiveProvider,
          input.catalog,
        ),
  );
  const selectedEntries = input.catalog
    .filter((entry) => catalogModelAvailabilityKey(entry) === selectedValue)
    .map((entry) => ({
      entry,
      runtime: resolveModelRuntimeEntry(entry, activeRow?.agentRuntime?.id),
    }));
  const applicability = new Set(
    selectedEntries.map(({ entry, runtime }) => (runtime ?? entry).supportsFastMode),
  );
  const selectedSupport = applicability.size === 1 ? [...applicability][0] : undefined;
  const requestSupported = selectedSupport ?? isChatFastModeProviderSupported(effectiveProvider);
  const everySelected = (
    predicate: (selected: (typeof selectedEntries)[number]) => boolean | undefined,
  ) => selectedEntries.length > 0 && selectedEntries.every(predicate);
  const ultrafastOffered =
    requestSupported &&
    everySelected(
      ({ runtime }) => runtime?.available === true && runtime.serviceTiers?.includes("ultrafast"),
    );
  // The transport owns recovery support; provider and runtime names do not identify the endpoint.
  const canRecoverRejectedTier = everySelected(
    ({ runtime }) => runtime?.supportsServiceTierRecovery === true,
  );
  const standardOnly = everySelected(({ runtime }) =>
    isChatStandardOnlySpeed(runtime, canRecoverRejectedTier),
  );
  const fastUnavailable =
    isOpenAI &&
    canRecoverRejectedTier &&
    everySelected(
      ({ runtime }) =>
        runtime?.serviceTiers !== undefined && !runtime.serviceTiers.includes("priority"),
    );
  const ultrafastUnavailable = everySelected(
    ({ runtime }) =>
      runtime?.serviceTiers !== undefined && !runtime.serviceTiers.includes("ultrafast"),
  );
  if (isOpenAI && canRecoverRejectedTier && savedMode === "ultrafast" && ultrafastUnavailable) {
    return {
      active: false,
      currentOverride: "",
      persistedOverride: configuredOverride,
      selectionUnavailable: true,
      disabled: !input.connected || input.loading || !input.gatewayAvailable,
      label: t("chat.modelControls.ultrafastUnavailable"),
      nextValue: requestSupported && !standardOnly ? "off" : "",
      supported: true,
      ultrafastSupported: false,
    };
  }
  const effectiveMode =
    standardOnly || (fastUnavailable && savedMode !== "ultrafast") ? false : savedMode;
  const currentOverride =
    isOpenAI || standardOnly
      ? effectiveMode === true
        ? "on"
        : effectiveMode === "auto" || effectiveMode === "ultrafast"
          ? effectiveMode
          : "off"
      : configuredOverride;
  const supported = requestSupported && !standardOnly;
  // A request that cannot carry Fast runs at its standard tier, whatever the saved or
  // inherited preference says. Keep that preference without exposing a no-op speed control.
  // A saved Ultrafast setting remains Ultrafast when only Ultrafast access is unavailable.
  const runningMode = requestSupported ? effectiveMode : false;
  const active = runningMode === true || runningMode === "auto" || runningMode === "ultrafast";
  const label =
    runningMode === "auto"
      ? "Auto"
      : runningMode === "ultrafast"
        ? "Ultrafast"
        : active
          ? "Fast"
          : isOpenAI || currentOverride === "off"
            ? "Standard"
            : "Default";
  // For mapped providers an active toggle always writes an explicit off: the
  // inherited baseline is unknowable while an override exists, and clearing
  // could land on a fast default, turning the click into a visible no-op.
  // /fast default remains the way back to the inherited setting.
  const nextValue: ChatFastModeSelectValue = standardOnly
    ? "off"
    : !requestSupported
      ? ""
      : active || fastUnavailable
        ? "off"
        : "on";
  const requestedTier = runningMode === "ultrafast" ? "ultrafast" : active ? "priority" : undefined;
  const observation = selectedEntries
    .flatMap(({ runtime }) => runtime?.serviceTierObservations ?? [])
    .find((value) => value.requestedTier === requestedTier);
  const declinedReason = supported && !active ? activeRow?.fastModeDeclinedReason : undefined;
  const declinedHint = declinedReason
    ? formatChatFastModeDeclined(declinedReason, effectiveProvider)
    : undefined;
  return {
    active,
    currentOverride,
    fastUnavailable,
    persistedOverride: configuredOverride,
    disabled: !supported || !input.connected || input.loading || !input.gatewayAvailable,
    label,
    ...(declinedHint ? { declined: true as const } : {}),
    hint: declinedHint
      ? declinedHint
      : observation
        ? observation.responseTier
          ? t("chat.modelControls.tierDowngrade", {
              requested: label,
              served: observation.responseTier,
            })
          : t("chat.modelControls.tierRejected", { requested: label })
        : undefined,
    nextValue,
    supported,
    ultrafastSupported: ultrafastUnavailable ? false : ultrafastOffered || undefined,
  };
}
