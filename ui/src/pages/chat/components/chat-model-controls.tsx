import { createMemo, type Accessor } from "solid-js";
import { resolveModelRuntimeRoute } from "../../../../../src/shared/model-runtime-route.js";
import { modelMakerIconHint } from "../../../components/provider-icon-data.ts";
import { t as translate } from "../../../i18n/index.ts";
import { registerModelControlsEnglish } from "../../../i18n/locales/en-model-controls.ts";
import { resolveDaybreakAccessProgram } from "../../../lib/chat/daybreak-access-program.ts";
import {
  chatModelKey,
  isChatModelIdentityMatch,
  resolveChatModelIdentity,
  resolvePreferredServerChatModelValue,
  stripChatModelReleaseDateSuffix,
} from "../../../lib/chat/model-ref.ts";
import {
  hasNoConnectedChatModel,
  prepareChatModelSelectCatalog,
  resolveChatFastModeSelectState,
  resolveChatModelSelectState,
  resolveChatModelTarget,
} from "../../../lib/chat/model-select-state.ts";
import { resolveChatThinkingSelectState } from "../../../lib/chat/thinking.ts";
import type { ChatModelCatalogState } from "../../../lib/model-catalog-store.ts";
import {
  isSessionRuntimePinned,
  resolveModelRuntimeEntry,
} from "../../../lib/model-runtime-choice.ts";
import { i18nRevision, registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { ChatEffortPicker, type ChatEffortPickerParams } from "./chat-effort-picker.tsx";
import {
  prepareChatModelCatalog,
  resolveChatModelPickerLabel,
} from "./chat-model-catalog-presentation.ts";
import type { ChatModelControlsProps } from "./chat-model-controls.types.ts";
import {
  isModelPickerOptionSelected,
  type ChatModelPickerOption,
} from "./chat-model-picker-options.ts";
import { ChatModelPicker, type ChatModelPickerParams } from "./chat-model-picker.tsx";

registerEnglishCatalog(registerModelControlsEnglish);

function formatPickerModelLabel(label: string): string {
  const match = /^Default \((.+)\)$/u.exec(label);
  return match?.[1] ?? label;
}

const MODEL_SELECTION_SCOPE_LABELS = new Map([
  ["session", "chat.modelControls.selectionScopeSession"],
  ["agent", "chat.modelControls.selectionScopeAgent"],
  ["global", "chat.modelControls.selectionScopeGlobal"],
]);

function resolveCatalogTriggerStatus(
  state: ChatModelCatalogState,
  optionCount: number,
): string | undefined {
  if (state.status === "offline") {
    return undefined;
  }
  if (state.status === "error") {
    return optionCount === 0 ? t("chat.modelControls.modelsUnavailable") : undefined;
  }
  if (state.hasSnapshot && optionCount === 0) {
    return t("chat.modelControls.noModelsAvailable");
  }
  return undefined;
}

type ModelControlsViewProps = ChatModelControlsProps & {
  showEffort?: boolean;
  initialDefaultsPending?: boolean;
};

function createChatModelControls(props: ModelControlsViewProps): Accessor<{
  model: ChatModelPickerParams;
  effort: ChatEffortPickerParams;
  showEffort: boolean;
}> {
  const catalogEntries = createMemo(() => props.modelCatalog);
  const catalogIndex = createMemo(() => prepareChatModelCatalog(catalogEntries()));
  const selectCatalog = createMemo(() => prepareChatModelSelectCatalog(catalogEntries()));
  const selectionInputs = createMemo(
    () => {
      const state = props.modelCatalogState;
      const session = props.selectedSession;
      const defaults = props.sessionsResult?.defaults;
      const overrides = props.modelOverrides;
      return [
        state.modelSelectionPolicy,
        state.retired === true,
        state.initialized,
        props.modelSelectionTarget,
        props.agentDefaultModel,
        overrides,
        props.sessionKey,
        props.modelSwitching,
        props.selectedAgentRuntime,
        props.modelSelectionLocked,
        props.sessionRowCurrent,
        session?.model,
        session?.modelProvider,
        session?.modelDisplayName,
        session?.modelOverrideSource,
        session?.runtimeSelectionLocked,
        session?.contextTokens,
        session?.agentRuntime?.id,
        isSessionRuntimePinned(session?.agentRuntime),
        defaults?.model,
        defaults?.modelProvider,
        defaults?.agentRuntime?.id,
        state.modelSelectionPolicy?.restricted,
        state.modelSelectionPolicy?.defaultModel,
        overrides?.[props.sessionKey],
        overrides !== undefined && Object.hasOwn(overrides, props.sessionKey),
        t("chat.modelControls.defaultWithModel"),
        t("chat.selectors.lockedSessionModel"),
      ] as const;
    },
    { equals: (before, after) => before.every((value, index) => value === after[index]) },
  );
  const selection = createMemo(() => {
    const [
      policy,
      retired,
      initialized,
      modelSelectionTarget,
      agentDefaultModel,
      modelOverrides,
      sessionKey,
      modelSwitching,
      selectedRuntimeOverride,
      modelSelectionLocked,
      sessionRowCurrent,
      sessionModel,
      sessionProvider,
      sessionModelDisplayName,
      sessionOverrideSource,
      sessionRuntimeLocked,
      sessionContextTokens,
      sessionRuntimeId,
      sessionRuntimePinned,
      defaultsModel,
      defaultsProvider,
      defaultsRuntimeId,
    ] = selectionInputs();
    const modelCatalog = catalogEntries();
    const catalog = catalogIndex();
    const uninitialized = initialized === false;
    const catalogOwnsChoices = retired || uninitialized || policy?.restricted === true;
    const selectionScopeLabel = MODEL_SELECTION_SCOPE_LABELS.get(modelSelectionTarget ?? "");
    const {
      currentOverride: rawCurrentOverride,
      defaultModel,
      defaultLabel,
      brandedLabel,
      modelOverrideSource,
      options: selectOptions,
    } = resolveChatModelSelectState(
      {
        activeSession: {
          model: sessionModel,
          modelProvider: sessionProvider,
          modelOverrideSource: sessionOverrideSource,
        },
        agentDefaultModel,
        chatModelCatalog: modelCatalog,
        modelOverrides: modelOverrides ?? {},
        sessionKey,
        sessionsResult: { defaults: { model: defaultsModel, modelProvider: defaultsProvider } },
        modelSelectionPolicy: policy,
        catalogRetired: retired,
        catalogInitialized: initialized,
      },
      selectCatalog(),
    );
    const { currentOverride, selectedEntry, selectedAgentRuntime } = resolveChatModelTarget({
      current: retired ? "" : rawCurrentOverride,
      fallback: defaultModel,
      restricted: catalogOwnsChoices,
      locked: modelSelectionLocked,
      source: modelOverrideSource,
      runtime: selectedRuntimeOverride ?? sessionRuntimeId,
      runtimePinned: sessionRuntimePinned,
      entry: (value) => catalog.entry(value),
      catalog: modelCatalog,
    });
    const runtimeSelectionLocked = sessionRuntimeLocked === true;
    const currentProviderHint = sessionProvider ?? "";
    const defaultProviderHint = defaultsProvider ?? "";
    const defaultCatalogEntry = catalog.entry(defaultModel);
    const sessionModelValue = resolvePreferredServerChatModelValue(
      sessionModel,
      sessionProvider,
      modelCatalog,
    );
    const selectedValue = currentOverride || defaultModel;
    const labelValue =
      uninitialized && !retired && sessionRowCurrent ? rawCurrentOverride : selectedValue;
    const rowLabel =
      !selectedEntry && labelValue && labelValue === sessionModelValue
        ? sessionModelDisplayName?.trim()
        : undefined;
    const canonicalDefaultLabel = resolveChatModelPickerLabel(defaultCatalogEntry, defaultLabel);
    const pickerDefaultLabel =
      defaultModel && canonicalDefaultLabel !== defaultLabel
        ? translate("chat.modelControls.defaultWithModel", { model: canonicalDefaultLabel })
        : defaultLabel;
    const defaultCommit =
      policy?.restricted && !currentOverride && sessionRuntimePinned ? defaultModel : "";
    const modelOptions: ChatModelPickerOption[] = selectOptions.flatMap((option) => {
      const catalogEntry = catalog.entry(option.value);
      const isDefault =
        option.value === defaultModel ||
        (catalogEntry !== undefined && catalogEntry === defaultCatalogEntry);
      const agentRuntime = catalogEntry?.agentRuntime;
      const agentRuntimeId =
        agentRuntime &&
        (agentRuntime.source === "model" ||
          agentRuntime.source === "provider" ||
          resolveModelRuntimeRoute(catalogEntry?.provider ?? "", agentRuntime.id))
          ? agentRuntime.id.trim()
          : undefined;
      const pickerOption: ChatModelPickerOption = {
        ...(catalogEntry?.runtimeChoices?.length && !runtimeSelectionLocked
          ? { agentRuntime: agentRuntime?.id ?? null, agentRuntimeId: agentRuntime?.id }
          : {}),
        catalogBacked: true,
        catalogName: catalogEntry?.name.trim(),
        family: modelMakerIconHint(catalogEntry),
        commitValue: isDefault ? defaultCommit : option.value,
        isDefault,
        value: option.value,
        label: resolveChatModelPickerLabel(catalogEntry, option.label),
        contextTokens: catalogEntry?.contextTokens,
        contextWindow: catalogEntry?.contextWindow,
        supportsAudio: catalogEntry?.input?.includes("audio"),
        supportsTools: catalogEntry?.supportsTools,
        recommended: catalogEntry?.recommended,
        disabled: option.disabled,
        unavailableReason: option.disabled ? option.unavailableReason : undefined,
        unavailableUntil: catalogEntry?.unavailableUntil,
        provider: catalog.provider(
          option.value,
          isDefault
            ? defaultProviderHint
            : option.value === currentOverride
              ? currentProviderHint
              : "",
        ),
      };
      if (catalogEntry?.providerName || catalogEntry?.providerIcon) {
        pickerOption.presentation = catalogEntry;
      }
      if (agentRuntimeId) {
        pickerOption.agentRuntimeId = agentRuntimeId;
      }
      if (isDefault && sessionRuntimePinned && resolveModelRuntimeRoute(pickerOption.provider)) {
        pickerOption.agentRuntimeId = defaultsRuntimeId?.trim() || undefined;
      }
      const options = [pickerOption];
      for (const choice of runtimeSelectionLocked ? [] : (catalogEntry?.runtimeChoices ?? [])) {
        if (choice.manualSelectionAllowed === false) {
          continue;
        }
        options.push({
          catalogBacked: true,
          catalogName: pickerOption.catalogName,
          ...(pickerOption.presentation ? { presentation: pickerOption.presentation } : {}),
          family: pickerOption.family,
          value: option.value,
          commitValue: option.value,
          isDefault: false,
          label: resolveChatModelPickerLabel(catalogEntry, option.label, choice.agentRuntime.id),
          provider: pickerOption.provider,
          agentRuntime: choice.agentRuntime.id,
          runtimeOverride: choice.agentRuntime.id,
          agentRuntimeId: choice.agentRuntime.id,
          contextTokens: choice.contextTokens,
          contextWindow: choice.contextWindow,
          supportsAudio: choice.input?.includes("audio"),
          supportsTools: choice.supportsTools,
          disabled: choice.available === false,
          unavailableReason: choice.unavailableReason,
          unavailableUntil: choice.unavailableUntil,
          recommended: pickerOption.recommended,
        });
      }
      return options;
    });
    const sessionModelPinned =
      sessionOverrideSource === "user" || (!runtimeSelectionLocked && sessionRuntimePinned);
    if (
      defaultModel &&
      (sessionModelPinned || policy?.restricted) &&
      !retired &&
      !uninitialized &&
      !modelOptions.some((option) => option.isDefault)
    ) {
      modelOptions.unshift({
        commitValue: defaultCommit,
        isDefault: true,
        value: defaultModel,
        label: formatPickerModelLabel(pickerDefaultLabel),
        provider: catalog.provider(defaultModel, defaultProviderHint),
      });
    }
    const currentCatalogEntry = catalog.entry(currentOverride);
    if (
      currentOverride &&
      (!catalogOwnsChoices || currentCatalogEntry) &&
      currentCatalogEntry?.manualSelectionAllowed !== false &&
      modelOptions.length > 0 &&
      !modelOptions.some((option) => option.value === currentOverride)
    ) {
      modelOptions.push({
        commitValue: currentOverride,
        contextTokens: currentCatalogEntry?.contextTokens,
        contextWindow: currentCatalogEntry?.contextWindow,
        supportsAudio: currentCatalogEntry?.input?.includes("audio"),
        supportsTools: currentCatalogEntry?.supportsTools,
        disabled: currentCatalogEntry?.available === false,
        unavailableReason:
          currentCatalogEntry?.available === false
            ? currentCatalogEntry.unavailableReason
            : undefined,
        isDefault: false,
        value: currentOverride,
        label: resolveChatModelPickerLabel(
          currentCatalogEntry,
          currentCatalogEntry?.name.trim() || rowLabel || currentOverride,
        ),
        provider: catalog.provider(currentOverride, currentProviderHint),
      });
    }
    const defaultRuntime = defaultCatalogEntry?.agentRuntime?.id ?? defaultsRuntimeId;
    const pickerValue =
      modelOverrideSource === null &&
      (!selectedAgentRuntime || selectedAgentRuntime === defaultRuntime)
        ? ""
        : currentOverride || defaultModel;
    const activeModelOption = modelOptions.find((option) =>
      isModelPickerOptionSelected(option, pickerValue, selectedAgentRuntime),
    );
    if (
      activeModelOption?.isDefault &&
      policy?.restricted &&
      rawCurrentOverride &&
      !currentOverride
    ) {
      activeModelOption.resetsHiddenModel = true;
    }
    const activeSessionModel = catalog.entry(sessionModelValue);
    const activeOptionModel = activeModelOption
      ? catalog.entry(activeModelOption.value)
      : undefined;
    const activeSessionRuntime = sessionRuntimeId?.trim().toLowerCase();
    const activeOptionRuntime = (
      resolveModelRuntimeEntry(activeOptionModel, activeModelOption?.agentRuntime)?.agentRuntime
        ?.id ?? (activeModelOption?.isDefault ? defaultsRuntimeId : undefined)
    )
      ?.trim()
      .toLowerCase();
    const activeRuntimeMatches =
      Boolean(activeSessionRuntime) && activeSessionRuntime === activeOptionRuntime;
    if (
      !modelSwitching &&
      activeModelOption &&
      sessionContextTokens &&
      activeRuntimeMatches &&
      activeSessionModel !== undefined &&
      activeSessionModel === activeOptionModel
    ) {
      activeModelOption.contextTokens = sessionContextTokens;
    }
    const triggerRuntime = selectedAgentRuntime ?? defaultRuntime;
    const hiddenLockedModel =
      modelSelectionLocked === true && !currentOverride && !(uninitialized && rowLabel);
    const committedModelLabel = hiddenLockedModel
      ? translate("chat.selectors.lockedSessionModel")
      : resolveChatModelPickerLabel(
          selectedEntry,
          formatPickerModelLabel(
            selectOptions.find((entry) => entry.value === currentOverride)?.label ??
              (currentCatalogEntry?.name.trim() || rowLabel || currentOverride || defaultLabel),
          ),
          currentOverride || defaultModel ? triggerRuntime : null,
        );
    return {
      runtimeEntry: hiddenLockedModel
        ? undefined
        : resolveModelRuntimeEntry(selectedEntry, triggerRuntime),
      policy,
      retired,
      uninitialized,
      selectionScopeLabel,
      currentOverride,
      defaultModel,
      modelOptions,
      activeModelOption,
      pickerValue,
      selectedAgentRuntime,
      sessionModelPinned,
      committedModelLabel,
      triggerBrandedLabel:
        brandedLabel && selectedEntry && (!modelSelectionLocked || currentOverride)
          ? resolveChatModelPickerLabel(selectedEntry, brandedLabel, triggerRuntime)
          : undefined,
    };
  });
  const activeModelIdentity = createMemo(() =>
    resolveChatModelIdentity(
      props.selectedSession?.activeModel,
      props.selectedSession?.activeModelProvider,
      props.modelCatalog,
    ),
  );
  const activeModelUndatedIdentity = createMemo(() =>
    stripChatModelReleaseDateSuffix(activeModelIdentity()),
  );
  const savedModelIdentity = createMemo(() => {
    const { currentOverride, defaultModel } = selection();
    return Object.hasOwn(props.modelOverrides ?? {}, props.sessionKey)
      ? chatModelKey(currentOverride || defaultModel)
      : resolveChatModelIdentity(
          props.selectedSession?.model,
          props.selectedSession?.modelProvider,
          props.modelCatalog,
        ) || chatModelKey(defaultModel);
  });
  // Local run state plus the reconciled session row; run-terminal reconciliation
  // clears stale hasActiveRun entries when a reply ends.
  const replyActive = () =>
    Boolean(props.activeRunId) ||
    props.sending ||
    props.stream !== null ||
    props.selectedSession?.hasActiveRun === true;
  // Only promise a next-turn change when a model save was observed during the
  // active reply and the saved preference currently matches that change.
  let replyPreferenceTracking = false;
  let savedModelAtReplyStart = "";
  let pendingSavedModel: string | undefined;
  let wasModelSavePending = false;
  let preferenceChanged = false;
  const preferenceChangedDuringReply = createMemo(() => {
    const active = replyActive();
    const savePending = props.modelSettingsPending === true;
    const saved = savedModelIdentity();
    if (!active) {
      replyPreferenceTracking = false;
      savedModelAtReplyStart = "";
      pendingSavedModel = undefined;
      wasModelSavePending = false;
      preferenceChanged = false;
      return preferenceChanged;
    }
    if (!replyPreferenceTracking) {
      replyPreferenceTracking = true;
      savedModelAtReplyStart = saved;
      pendingSavedModel = undefined;
      wasModelSavePending = savePending;
      preferenceChanged = false;
      return preferenceChanged;
    }
    const changedFromStart = Boolean(
      saved && savedModelAtReplyStart && saved !== savedModelAtReplyStart,
    );
    if (!changedFromStart) {
      preferenceChanged = false;
    } else if (savePending || wasModelSavePending) {
      pendingSavedModel = saved;
      preferenceChanged = true;
    } else if (pendingSavedModel === saved) {
      preferenceChanged = true;
    }
    wasModelSavePending = savePending;
    return preferenceChanged;
  });
  const fastModeInputs = createMemo(
    () => {
      const target = props.fastModeTarget ?? props.selectedSession;
      const defaults = props.sessionsResult?.defaults;
      return [
        catalogEntries(),
        selection().currentOverride,
        target?.model,
        target?.modelProvider,
        target?.agentRuntime?.id,
        target?.fastMode,
        target?.effectiveFastMode,
        defaults?.model,
        defaults?.modelProvider,
        props.connected,
        props.gatewayAvailable,
        props.loading,
      ] as const;
    },
    { equals: (before, after) => before.every((value, index) => value === after[index]) },
  );
  const resolvedFastMode = createMemo(() => {
    i18nRevision();
    const [
      catalog,
      currentModelOverride,
      model,
      modelProvider,
      runtimeId,
      fastMode,
      effectiveFastMode,
      defaultModel,
      defaultProvider,
      connected,
      gatewayAvailable,
      loading,
    ] = fastModeInputs();
    return resolveChatFastModeSelectState({
      catalog,
      connected,
      currentModelOverride,
      fastModeTarget: {
        model,
        modelProvider,
        agentRuntime: runtimeId === undefined ? undefined : { id: runtimeId },
        fastMode,
        effectiveFastMode,
      },
      gatewayAvailable,
      loading,
      sessionsResult: { defaults: { model: defaultModel, modelProvider: defaultProvider } },
    });
  });
  return createMemo(() => {
    const {
      runtimeEntry,
      policy,
      retired,
      uninitialized,
      selectionScopeLabel,
      currentOverride,
      defaultModel,
      modelOptions,
      activeModelOption,
      pickerValue,
      selectedAgentRuntime,
      sessionModelPinned,
      committedModelLabel,
      triggerBrandedLabel,
    } = selection();
    const catalogState = props.modelCatalogState;
    const setupRequired =
      catalogState.hasSnapshot &&
      catalogState.status === "ready" &&
      !catalogState.pendingProviders?.length &&
      !policy?.restricted &&
      !(
        props.selectedSession?.placement?.state === "active" &&
        props.selectedSession.placement.inference === "worker"
      ) &&
      hasNoConnectedChatModel(props.modelCatalog, props.modelAuthStatusResult);
    const modelSettingsPending = props.modelSwitching || props.modelSettingsPending;
    const thinking = resolveChatThinkingSelectState({
      catalog: props.modelCatalog,
      defaults: props.thinkingDefaults,
      session: props.thinkingSession,
      sessionKey: props.sessionKey,
      sessionsResult: props.sessionsResult,
    });
    const currentFastMode = resolvedFastMode();
    const presentedFastMode = props.fastModeDisplay
      ? { ...currentFastMode, ...props.fastModeDisplay }
      : currentFastMode;
    const fastMode = modelSettingsPending
      ? { ...presentedFastMode, disabled: true }
      : presentedFastMode;
    const catalogTriggerStatus =
      catalogState.status === "ready" &&
      catalogState.pendingProviders?.length &&
      modelOptions.length === 0
        ? undefined
        : retired
          ? resolveCatalogTriggerStatus(catalogState, 0)
          : policy?.restricted && !currentOverride && !defaultModel
            ? t(
                modelOptions.length
                  ? "chat.modelControls.selectionRequired"
                  : "chat.modelControls.noPermittedModels",
              )
            : resolveCatalogTriggerStatus(catalogState, modelOptions.length);
    const hasResolvableModel =
      catalogState.hasSnapshot &&
      catalogState.status !== "idle" &&
      activeModelOption?.disabled !== true &&
      modelOptions.some((option) => !option.disabled);
    const showPendingSessionEffort =
      !catalogState.hasSnapshot &&
      !retired &&
      (catalogState.status === "loading" || catalogState.status === "idle") &&
      props.sessionRowCurrent &&
      !modelSettingsPending &&
      props.selectedSession?.thinkingLevels?.length &&
      (thinking.selection.kind === "anchored" || thinking.options[0]?.value === "");
    const busy = props.sending || Boolean(props.activeRunId) || props.stream !== null;
    const modelControlsDisabled =
      !props.connected || props.modelSwitching || !props.gatewayAvailable;
    const commonDisabled = modelControlsDisabled || modelSettingsPending || props.loading;
    const effortMutationDisabled = Boolean(props.effortMutationDisabledReason);
    const modelDisabled = modelControlsDisabled || Boolean(props.modelMutationDisabledReason);
    const thinkingSelectable =
      thinking.options.some((option) => option.value !== "") ||
      thinking.selection.source === "override";
    const thinkingDisabled =
      commonDisabled || effortMutationDisabled || !catalogState.hasSnapshot || !thinkingSelectable;
    const contextWindowOwner =
      props.contextWindowTarget ?? props.selectedSession ?? props.sessionsResult?.defaults;
    const contextWindows = contextWindowOwner?.contextWindows ?? [];
    const selectedContextWindow =
      contextWindowOwner?.contextWindow ?? contextWindowOwner?.contextWindowDefault ?? "";
    const defaultContextWindow = contextWindowOwner?.contextWindowDefault;
    const effectiveAccessProgram =
      !retired && !uninitialized && !modelSettingsPending
        ? runtimeEntry?.cyberAccessProgramDefault
        : undefined;
    const accessPrograms =
      props.connected &&
      catalogState.hasSnapshot &&
      catalogState.status === "ready" &&
      !retired &&
      !uninitialized &&
      !modelSettingsPending
        ? runtimeEntry?.availableAccessPrograms?.cyber
        : undefined;
    const daybreak = resolveDaybreakAccessProgram(
      accessPrograms,
      props.requestedAccessProgram ?? effectiveAccessProgram,
    );
    const showAccessProgram = Boolean(props.onAccessProgramSelect) && daybreak.visible;
    const accessProgramDisabled =
      commonDisabled || !hasResolvableModel || Boolean(props.accessProgramMutationDisabledReason);
    const effortDisabled =
      commonDisabled ||
      !hasResolvableModel ||
      ((effortMutationDisabled || (!thinkingSelectable && fastMode.disabled)) &&
        (!showAccessProgram || accessProgramDisabled));
    const confirmedEmptyCatalog =
      catalogState.hasSnapshot &&
      modelOptions.length === 0 &&
      !catalogState.pendingProviders?.length;
    const activeIdentity = activeModelIdentity();
    const savedIdentity = savedModelIdentity();
    const activeModelLabel =
      (activeIdentity
        ? (
            modelOptions.find((option) => chatModelKey(option.value) === activeIdentity) ??
            modelOptions.find(
              (option) => chatModelKey(option.value) === activeModelUndatedIdentity(),
            )
          )?.label
        : undefined) ??
      (props.selectedSession?.activeModel?.trim() || activeIdentity);
    const comparedModelIdentities = activeIdentity.includes("/") && savedIdentity.includes("/");
    const replyModelDiffers =
      comparedModelIdentities &&
      !isChatModelIdentityMatch(activeIdentity, savedIdentity, props.modelCatalog);
    const replyCue = !replyActive()
      ? undefined
      : props.modelSettingsPending
        ? {
            kind: "saving" as const,
            triggerLabel: t("chat.modelControls.savingModel"),
            description: t("chat.modelControls.savingModelDescription"),
          }
        : replyModelDiffers
          ? preferenceChangedDuringReply()
            ? {
                kind: "next-turn" as const,
                triggerLabel: t("chat.modelControls.nextTurnShort"),
                description: t("chat.modelControls.nextTurnUses", { model: activeModelLabel }),
              }
            : {
                kind: "running" as const,
                description: t("chat.modelControls.replyUses", { model: activeModelLabel }),
              }
          : undefined;
    return {
      showEffort: !setupRequired && !confirmedEmptyCatalog,
      model: {
        modelAuthStatusResult: props.modelAuthStatusResult,
        authProfileId:
          props.accountSelection?.kind === "automatic"
            ? undefined
            : props.accountSelection?.authProfileId,
        accountSection: props.renderAccountSection?.(currentOverride || defaultModel),
        contextWindow:
          contextWindows.length > 1
            ? {
                options: contextWindows,
                selected: selectedContextWindow,
                ...(defaultContextWindow ? { defaultId: defaultContextWindow } : {}),
                disabled:
                  commonDisabled || busy || Boolean(props.contextWindowMutationDisabledReason),
                onSelect: async (next, targetSessionKey) => {
                  await props.onContextWindowSelect?.(next, targetSessionKey);
                },
              }
            : undefined,
        disabled: modelDisabled,
        disabledReason: props.modelMutationDisabledReason,
        modelCatalogState: catalogState,
        renderModelCatalogStatus: props.renderModelCatalogStatus,
        open: props.modelPickerOpen,
        modelSelectionLocked: props.modelSelectionLocked === true,
        selectionScopeDescription: policy?.restricted
          ? t("chat.modelControls.restrictedModelsHelp")
          : selectionScopeLabel
            ? t(selectionScopeLabel)
            : undefined,
        modelOptions:
          setupRequired && !sessionModelPinned
            ? modelOptions.filter((option) => !option.isDefault || option.unavailableReason)
            : modelOptions,
        targetGroups: props.modelPickerTargetGroups,
        selectedModelValue: pickerValue,
        selectedAgentRuntime,
        sessionModelPinned,
        sessionKey: props.sessionKey,
        triggerModelLabel:
          props.initialDefaultsPending &&
          !currentOverride &&
          !defaultModel &&
          !props.modelSelectionLocked
            ? ""
            : formatPickerModelLabel(committedModelLabel),
        triggerBrandedLabel,
        triggerModelValue: currentOverride || undefined,
        triggerStatusLabel: props.modelSelectionLocked
          ? undefined
          : setupRequired
            ? t("modelSetup.required.action")
            : catalogTriggerStatus,
        replyCue,
        onModelSetup:
          policy?.restricted || retired || uninitialized ? undefined : props.onModelSetup,
        onProviderSettings:
          policy?.restricted || retired || uninitialized ? undefined : props.onProviderSettings,
        onOpen: props.onModelPickerOpen,
        onOpenChange: props.onModelPickerOpenChange,
        onModelSelect: async (next, targetSessionKey, agentRuntime) =>
          props.onModelSelect?.(next, targetSessionKey, agentRuntime),
        onTargetRetry: props.onModelPickerTargetRetry,
        onTargetSelect: props.onModelPickerTargetSelect,
      },
      effort: {
        accessProgram:
          showAccessProgram && props.onAccessProgramSelect
            ? {
                daybreak,
                disabled: accessProgramDisabled,
                sessionKey: props.sessionKey,
                onSelect: props.onAccessProgramSelect,
              }
            : undefined,
        disabled: effortDisabled,
        disabledReason: props.effortMutationDisabledReason,
        fastMode: {
          ...fastMode,
          disabled: fastMode.disabled || commonDisabled || effortMutationDisabled,
        },
        sessionKey: props.sessionKey,
        thinkingDisabled,
        thinking,
        onFastModeSelect: async (next, targetSessionKey) =>
          props.onFastModeSelect?.(next, targetSessionKey),
        onThinkingSelect: async (next, targetSessionKey) =>
          props.onThinkingSelect?.(next, targetSessionKey),
        reserved: !hasResolvableModel && !showPendingSessionEffort,
      },
    };
  });
}

export function ChatModelControls(props: ModelControlsViewProps) {
  const controls = createChatModelControls(props);
  return (
    <div
      class="chat-controls__session chat-controls__model chat-controls__model-settings"
      data-model-pending={
        !(controls().model.triggerStatusLabel ?? controls().model.triggerModelLabel) || undefined
      }
    >
      <ChatModelPicker {...controls().model} />
      {props.showEffort !== false && controls().showEffort ? (
        <ChatEffortPicker {...controls().effort} />
      ) : undefined}
    </div>
  );
}
