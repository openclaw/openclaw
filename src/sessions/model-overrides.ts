import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  MODEL_SELECTION_LOCKED_MESSAGE,
  ModelSelectionLockedError,
} from "./model-selection-error.js";

export {
  MODEL_SELECTION_LOCKED_MESSAGE,
  ModelSelectionLockedError,
} from "./model-selection-error.js";

export type ModelOverrideSelection =
  | { provider: string; model: string; isDefault?: boolean; resetToDefault?: true }
  | { provider?: undefined; model?: undefined; isDefault: true };

export const MODEL_SELECTION_LOCKED_RESET_MESSAGE =
  "This session cannot be reset while model selection is locked.";
export const MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE =
  "Model-selection-locked sessions cannot create child sessions from parent context.";

export function isModelSelectionLocked(
  entry: Pick<SessionEntry, "modelSelectionLocked" | "subscriptionOnly"> | undefined,
  scope: "selection" | "run" = "selection",
): boolean {
  return (
    entry?.modelSelectionLocked === true || (scope === "run" && entry?.subscriptionOnly === true)
  );
}

export function resolveOneShotModelRunError(
  entry: Pick<SessionEntry, "modelSelectionLocked" | "subscriptionOnly"> | undefined,
): string | undefined {
  if (!isModelSelectionLocked(entry, "run")) {
    return undefined;
  }
  return entry?.subscriptionOnly
    ? "Claude subscription chats cannot be used for one-shot model runs. Start a separate chat."
    : "Agent harness-owned sessions cannot be used for one-shot model runs.";
}

export function assertModelSelectionUnlocked(
  entry: SessionEntry,
  message = MODEL_SELECTION_LOCKED_MESSAGE,
): void {
  if (isModelSelectionLocked(entry)) {
    throw new ModelSelectionLockedError(message);
  }
}

function clearDefinedFields(entry: SessionEntry, ...keys: (keyof SessionEntry)[]): boolean {
  let updated = false;
  for (const key of keys) {
    if (entry[key] !== undefined) {
      delete entry[key];
      updated = true;
    }
  }
  return updated;
}

function setField<K extends keyof SessionEntry>(
  entry: SessionEntry,
  key: K,
  value: SessionEntry[K],
): boolean {
  if (entry[key] === value) {
    return false;
  }
  entry[key] = value;
  return true;
}

export function applyModelOverrideToSessionEntry(params: {
  entry: SessionEntry;
  selection: ModelOverrideSelection;
  profileOverride?: string;
  profileOverrideSource?: "auto" | "user";
  preserveAuthProfileOverride?: boolean;
  selectionSource?: "auto" | "user";
  explicitDefaultSelection?: boolean;
  markLiveSwitchPending?: boolean;
}): { updated: boolean } {
  const { entry, selection, profileOverride } = params;
  assertModelSelectionUnlocked(entry);
  const profileOverrideSource = params.profileOverrideSource ?? "user";
  const selectionSource = params.selectionSource ?? "user";
  let updated: boolean;
  let selectionUpdated: boolean;
  let profileUpdated = false;

  const retainSubscriptionPin =
    entry.subscriptionOnly &&
    selection.provider &&
    !selection.resetToDefault &&
    entry.providerOverride === selection.provider &&
    entry.modelOverride === selection.model &&
    !profileOverride;
  if (selection.isDefault && !retainSubscriptionPin) {
    selectionUpdated = params.explicitDefaultSelection
      ? setField(entry, "modelOverrideSource", "default")
      : clearDefinedFields(entry, "modelOverrideSource");
    selectionUpdated =
      clearDefinedFields(entry, "providerOverride", "modelOverride") || selectionUpdated;
    if (entry.subscriptionOnly && (!selection.provider || selection.resetToDefault)) {
      selectionUpdated =
        clearDefinedFields(
          entry,
          "agentRuntimeOverride",
          "agentRuntimeOverrideSource",
          "nativeRuntimeConsent",
        ) || selectionUpdated;
    }
    updated = clearDefinedFields(entry, "modelOverrideRouteResolution") || selectionUpdated;
  } else {
    selectionUpdated = setField(entry, "providerOverride", selection.provider);
    selectionUpdated = setField(entry, "modelOverride", selection.model) || selectionUpdated;
    updated = setField(entry, "modelOverrideSource", selectionSource) || selectionUpdated;
    updated = setField(entry, "modelOverrideRouteResolution", "resolved") || updated;
  }
  updated =
    clearDefinedFields(
      entry,
      "modelOverrideFallbackOriginProvider",
      "modelOverrideFallbackOriginModel",
    ) || updated;

  if (
    (selectionUpdated && selectionSource === "user") ||
    (profileOverride && profileOverrideSource === "user")
  ) {
    updated = clearDefinedFields(entry, "subscriptionOnly") || updated;
  }
  const runtimeModel = normalizeOptionalString(entry.model) ?? "";
  const runtimeProvider = normalizeOptionalString(entry.modelProvider) ?? "";
  const runtimePresent = runtimeModel.length > 0 || runtimeProvider.length > 0;
  const runtimeAligned =
    runtimeModel === selection.model &&
    (runtimeProvider.length === 0 || runtimeProvider === selection.provider);
  if (runtimePresent && (selectionUpdated || !runtimeAligned)) {
    updated = clearDefinedFields(entry, "model", "modelProvider") || updated;
  }

  if (selection.isDefault && runtimePresent && !runtimeAligned) {
    selectionUpdated = true;
  }

  const shouldClearModelDerivedState = selectionUpdated || (runtimePresent && !runtimeAligned);
  if (shouldClearModelDerivedState) {
    updated =
      clearDefinedFields(
        entry,
        "contextTokens",
        "contextTokensSource",
        "contextBudgetStatus",
        "promptCacheExpiresAt",
      ) || updated;
  }

  if (profileOverride) {
    profileUpdated = setField(entry, "authProfileOverride", profileOverride);
    profileUpdated =
      setField(entry, "authProfileOverrideSource", profileOverrideSource) || profileUpdated;
  } else if (!params.preserveAuthProfileOverride) {
    profileUpdated = clearDefinedFields(entry, "authProfileOverride", "authProfileOverrideSource");
  }
  updated = profileUpdated || updated;
  if (profileOverride || !params.preserveAuthProfileOverride) {
    updated = clearDefinedFields(entry, "authProfileOverrideCompactionCount") || updated;
  }

  if (updated) {
    if ((selectionUpdated || profileUpdated) && params.markLiveSwitchPending) {
      entry.liveModelSwitchPending = true;
    }
    delete entry.fallbackNotice;
    entry.updatedAt = Date.now();
  }

  return { updated };
}

export function repairProviderWrappedModelOverride(params: {
  entry: SessionEntry;
  defaultProvider: string;
  defaultModel?: string;
  isKnownRoute: (ref: { provider: string; model: string }) => boolean;
}): { updated: boolean } {
  const overrideProvider = normalizeOptionalString(params.entry.providerOverride);
  const overrideModel = normalizeOptionalString(params.entry.modelOverride);
  if (!overrideProvider || !overrideModel) {
    return { updated: false };
  }
  if (params.isKnownRoute({ provider: overrideProvider, model: overrideModel })) {
    return { updated: false };
  }

  const wrappedModel = `${overrideProvider}/${overrideModel}`;
  const runtimeProvider = normalizeOptionalString(params.entry.modelProvider);
  const runtimeModel = normalizeOptionalString(params.entry.model);
  if (runtimeProvider && runtimeModel === wrappedModel && runtimeProvider !== overrideProvider) {
    return applyModelOverrideToSessionEntry({
      entry: params.entry,
      selection: {
        provider: runtimeProvider,
        model: runtimeModel,
        isDefault:
          runtimeProvider === params.defaultProvider && runtimeModel === params.defaultModel,
      },
      selectionSource: params.entry.modelOverrideSource === "auto" ? "auto" : "user",
    });
  }

  if (params.defaultProvider !== overrideProvider && params.defaultModel === wrappedModel) {
    return applyModelOverrideToSessionEntry({
      entry: params.entry,
      selection: {
        provider: params.defaultProvider,
        model: params.defaultModel,
        isDefault: true,
      },
    });
  }

  return { updated: false };
}
