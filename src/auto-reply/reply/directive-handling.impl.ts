import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import { prepareAuthProfileProvider } from "../../agents/auth-profiles/store-runtime.js";
import { resolveExecDefaultsAsync } from "../../agents/exec-defaults.js";
import {
  formatFastModeCommandOptions,
  formatFastModeCurrentStatus,
  formatFastModeValue,
  resolveFastModeState,
} from "../../agents/fast-mode.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "../../agents/model-selection-config.js";
import { resolveThinkingDefault } from "../../agents/model-selection.js";
import { resolveAgentHarnessOperatorPolicyError } from "../../agents/operator-access-program.js";
import { resolveSandboxRuntimeStatusAsync } from "../../agents/sandbox/runtime-status.js";
import { resolveSessionSpeedModelRef } from "../../agents/session-model-ref.js";
import { persistStickyModelSelectionBestEffort } from "../../agents/sticky-model-selection.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import { hasSessionActiveAutoModelFallback } from "../../config/sessions/model-override-provenance.js";
import { realignModelFallbackPreferences } from "../../config/sessions/session-model-fallback.js";
import { triggerSessionPatchHook } from "../../gateway/session-patch-hooks.js";
import {
  resolveSessionChannelModelRef,
  shouldClearSessionModelPin,
} from "../../gateway/session-utils-model-selection.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import { prefixSystemMessage } from "../../infra/system-message.js";
import { applyModelOverrideWithAuthProfileCompatibility } from "../../sessions/auth-profile-preservation.js";
import {
  applyAuthProfileOverrideToSessionEntry,
  isModelSelectionLocked,
  MODEL_SELECTION_LOCKED_MESSAGE,
} from "../../sessions/model-overrides.js";
import { resolveFollowupSessionTarget } from "../../sessions/session-controller.mailbox.js";
import { emitSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import { readSessionInputProfileId } from "../../sessions/session-participant-input.js";
import { formatFastModeConfirmation } from "../../shared/fast-mode.js";
import { sameModelRoute } from "../../shared/model-key.js";
import { resolveActiveFallbackModel } from "../../status/fallback-notice-state.js";
import { prepareThinkingPolicy } from "../thinking.js";
import type { ReplyPayload } from "../types.js";
import {
  maybeHandleUnexpectedDirectiveArguments,
  resolveInvalidExecDirectiveMessage,
} from "./directive-handling.arguments.js";
import { applyModelRuntimeDirective } from "./directive-handling.model-runtime.js";
import { resolveModelSelectionFromDirective } from "./directive-handling.model-selection.js";
import { maybeHandleModelDirectiveInfo } from "./directive-handling.model.js";
import type { HandleDirectiveOnlyParams } from "./directive-handling.params.js";
import { maybeHandleQueueDirective } from "./directive-handling.queue-validation.js";
import {
  acknowledgeIgnoredSessionDirective,
  applySessionDirectiveFields,
  canPersistSessionDirectiveDefaults,
  DIRECTIVE_ACK_MESSAGES,
  type IgnoredSessionDirectiveFlag,
  formatElevatedEvent,
  formatElevatedUnavailableText,
  formatModelSelectionScopeAck,
  persistSessionDirectiveSnapshot,
  resolveDirectiveTouchedSessionFields,
  withOptions,
} from "./directive-handling.shared.js";
import {
  resolveFallbackThinkingPolicy,
  findSelectedCatalogEntry,
  prepareReplyThinkingProfile,
  prepareModelSelectionRuntime,
} from "./model-runtime-normalization.js";
import { refreshQueuedFollowupSession } from "./queue.js";

const LEVEL_QUERY_OPTIONS = {
  Verbose: ["off, on, full", "on, full, off"],
  Trace: ["off, on, raw", "on, off, raw"],
  Reasoning: ["on, off, stream", "on, off, stream"],
} as const;

const ELEVATED_RUNTIME_HINT = prefixSystemMessage("Runtime is direct; sandboxing does not apply.");

export async function handleDirectiveOnly(
  params: HandleDirectiveOnlyParams,
): Promise<ReplyPayload | undefined> {
  const {
    directives,
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    elevatedEnabled,
    elevatedAllowed,
    defaultProvider,
    defaultModel,
    aliasIndex,
    allowedModelKeys,
    allowedModelCatalog,
    provider,
    model,
    formatModelSwitchEvent,
    currentThinkLevel,
    currentFastMode,
    currentVerboseLevel,
    currentReasoningLevel,
    currentElevatedLevel,
  } = params;
  const allowPrivilegedPersistence = canPersistSessionDirectiveDefaults(params);
  const rejectModelTransaction = (errorText: string): ReplyPayload => {
    params.onRejection?.();
    if (params.persistenceState) {
      params.persistenceState.outcome = { kind: "rejected", errorText };
    }
    return { text: errorText, isError: true };
  };
  const acknowledgeIgnoredDirective = (
    reply: ReplyPayload | string,
    ignoredDirective: IgnoredSessionDirectiveFlag,
  ) =>
    acknowledgeIgnoredSessionDirective({
      reply: typeof reply === "string" ? { text: reply } : reply,
      directives,
      ignoredDirective,
      persistenceState: params.persistenceState,
      applyRemainingDirectives: (remainingDirectives) =>
        handleDirectiveOnly({ ...params, directives: remainingDirectives }),
    });
  const acknowledgeLevel = (name: keyof typeof LEVEL_QUERY_OPTIONS, currentLevel?: string) => {
    const [validLevels, options] = LEVEL_QUERY_OPTIONS[name];
    const rawLevel = directives[`raw${name}Level`];
    return acknowledgeIgnoredDirective(
      rawLevel
        ? `Unrecognized ${name.toLowerCase()} level "${rawLevel}". Valid levels: ${validLevels}.`
        : withOptions(`Current ${name.toLowerCase()} level: ${currentLevel ?? "off"}.`, options),
      `has${name}Directive`,
    );
  };
  const delegatedTraceAllowed = (params.gatewayClientScopes ?? []).includes("operator.admin");
  if (directives.hasTraceDirective && !params.senderIsOwner && !delegatedTraceAllowed) {
    return acknowledgeIgnoredDirective(
      "❌ /trace is restricted to owners and gateway clients with operator.admin scope.",
      "hasTraceDirective",
    );
  }
  const activeAgentId = params.agentId;
  const agentDir = resolveAgentDir(params.cfg, activeAgentId);
  const { runtimePolicySessionKey } = params;
  const sandboxRuntime = await resolveSandboxRuntimeStatusAsync({
    cfg: params.cfg,
    agentId: activeAgentId,
    sessionKey,
    classificationSessionKey: runtimePolicySessionKey,
    ...(runtimePolicySessionKey === sessionKey
      ? { preparedSessionEntry: params.sessionEntry ?? null }
      : {}),
  });
  const runtimeIsSandboxed = sandboxRuntime.sandboxed;
  const shouldHintDirectRuntime = directives.hasElevatedDirective && !runtimeIsSandboxed;
  let thinkingCatalog = params.thinkingCatalog?.length
    ? params.thinkingCatalog
    : allowedModelCatalog.length > 0
      ? allowedModelCatalog
      : undefined;
  const accountOnly =
    directives.hasModelDirective &&
    !directives.rawModelDirective &&
    directives.rawModelProfile !== undefined;
  if (accountOnly && !directives.rawModelProfile) {
    return rejectModelTransaction(
      'Use one /model command with a complete account ID. Quote special characters, as in /model @"provider:work+team".',
    );
  }
  if (accountOnly && (directives.modelScope !== "session" || directives.rawModelRuntime)) {
    return rejectModelTransaction(
      "Switch accounts for this session only with /model @<profile-id>.",
    );
  }
  if (accountOnly && !model) {
    return rejectModelTransaction("Select a model before switching accounts.");
  }
  if (
    accountOnly &&
    (hasSessionActiveAutoModelFallback(sessionEntry) ||
      resolveActiveFallbackModel({
        selectedProvider: provider,
        selectedModel: model,
        config: params.cfg,
        entry: sessionEntry,
      }))
  ) {
    return rejectModelTransaction(
      "This chat is using a temporary fallback. Choose both the model and account with /model <provider/model>@<profile-id> -s.",
    );
  }
  if (!accountOnly) {
    const modelInfo = await maybeHandleModelDirectiveInfo({
      ...params,
      agentDir,
      activeAgentId,
      currentThinkLevel: currentThinkLevel ?? "off",
      thinkingCatalog,
      runtimePolicySessionKey,
    });
    if (modelInfo) {
      return acknowledgeIgnoredDirective(modelInfo, "hasModelDirective");
    }
  }

  const modelResolution = await resolveModelSelectionFromDirective({
    directives,
    accountModel: accountOnly && model ? { provider, model } : undefined,
    cfg: params.cfg,
    agentDir,
    defaultProvider,
    defaultModel,
    aliasIndex,
    allowedModelKeys,
    agentId: activeAgentId,
    modelPolicy: params.modelPolicy,
    operatorAuthority: params.operatorAuthority,
    requesterProfileId: params.ctx ? readSessionInputProfileId(params.ctx) : undefined,
  });
  if (modelResolution.errorText) {
    return rejectModelTransaction(modelResolution.errorText);
  }
  const { modelSelection: requested, profileOverride } = modelResolution;
  const selected = requested?.resetToDefault
    ? {
        ...requested,
        ...resolveSessionChannelModelRef({
          ...params,
          entry: sessionEntry,
          agentPolicy: params.modelPolicy,
          operatorPolicy: params.operatorAuthority?.modelPolicy,
        }),
      }
    : requested;
  if (selected && isModelSelectionLocked(sessionEntry)) {
    return rejectModelTransaction(MODEL_SELECTION_LOCKED_MESSAGE);
  }

  if (
    accountOnly &&
    (!profileOverride || !selected || selected.provider !== provider || selected.model !== model)
  ) {
    return rejectModelTransaction("Select a model before switching accounts.");
  }
  const modelSelection = accountOnly ? undefined : selected;
  if (modelSelection) {
    modelSelection.isDefault = shouldClearSessionModelPin(modelSelection, sessionEntry, params);
  }
  const resolvedProvider = modelSelection?.provider ?? provider;
  const resolvedModel = modelSelection?.model ?? model;
  if (!resolvedModel && (directives.hasThinkDirective || directives.hasFastDirective)) {
    return rejectModelTransaction(NO_MODEL_CONFIGURED_MESSAGE);
  }
  await using catalogResources = profileOverride ? new AsyncDisposableStack() : undefined;
  const preparedModel = selected
    ? await prepareModelSelectionRuntime({
        cfg: params.cfg,
        agentId: activeAgentId,
        workspaceDir: params.workspaceDir,
        provider: selected.provider,
        previousProvider: provider,
        model: selected.model,
        previousModel: model,
        catalog: thinkingCatalog ?? [],
        rawRuntime: directives.rawModelRuntime,
        prepareNativeCatalog: (operation) => operation(),
        sessionEntry,
        profileOverride,
        profileSelection: catalogResources && { accountOnly, catalogResources },
      })
    : undefined;
  if (preparedModel?.status === "rejected") {
    return rejectModelTransaction(preparedModel.message);
  }
  thinkingCatalog = preparedModel?.catalog ?? thinkingCatalog;
  const modelRuntimeResolution = preparedModel?.runtime ?? { kind: "unchanged" as const };
  const validateSelection = () =>
    modelResolution.validateModelSelection?.() ??
    resolveAgentHarnessOperatorPolicyError(preparedModel?.harness, params.operatorAuthority) ??
    preparedModel?.validateRuntimeSelection?.();
  const prospectiveSessionEntry = { ...sessionEntry };
  applyModelRuntimeDirective(prospectiveSessionEntry, modelRuntimeResolution);
  const selectedCatalogEntry = resolvedModel
    ? findSelectedCatalogEntry({
        catalog: thinkingCatalog,
        provider: resolvedProvider,
        model: resolvedModel,
      })
    : undefined;
  const resolveThinkingRuntime = (entry: typeof sessionEntry) =>
    resolvedModel
      ? resolveEffectiveAgentRuntime({
          cfg: params.cfg,
          provider: resolvedProvider,
          modelId: resolvedModel,
          modelApi: selectedCatalogEntry?.api,
          modelBaseUrl: selectedCatalogEntry?.baseUrl,
          agentId: activeAgentId,
          sessionKey: runtimePolicySessionKey,
          sessionEntry: entry,
        })
      : undefined;
  const thinkingRuntime = resolveThinkingRuntime(prospectiveSessionEntry);
  const thinkingPolicy = {
    provider: resolvedProvider,
    model: resolvedModel,
    catalog: thinkingCatalog,
    agentRuntime: thinkingRuntime,
  };
  const requestedLevel = directives.thinkLevel;
  const checkThinking = directives.hasThinkDirective && !directives.clearThinkLevel;
  const selectedPolicy =
    checkThinking && requestedLevel ? prepareThinkingPolicy(thinkingPolicy) : undefined;
  const needsThinkingPolicy =
    checkThinking && (!requestedLevel || !selectedPolicy?.supports(requestedLevel));
  const fallback =
    !modelSelection && needsThinkingPolicy
      ? await resolveFallbackThinkingPolicy({
          selectedProvider: resolvedProvider,
          selectedModel: resolvedModel,
          config: params.cfg,
          sessionEntry: prospectiveSessionEntry,
          agentId: activeAgentId,
          sessionKey: runtimePolicySessionKey,
          catalog: thinkingCatalog,
          resolveThinkingCatalog: params.resolveThinkingCatalog,
        })
      : undefined;
  const active = fallback ?? thinkingPolicy;
  let policy = fallback ? undefined : selectedPolicy;
  const activePolicy = () => (policy ??= prepareThinkingPolicy(active));
  const thinkingOptions = () => activePolicy().labels().join(", ");
  const speedModel = resolveSessionSpeedModelRef(params.cfg, sessionEntry, activeAgentId);
  const speedModelChanged =
    modelSelection && speedModel && !sameModelRoute(modelSelection, speedModel);
  const fastModeState = resolveFastModeState({
    cfg: params.cfg,
    provider: resolvedProvider,
    model: resolvedModel,
    agentId: activeAgentId,
    sessionEntry: directives.clearFastMode ? undefined : sessionEntry,
    sessionModel: speedModel,
    agentRuntimeId: thinkingRuntime,
  });
  const effectiveFastMode =
    directives.fastMode ??
    (directives.clearFastMode || speedModelChanged ? fastModeState.mode : currentFastMode) ??
    fastModeState.mode;

  if (directives.hasThinkDirective && !directives.thinkLevel && !directives.clearThinkLevel) {
    if (!directives.rawThinkLevel) {
      const targetModel = fallback ?? modelSelection;
      const row = fallback ? fallback.row : selectedCatalogEntry;
      const target =
        targetModel && !sessionEntry.thinkingLevel && active.agentRuntime
          ? resolveThinkingDefault({
              ...active,
              cfg: params.cfg,
              agentId: activeAgentId,
              model: targetModel.model,
              catalogResolver: row ? () => row : undefined,
              preparedModelProfile: prepareReplyThinkingProfile({
                cfg: params.cfg,
                agentId: activeAgentId,
                sessionEntry: prospectiveSessionEntry,
                provider: active.provider,
                model: targetModel.model,
                agentRuntime: active.agentRuntime,
                row,
              }),
            })
          : currentThinkLevel;
      const { level } = activePolicy().select(target ?? "off");
      return acknowledgeIgnoredDirective(
        withOptions(`Current thinking level: ${level}.`, `default, ${thinkingOptions()}`),
        "hasThinkDirective",
      );
    }
    return acknowledgeIgnoredDirective(
      `Unrecognized thinking level "${directives.rawThinkLevel}". Valid levels: default, ${thinkingOptions()}.`,
      "hasThinkDirective",
    );
  }
  if (directives.hasVerboseDirective && !directives.verboseLevel) {
    return acknowledgeLevel("Verbose", currentVerboseLevel);
  }
  if (directives.hasTraceDirective && !directives.traceLevel) {
    return acknowledgeLevel("Trace", sessionEntry.traceLevel);
  }
  if (
    directives.hasFastDirective &&
    directives.fastMode === undefined &&
    !directives.clearFastMode
  ) {
    const isFastStatus = normalizeLowercaseStringOrEmpty(directives.rawFastMode) === "status";
    if (!directives.rawFastMode || isFastStatus) {
      const statusText = formatFastModeCurrentStatus({
        mode: effectiveFastMode,
        source: fastModeState.source,
        fastAutoOnSeconds: fastModeState.fastAutoOnSeconds,
        ...(fastModeState.declinedReason
          ? { declined: { provider: resolvedProvider, reason: fastModeState.declinedReason } }
          : {}),
      });
      return acknowledgeIgnoredDirective(
        isFastStatus
          ? statusText
          : withOptions(
              statusText,
              formatFastModeCommandOptions({
                fastAutoOnSeconds: fastModeState.fastAutoOnSeconds,
              }),
            ),
        "hasFastDirective",
      );
    }
    return acknowledgeIgnoredDirective(
      `Unrecognized fast mode "${directives.rawFastMode}". Valid levels: on, off, ultrafast, auto, default, status.`,
      "hasFastDirective",
    );
  }
  if (directives.hasReasoningDirective && !directives.reasoningLevel) {
    return acknowledgeLevel("Reasoning", currentReasoningLevel);
  }
  if (directives.hasElevatedDirective) {
    if (!directives.elevatedLevel && directives.rawElevatedLevel) {
      return acknowledgeIgnoredDirective(
        `Unrecognized elevated level "${directives.rawElevatedLevel}". Valid levels: off, on, ask, full.`,
        "hasElevatedDirective",
      );
    }
    if (!elevatedEnabled || !elevatedAllowed) {
      return acknowledgeIgnoredDirective(
        formatElevatedUnavailableText({
          runtimeSandboxed: runtimeIsSandboxed,
          failures: params.elevatedFailures,
          sessionKey: params.sessionKey,
        }),
        "hasElevatedDirective",
      );
    }
    if (!directives.elevatedLevel) {
      const level = currentElevatedLevel ?? "off";
      return acknowledgeIgnoredDirective(
        [
          withOptions(`Current elevated level: ${level}.`, "on, off, ask, full"),
          shouldHintDirectRuntime ? ELEVATED_RUNTIME_HINT : null,
        ]
          .filter(Boolean)
          .join("\n"),
        "hasElevatedDirective",
      );
    }
  }
  if (directives.hasExecDirective) {
    const invalidExecMessage = resolveInvalidExecDirectiveMessage(directives);
    if (invalidExecMessage) {
      return acknowledgeIgnoredDirective(invalidExecMessage, "hasExecDirective");
    }
    const unexpectedExecArguments = maybeHandleUnexpectedDirectiveArguments(directives);
    if (unexpectedExecArguments) {
      params.onRejection?.();
      return unexpectedExecArguments;
    }
    if (!directives.hasExecOptions) {
      const execDefaults = await resolveExecDefaultsAsync({
        cfg: params.cfg,
        sessionEntry,
        agentId: activeAgentId,
        sandboxAvailable: runtimeIsSandboxed,
      });
      const nodeLabel = execDefaults.node ? `node=${execDefaults.node}` : "node=(unset)";
      return acknowledgeIgnoredDirective(
        withOptions(
          `Current exec defaults: host=${execDefaults.host}, effective=${execDefaults.effectiveHost}, security=${execDefaults.security}, ask=${execDefaults.ask}, ${nodeLabel}.`,
          "host=auto|sandbox|gateway|node, security=deny|allowlist|full, ask=off|on-miss|always, node=<id>",
        ),
        "hasExecDirective",
      );
    }
  }

  const queueAck = maybeHandleQueueDirective({
    directives,
    cfg: params.cfg,
    channel: params.messageProvider ?? params.ctx?.Provider ?? params.surface ?? provider,
    chatType: params.ctx?.ChatType,
    sessionEntry,
  });
  if (queueAck) {
    return acknowledgeIgnoredDirective(queueAck, "hasQueueDirective");
  }

  const unexpectedArguments = maybeHandleUnexpectedDirectiveArguments(directives);
  if (unexpectedArguments) {
    params.onRejection?.();
    return unexpectedArguments;
  }

  if (needsThinkingPolicy && requestedLevel && !activePolicy().supports(requestedLevel)) {
    return rejectModelTransaction(
      `Thinking level "${directives.thinkLevel}" is not supported for ${active.provider}/${active.model}. Use one of: ${thinkingOptions()}.`,
    );
  }

  const elevatedChanged =
    directives.hasElevatedDirective &&
    directives.elevatedLevel !== undefined &&
    directives.elevatedLevel !== (currentElevatedLevel ?? sessionEntry.elevatedLevel ?? "off") &&
    elevatedEnabled &&
    elevatedAllowed;
  let modelSelectionUpdated = false;
  let configuredDefaultUpdate: ReturnType<typeof persistStickyModelSelectionBestEffort> | undefined;
  const touchedSessionFields = resolveDirectiveTouchedSessionFields({
    directives,
    allowPrivilegedPersistence,
    directiveOnly: !params.persistenceState,
  });
  const fastModeChanged =
    (directives.hasFastDirective &&
      directives.fastMode !== undefined &&
      directives.fastMode !== currentFastMode) ||
    (directives.clearFastMode && currentFastMode !== fastModeState.mode);
  if (touchedSessionFields.length > 0) {
    const pinnedProfile =
      modelSelection && !profileOverride && sessionEntry.authProfileOverride?.trim();
    const recordedProvider = pinnedProfile
      ? await prepareAuthProfileProvider({ agentDir, profileId: pinnedProfile })
      : undefined;
    const authProfileError = validateSelection();
    if (authProfileError) {
      return rejectModelTransaction(authProfileError);
    }
    const initialSessionEntry = { ...sessionEntry };
    const directiveFieldsUpdated =
      !params.persistenceState &&
      applySessionDirectiveFields({
        directives,
        sessionEntry,
        allowPrivilegedPersistence,
        allowElevatedPersistence: elevatedEnabled && elevatedAllowed,
      });
    if (modelSelection) {
      delete sessionEntry.modelFallback;
      touchedSessionFields.push("modelFallback");
    } else if (touchedSessionFields.includes("thinkingLevel")) {
      realignModelFallbackPreferences(sessionEntry, touchedSessionFields);
      // A concurrent model patch must not receive a marker from the old snapshot.
      touchedSessionFields.push("modelFallback");
    }
    if (accountOnly && profileOverride) {
      modelSelectionUpdated = applyAuthProfileOverrideToSessionEntry({
        entry: sessionEntry,
        profileOverride,
        markLiveSwitchPending: true,
      });
    } else if (modelSelection) {
      if (speedModelChanged && (params.persistenceState || !directives.hasFastDirective)) {
        delete sessionEntry.fastMode;
        if (!touchedSessionFields.includes("fastMode")) {
          touchedSessionFields.push("fastMode");
        }
      }
      const applied = applyModelOverrideWithAuthProfileCompatibility({
        cfg: params.cfg,
        agentDir,
        entry: sessionEntry,
        currentProvider: provider,
        selection: modelSelection,
        explicitDefaultSelection: modelSelection.isDefault,
        profileOverride,
        recordedProvider,
        markLiveSwitchPending: true,
      });
      const appliedRuntime = applyModelRuntimeDirective(sessionEntry, modelRuntimeResolution);
      modelSelectionUpdated = applied.updated || appliedRuntime.updated;
    }
    sessionEntry.updatedAt = Date.now();
    sessionStore[sessionKey] = sessionEntry;
    if (storePath) {
      const persistence = await persistSessionDirectiveSnapshot({
        storePath,
        sessionKey,
        initialEntry: initialSessionEntry,
        sessionEntry,
        sessionStore,
        hasModelSelection: Boolean(selected),
        reassertLiveModelSwitchPending:
          modelSelectionUpdated && sessionEntry.liveModelSwitchPending === true,
        touchedFields: touchedSessionFields,
        commitGuard: modelResolution.modelSelectionSource,
        validateCommit: validateSelection,
      });
      if (persistence.status !== "applied") {
        const errorText =
          persistence.status === "commit-rejected"
            ? persistence.error
            : persistence.status === "model-selection-locked"
              ? MODEL_SELECTION_LOCKED_MESSAGE
              : modelSelection
                ? "Model change was not applied because the session changed. Retry."
                : "Session settings were not applied because the session changed. Retry.";
        return rejectModelTransaction(errorText);
      }
    }
    if (
      requested &&
      !accountOnly &&
      params.canPersistStickyModelSelection === true &&
      params.stickyModelSelectionTarget
    ) {
      const modelError = modelResolution.validateModelSelection?.();
      if (modelError) {
        return rejectModelTransaction(modelError);
      }
      configuredDefaultUpdate = persistStickyModelSelectionBestEffort({
        agentId: activeAgentId,
        model: `${requested.provider}/${requested.model}`,
        target: params.stickyModelSelectionTarget,
      });
    }
    if (sessionKey && (directiveFieldsUpdated || modelSelectionUpdated)) {
      emitSessionLifecycleEvent({
        sessionKey,
        agentId: activeAgentId,
        reason: "patch",
        ...(modelSelectionUpdated ? { catalogChanged: true } : {}),
      });
    }
    if (modelSelection && modelSelectionUpdated && sessionKey) {
      triggerSessionPatchHook({
        cfg: params.cfg,
        sessionEntry,
        sessionKey,
        patch: {
          key: sessionKey,
          model:
            directives.rawModelDirective ?? `${modelSelection.provider}/${modelSelection.model}`,
        },
      });
    }
    if (
      sessionKey?.trim() &&
      ((modelSelection && modelSelectionUpdated) || touchedSessionFields.includes("thinkingLevel"))
    ) {
      refreshQueuedFollowupSession({
        target: resolveFollowupSessionTarget(
          sessionKey,
          { config: params.cfg, agentId: activeAgentId },
          storePath,
        ),
        ...(modelSelection && modelSelectionUpdated
          ? {
              explicitModelSelection: true,
              nextProvider: modelSelection.provider,
              nextModel: modelSelection.model,
              nextRouteResolution: "resolved",
              nextModelOverrideSource: modelSelection.isDefault ? undefined : "user",
              nextAuthProfileId: sessionEntry.authProfileOverride,
              nextAuthProfileIdSource: resolveCollapsedSessionAuthPinSource(sessionEntry),
            }
          : {}),
        nextThinking: {
          level: sessionEntry.thinkingLevel,
          catalog: thinkingCatalog,
          agentRuntime: resolveThinkingRuntime(sessionEntry),
        },
      });
    }
  }
  if (modelSelection) {
    const nextLabel = `${modelSelection.provider}/${modelSelection.model}`;
    if (nextLabel !== params.initialModelLabel) {
      enqueueSystemEvent(formatModelSwitchEvent(nextLabel, modelSelection.alias), {
        sessionKey: resolveSystemEventQueueKey(sessionKey, activeAgentId),
        contextKey: `model:${nextLabel}`,
      });
    }
  }
  if (!params.persistenceState && elevatedChanged) {
    enqueueSystemEvent(formatElevatedEvent(sessionEntry.elevatedLevel), {
      sessionKey: resolveSystemEventQueueKey(sessionKey, activeAgentId),
      contextKey: "mode:elevated",
    });
  }
  if (params.persistenceState) {
    params.persistenceState.outcome = {
      kind: "applied",
      provider: resolvedProvider,
      model: resolvedModel,
      modelCatalog: thinkingCatalog,
    };
  }

  const parts: string[] = [];
  const addSystemAck = (message: string) => parts.push(prefixSystemMessage(message));
  if (directives.clearThinkLevel) {
    parts.push("Thinking level reset to default.");
  } else if (directives.hasThinkDirective && directives.thinkLevel) {
    parts.push(
      directives.thinkLevel === "off"
        ? "Thinking disabled."
        : `Thinking level set to ${directives.thinkLevel}.`,
    );
  }
  if (directives.clearFastMode) {
    addSystemAck("Fast mode reset to default.");
  } else if (directives.hasFastDirective && directives.fastMode !== undefined) {
    addSystemAck(formatFastModeConfirmation(directives.fastMode));
  }
  if (directives.hasVerboseDirective && directives.verboseLevel) {
    const message = allowPrivilegedPersistence
      ? DIRECTIVE_ACK_MESSAGES.verbose[directives.verboseLevel]
      : "Verbose logging set for the current reply only.";
    addSystemAck(message);
  }
  if (directives.hasTraceDirective && directives.traceLevel) {
    addSystemAck(DIRECTIVE_ACK_MESSAGES.trace[directives.traceLevel]);
  }
  if (directives.hasVerboseDirective && directives.verboseLevel && !allowPrivilegedPersistence) {
    addSystemAck(
      "Verbose defaults require operator.admin for gateway callers; skipped persistence.",
    );
  }
  if (directives.hasReasoningDirective && directives.reasoningLevel) {
    addSystemAck(DIRECTIVE_ACK_MESSAGES.reasoning[directives.reasoningLevel]);
  }
  if (directives.hasElevatedDirective && directives.elevatedLevel) {
    addSystemAck(DIRECTIVE_ACK_MESSAGES.elevated[directives.elevatedLevel]);
    if (shouldHintDirectRuntime) {
      parts.push(ELEVATED_RUNTIME_HINT);
    }
  }
  if (directives.hasExecDirective && directives.hasExecOptions) {
    for (const [label, options] of [
      [
        allowPrivilegedPersistence && "Exec defaults set",
        { host: directives.execHost, node: directives.execNode },
      ],
      [
        "Exec policy for this run only",
        { security: directives.execSecurity, ask: directives.execAsk },
      ],
    ] as const) {
      const execParts = Object.entries(options)
        .filter(([, value]) => Boolean(value))
        .map(([key, value]) => `${key}=${value}`);
      if (execParts.length > 0) {
        const message = label
          ? `${label} (${execParts.join(", ")}).`
          : "Exec defaults require operator.admin for gateway callers; skipped persistence.";
        addSystemAck(message);
      }
    }
  }
  if (accountOnly) {
    parts.push(`Auth profile set to ${profileOverride} for this session.`);
  } else if (modelSelection) {
    parts.push(
      formatModelSelectionScopeAck({
        selection: modelSelection,
        configuredDefaultUpdate,
        ...(params.stickyModelSelectionTarget
          ? { stickyModelSelectionTarget: params.stickyModelSelectionTarget }
          : {}),
      }),
    );
    if (profileOverride) {
      parts.push(`Auth profile set to ${profileOverride}.`);
    }
    if (modelRuntimeResolution.kind === "clear") {
      parts.push("Runtime reset to configured policy.");
    } else if (modelRuntimeResolution.kind === "set") {
      parts.push(`Runtime set to ${modelRuntimeResolution.runtime} for this session.`);
    }
  }
  if (directives.hasQueueDirective && directives.queueMode) {
    addSystemAck(`Queue mode set to ${directives.queueMode}.`);
  } else if (directives.hasQueueDirective && directives.queueReset) {
    addSystemAck("Queue mode reset to default.");
  }
  if (directives.hasQueueDirective && typeof directives.debounceMs === "number") {
    addSystemAck(`Queue debounce set to ${directives.debounceMs}ms.`);
  }
  if (directives.hasQueueDirective && typeof directives.cap === "number") {
    addSystemAck(`Queue cap set to ${directives.cap}.`);
  }
  if (directives.hasQueueDirective && directives.dropPolicy) {
    addSystemAck(`Queue drop set to ${directives.dropPolicy}.`);
  }
  if (fastModeChanged && !params.persistenceState) {
    const nextFastMode = directives.clearFastMode ? fastModeState.mode : sessionEntry.fastMode;
    enqueueSystemEvent(formatFastModeConfirmation(nextFastMode), {
      sessionKey: resolveSystemEventQueueKey(sessionKey, activeAgentId),
      contextKey: `fast:${formatFastModeValue(nextFastMode)}`,
    });
  }
  const ack = parts.join(" ").trim();
  return !ack && directives.hasStatusDirective ? undefined : { text: ack || "OK." };
}
