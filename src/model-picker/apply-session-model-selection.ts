import {
  assertOperatorModelAllowed,
  createOperatorModelSelectionAssertion,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { resolveAgentDir, type AgentModelPrimaryWriteTarget } from "../agents/agent-scope.js";
import { prepareAuthProfileProvider } from "../agents/auth-profiles/store-runtime.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "../agents/model-selection-config.js";
import { modelKey, resolveDefaultModelForAgent } from "../agents/model-selection.js";
import {
  createModelVisibilityPolicy,
  type ModelVisibilityPolicy,
} from "../agents/model-visibility-policy.js";
import { resolveAgentHarnessOperatorPolicyError } from "../agents/operator-access-program.js";
import { resolveOperatorModelDefault } from "../agents/operator-model-policy.js";
import {
  persistStickyModelSelectionBestEffort,
  type StickyModelSelectionDispatchOutcome,
} from "../agents/sticky-model-selection.js";
import { resolveEffectiveAgentRuntime } from "../agents/thinking-runtime.js";
import {
  resolveModelSelectionAuthBlock,
  type ModelSelectionAuthBlock,
  type ModelsMenu,
} from "../auto-reply/reply/commands-models-menu.js";
import { applyModelRuntimeDirective } from "../auto-reply/reply/directive-handling.model-runtime.js";
import {
  prepareModelSelectionRuntime,
  findSelectedCatalogEntry,
  isProviderAuthOwnedByRequiredWorker,
} from "../auto-reply/reply/model-runtime-normalization.js";
import { resolveContextTokens } from "../auto-reply/reply/model-selection-context.js";
import { refreshQueuedFollowupSession } from "../auto-reply/reply/queue.js";
import { hasPendingFollowupQueueWork } from "../auto-reply/reply/queue/state.js";
import { persistReplySessionEntry } from "../auto-reply/reply/session-entry-persistence.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { ThinkLevel } from "../auto-reply/thinking.shared.js";
import { resolveCollapsedSessionAuthPinSource } from "../config/sessions/auth-profile-override-provenance.js";
import {
  adoptPersistedSessionSnapshot,
  SESSION_MODEL_OVERRIDE_TRANSACTION_FIELDS,
  sessionModelOverrideChangesApplied,
} from "../config/sessions/session-snapshot-merge.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { triggerSessionPatchHook } from "../gateway/session-patch-hooks.js";
import {
  resolveEffectiveSessionModelRef,
  resolveSessionChannelModelRef,
  shouldClearSessionModelPin,
} from "../gateway/session-utils-model-selection.js";
import { resolveSessionWorkerPlacementContext } from "../gateway/session-worker-placement-context.js";
import { resolveDevicePlacementRuntimeSwitchError } from "../gateway/worker-environments/device-placement-eligibility.js";
import {
  resolveWorkerPlacementCapabilities,
  resolveWorkerPlacementRuntimeChangeError,
} from "../gateway/worker-environments/placement-capabilities.js";
import { prepareWorkerPlacementSessionRuntime } from "../gateway/worker-environments/placement-session-runtime-preparation.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveSystemEventQueueKey } from "../infra/system-event-ownership.js";
import { enqueueSystemEvent } from "../infra/system-events.js";
import {
  applyModelOverrideWithAuthProfileCompatibility,
  shouldPreserveSessionAuthProfileForSelection,
} from "../sessions/auth-profile-preservation.js";
import {
  isModelSelectionLocked,
  MODEL_SELECTION_LOCKED_MESSAGE,
} from "../sessions/model-overrides.js";
import { resolveFollowupSessionTarget } from "../sessions/session-controller.mailbox.js";
import { emitSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";

export type SessionModelSelectionRequest = {
  provider: string;
  model: string;
  isDefault: boolean;
  resetToDefault?: true;
  alias?: string;
  profileOverride?: string;
  runtime: { kind: "unchanged" } | { kind: "clear" } | { kind: "set"; runtime: string };
};

export type ApplySessionModelSelectionParams = {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  storePath?: string;
  sessionEntry: SessionEntry;
  sessionStore: Record<string, SessionEntry>;
  allowCreate?: boolean;
  defaultProvider: string;
  defaultModel: string | undefined;
  currentProvider?: string;
  currentModel?: string;
  modelPolicy?: Omit<ModelVisibilityPolicy, "catalog">;
  modelCatalog: readonly ModelCatalogEntry[];
  thinkingCatalog?: readonly ModelCatalogEntry[];
  canPersistStickyModelSelection?: boolean;
  stickyModelSelectionTarget?: AgentModelPrimaryWriteTarget;
  validateAuthProfileSelection?: () => string | undefined;
  // Supplying the picker's menu facts opts in to the shared auth-readiness
  // policy: a selection whose provider has no working sign-in is rejected
  // (reason "auth") before persistence, with the recovery block for the
  // adapter to render. Adapters pass the menu they rendered; absence never
  // blocks. Typed commands and session patches do not pass facts and keep
  // current behavior. Default selections are never gated.
  // (Line comments keep this out of the size-budgeted plugin SDK declarations.)
  /** Rendered picker menu; opts in to the sign-in gate. */
  authReadinessMenu?: ModelsMenu;
  request: SessionModelSelectionRequest;
  patchModel?: string;
  markLiveSwitchPending: true;
};

export type InternalApplySessionModelSelectionParams = ApplySessionModelSelectionParams & {
  ctx?: MsgContext;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  nativeCommitValidation?: true;
};

export type ApplySessionModelSelectionResult =
  | {
      status: "applied";
      provider: string;
      model: string;
      effectiveModelRef: string;
      agentRuntime: string;
      changed: boolean;
      contextTokens: number;
      configuredDefaultUpdate?: StickyModelSelectionDispatchOutcome;
      runtimeChange?: { kind: "clear" } | { kind: "set"; runtime: string };
      /** @deprecated No longer emitted; retained for source compatibility until the next SDK major. */
      thinkingRemap?: {
        from: ThinkLevel;
        to: ThinkLevel;
        provider: string;
        model: string;
      };
    }
  | {
      status: "rejected";
      reason: "locked" | "not-allowed" | "invalid-runtime" | "unknown-provider";
      message: string;
    }
  | {
      status: "rejected";
      reason: "auth";
      message: string;
      // Sign-in recovery; adapters render it with their own buttons.
      authBlock: ModelSelectionAuthBlock;
    }
  | { status: "conflict"; message: string };

function formatModelSwitchEvent(provider: string, model: string, alias?: string): string {
  const label = `${provider}/${model}`;
  return alias ? `Model switched to ${alias} (${label}).` : `Model switched to ${label}.`;
}

function rejectNotAllowed(provider: string, model: string): ApplySessionModelSelectionResult {
  return {
    status: "rejected",
    reason: "not-allowed",
    message: `Model ${provider}/${model} is not available for this agent.`,
  };
}

export async function applySessionModelSelectionInternal(
  params: InternalApplySessionModelSelectionParams,
  source: "sdk" | "command" = "sdk",
): Promise<ApplySessionModelSelectionResult> {
  const startingStoreEntry = params.sessionStore[params.sessionKey];
  const startingEntry = params.storePath
    ? params.sessionEntry
    : (startingStoreEntry ?? params.sessionEntry);
  const initialEntry = { ...startingEntry };
  if (isModelSelectionLocked(startingEntry)) {
    return { status: "rejected", reason: "locked", message: MODEL_SELECTION_LOCKED_MESSAGE };
  }
  const invocation = params.operatorAuthority
    ? undefined
    : await import("../gateway/operator-invocation-authority.js");
  const operatorAuthority = params.operatorAuthority ?? invocation?.readOperatorToolRunAuthority();
  let admissionError: string | undefined;
  try {
    if (!operatorAuthority && invocation?.hasOperatorToolGatewayAuthority()) {
      admissionError = "Operator model selection requires original Gateway authority.";
    }
  } catch (error) {
    admissionError = formatErrorMessage(error);
  }
  if (admissionError) {
    return { status: "rejected", reason: "not-allowed", message: admissionError };
  }

  const resetToDefault = params.request.resetToDefault === true;
  const policy =
    params.modelPolicy ??
    createModelVisibilityPolicy({
      cfg: params.cfg,
      catalog: [...params.modelCatalog],
      defaultProvider: params.defaultProvider,
      defaultModel: params.defaultModel
        ? { provider: params.defaultProvider, model: params.defaultModel }
        : undefined,
      agentId: params.agentId,
    });
  const configuredRef = resetToDefault
    ? resolveOperatorModelDefault({
        cfg: params.cfg,
        agentId: params.agentId,
        policy: operatorAuthority?.modelPolicy,
        model: resolveDefaultModelForAgent({ cfg: params.cfg, agentId: params.agentId }),
        allows: policy.allows,
      })
    : params.request;
  const selectedRef = resetToDefault
    ? (resolveSessionChannelModelRef({
        ...params,
        entry: startingEntry,
        agentPolicy: policy,
        operatorPolicy: operatorAuthority?.modelPolicy,
      }) ?? configuredRef)
    : configuredRef;
  const validateOperatorSelection = () => {
    try {
      assertOperatorModelAllowed(operatorAuthority, selectedRef);
      return undefined;
    } catch (error) {
      return formatErrorMessage(error);
    }
  };
  const operatorError = validateOperatorSelection();
  if (operatorError || !selectedRef || !configuredRef) {
    return {
      status: "rejected",
      reason: "not-allowed",
      message:
        operatorError ??
        (resetToDefault && !operatorAuthority?.modelPolicy
          ? NO_MODEL_CONFIGURED_MESSAGE
          : "No model is available for this operator role and agent."),
    };
  }
  const normalizedModelKey = modelKey(selectedRef.provider, selectedRef.model);
  const request: SessionModelSelectionRequest = {
    ...params.request,
    provider: selectedRef.provider,
    model: selectedRef.model,
    isDefault:
      resetToDefault ||
      (params.defaultModel !== undefined &&
        normalizedModelKey === modelKey(params.defaultProvider, params.defaultModel)),
  };
  request.isDefault = shouldClearSessionModelPin(request, startingEntry, params);
  if (!resetToDefault && !policy.allows(request)) {
    return rejectNotAllowed(request.provider, request.model);
  }

  const target = params.sessionKey.trim()
    ? resolveFollowupSessionTarget(
        params.sessionKey,
        { config: params.cfg, agentId: params.agentId },
        params.storePath,
      )
    : undefined;
  await using catalogResources =
    source === "command" && request.profileOverride ? new AsyncDisposableStack() : undefined;
  const previousModelRef = startingEntry.agentRuntimeOverride
    ? resolveEffectiveSessionModelRef({
        cfg: params.cfg,
        agentId: params.agentId,
        entry: startingEntry,
        sessionKey: params.sessionKey,
        ctx: params.ctx,
        defaultProvider: params.defaultProvider,
      })
    : undefined;
  const agentDir = resolveAgentDir(params.cfg, params.agentId);
  const pinnedProfile = !request.profileOverride && startingEntry.authProfileOverride?.trim();
  const recordedProvider = pinnedProfile
    ? await prepareAuthProfileProvider({ agentDir, profileId: pinnedProfile })
    : undefined;
  // Only an account that survives this selection is an explicit Gateway pin:
  // the compatibility owner drops another provider's pin before persistence.
  const retainedAuthProfile =
    request.profileOverride ??
    (pinnedProfile &&
    shouldPreserveSessionAuthProfileForSelection({
      cfg: params.cfg,
      agentDir,
      entry: startingEntry,
      currentProvider: params.currentProvider,
      selection: request,
      recordedProvider,
    })
      ? pinnedProfile
      : undefined);
  if (
    !resetToDefault &&
    !request.isDefault &&
    params.authReadinessMenu &&
    !isProviderAuthOwnedByRequiredWorker({
      cfg: params.cfg,
      authProfileOverride: retainedAuthProfile,
    })
  ) {
    const authBlock = resolveModelSelectionAuthBlock({
      menu: params.authReadinessMenu,
      provider: request.provider,
      model: request.model,
    });
    if (authBlock) {
      return { status: "rejected", reason: "auth", message: authBlock.notice, authBlock };
    }
  }
  const prepared = await prepareModelSelectionRuntime({
    cfg: params.cfg,
    agentId: params.agentId,
    workspaceDir: startingEntry.spawnedWorkspaceDir,
    sessionEntry: startingEntry,
    profileOverride: request.profileOverride,
    profileSelection: catalogResources && { accountOnly: false, catalogResources },
    provider: request.provider,
    previousProvider: startingEntry.agentRuntimeOverride
      ? (previousModelRef?.provider ?? params.currentProvider)
      : undefined,
    model: request.model,
    previousModel: startingEntry.agentRuntimeOverride
      ? (previousModelRef?.model ?? params.currentModel)
      : undefined,
    catalog: params.thinkingCatalog ?? params.modelCatalog,
    thinkingPolicyRequired: hasPendingFollowupQueueWork([params.sessionKey], target),
    prepareNativeCatalog: (operation) => operation(),
    rawRuntime:
      request.runtime.kind === "set"
        ? request.runtime.runtime
        : request.runtime.kind === "clear"
          ? "default"
          : undefined,
  });
  if (prepared.status === "rejected") {
    return prepared;
  }
  const validateSelection = () =>
    validateOperatorSelection() ??
    params.validateAuthProfileSelection?.() ??
    resolveAgentHarnessOperatorPolicyError(prepared.harness, operatorAuthority) ??
    prepared.validateRuntimeSelection?.();
  const authProfileError = validateSelection();
  if (authProfileError) {
    return { status: "rejected", reason: "not-allowed", message: authProfileError };
  }
  const runtime = prepared.runtime;
  const thinkingCatalog = prepared.catalog;
  const selectedCatalogEntry = findSelectedCatalogEntry({ catalog: thinkingCatalog, ...request });
  const nextEntry = { ...startingEntry };
  delete nextEntry.modelFallback;
  const modelChange = applyModelOverrideWithAuthProfileCompatibility({
    cfg: params.cfg,
    agentDir,
    entry: nextEntry,
    currentProvider: params.currentProvider,
    selection: request,
    explicitDefaultSelection: request.isDefault,
    profileOverride: request.profileOverride,
    recordedProvider,
    markLiveSwitchPending: params.markLiveSwitchPending,
  });
  const runtimeChange = applyModelRuntimeDirective(nextEntry, runtime);
  const selectionChanged = modelChange.updated || runtimeChange.updated;
  const placementService = resolveSessionWorkerPlacementContext().workerSessionPlacementService;
  if (nextEntry.sessionId && placementService && !placementService.prepareRuntimeRefresh) {
    return {
      status: "rejected",
      reason: "invalid-runtime",
      message: "Session runtime is unavailable; retry model selection.",
    };
  }
  const placementAuthority = nextEntry.sessionId
    ? await placementService?.prepareRuntimeRefresh?.(nextEntry.sessionId)
    : undefined;
  using _ = { [Symbol.dispose]: () => placementAuthority?.release() };
  const placement = placementAuthority?.placement;
  const placementRuntime = await prepareWorkerPlacementSessionRuntime({
    cfg: params.cfg,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    entry: nextEntry,
  });
  nextEntry.updatedAt = Date.now();
  const nextRuntimeId = placementRuntime(params.cfg, nextEntry);
  const environmentService = resolveSessionWorkerPlacementContext().workerEnvironmentService;
  const devicePlacement =
    nextEntry.sessionId && placement?.state === "active" && placement.environmentId
      ? placement
      : undefined;
  const previousRuntime = devicePlacement
    ? await prepareWorkerPlacementSessionRuntime({
        cfg: params.cfg,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        entry: startingEntry,
      })
    : undefined;
  const deviceSwitchError =
    devicePlacement?.environmentId && previousRuntime
      ? await resolveDevicePlacementRuntimeSwitchError({
          environment: environmentService?.get(devicePlacement.environmentId),
          environmentService,
          previousRuntimeId: previousRuntime(params.cfg, startingEntry),
          runtimeId: nextRuntimeId,
          requirement: resolveWorkerPlacementCapabilities(nextRuntimeId).devicePlacement,
          config: params.cfg,
          sessionLabel: "Session",
        })
      : undefined;
  let persistedEntry: SessionEntry;
  let placementError: string | undefined;
  const validateCommit = () => {
    try {
      placementAuthority?.assertCurrent();
    } catch {
      placementError = "Session placement changed; retry model selection.";
      return placementError;
    }
    placementError =
      placementRuntime(params.cfg, nextEntry) !== nextRuntimeId
        ? "Session runtime changed during model selection; retry."
        : deviceSwitchError;
    placementError ??=
      nextEntry.sessionId && placement && placement.state !== "local"
        ? resolveWorkerPlacementRuntimeChangeError(
            placement,
            resolveWorkerPlacementCapabilities(placementRuntime(params.cfg, nextEntry)),
            undefined,
            nextEntry.deviceFolder !== undefined,
            placement.state === "active" && placement.environmentId
              ? resolveSessionWorkerPlacementContext().workerEnvironmentService?.get(
                  placement.environmentId,
                )
              : undefined,
          )
        : undefined;
    return (
      params.validateAuthProfileSelection?.() ??
      prepared.validateRuntimeSelection?.() ??
      placementError
    );
  };
  if (params.storePath) {
    const persistence = await persistReplySessionEntry({
      agentId: params.agentId,
      storePath: params.storePath,
      sessionKey: params.sessionKey,
      initialEntry,
      entry: nextEntry,
      allowCreate: params.allowCreate,
      reassertLiveModelSwitchPending: selectionChanged && nextEntry.liveModelSwitchPending === true,
      requireModelSelectionUnlocked: true,
      touchedFields: [...SESSION_MODEL_OVERRIDE_TRANSACTION_FIELDS, "modelFallback"],
      commitGuard: composeSessionSourceAssertion([
        createOperatorModelSelectionAssertion(operatorAuthority, selectedRef),
      ]),
      validateCommit,
      nativeCommitValidation: params.nativeCommitValidation,
    });
    if (persistence.entry) {
      params.sessionStore[params.sessionKey] = persistence.entry;
      adoptPersistedSessionSnapshot(params.sessionEntry, persistence.entry);
    }
    if (persistence.status === "model-selection-locked") {
      return { status: "rejected", reason: "locked", message: MODEL_SELECTION_LOCKED_MESSAGE };
    }
    if (persistence.status === "commit-rejected") {
      return {
        status: "rejected",
        reason: placementError ? "invalid-runtime" : "not-allowed",
        message: persistence.error,
      };
    }
    if (
      persistence.status !== "current" ||
      !sessionModelOverrideChangesApplied({
        initial: initialEntry,
        next: nextEntry,
        current: persistence.entry,
        reassertLiveModelSwitchPending:
          selectionChanged && nextEntry.liveModelSwitchPending === true,
      })
    ) {
      return {
        status: "conflict",
        message: "Model change was not applied because the session changed. Retry.",
      };
    }
    persistedEntry = persistence.entry;
  } else {
    const commitError = validateOperatorSelection() ?? validateCommit();
    if (commitError) {
      return {
        status: "rejected",
        reason: placementError ? "invalid-runtime" : "not-allowed",
        message: commitError,
      };
    }
    const currentEntry = params.sessionStore[params.sessionKey] ?? params.sessionEntry;
    if (isModelSelectionLocked(currentEntry)) {
      return { status: "rejected", reason: "locked", message: MODEL_SELECTION_LOCKED_MESSAGE };
    }
    if (
      params.sessionStore[params.sessionKey] !== startingStoreEntry ||
      currentEntry.sessionId !== initialEntry.sessionId
    ) {
      return {
        status: "conflict",
        message: "Model change was not applied because the session changed. Retry.",
      };
    }
    adoptPersistedSessionSnapshot(params.sessionEntry, nextEntry);
    params.sessionStore[params.sessionKey] = params.sessionEntry;
    persistedEntry = params.sessionEntry;
  }

  const agentRuntime = resolveEffectiveAgentRuntime({
    cfg: params.cfg,
    provider: request.provider,
    modelId: request.model,
    modelApi: selectedCatalogEntry?.api,
    modelBaseUrl: selectedCatalogEntry?.baseUrl,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionEntry: persistedEntry,
  });

  const provider = request.provider;
  const model = request.model;
  const effectiveModelRef = `${provider}/${model}`;
  assertOperatorModelAllowed(operatorAuthority, request);
  const configuredDefaultUpdate =
    params.canPersistStickyModelSelection === true &&
    (!request.isDefault || params.stickyModelSelectionTarget)
      ? persistStickyModelSelectionBestEffort({
          agentId: params.agentId,
          model: `${configuredRef.provider}/${configuredRef.model}`,
          target: params.stickyModelSelectionTarget ?? "effective",
        })
      : undefined;
  if (selectionChanged) {
    emitSessionLifecycleEvent({
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      reason: "patch",
      catalogChanged: true,
    });
    triggerSessionPatchHook({
      cfg: params.cfg,
      sessionEntry: persistedEntry,
      sessionKey: params.sessionKey,
      patch: { key: params.sessionKey, model: params.patchModel ?? effectiveModelRef },
    });
    if (target) {
      refreshQueuedFollowupSession({
        target,
        explicitModelSelection: source === "command",
        nextProvider: provider,
        nextModel: model,
        nextRouteResolution: "resolved",
        nextModelOverrideSource: request.isDefault ? undefined : "user",
        nextAuthProfileId: persistedEntry.authProfileOverride,
        nextAuthProfileIdSource: resolveCollapsedSessionAuthPinSource(persistedEntry),
        nextThinking: {
          level: persistedEntry.thinkingLevel,
          catalog: [...thinkingCatalog],
          agentRuntime,
        },
      });
    }
  }

  const currentModelRef =
    params.currentProvider && params.currentModel
      ? `${params.currentProvider}/${params.currentModel}`
      : undefined;
  if (currentModelRef !== effectiveModelRef) {
    enqueueSystemEvent(formatModelSwitchEvent(provider, model, request.alias), {
      sessionKey: resolveSystemEventQueueKey(params.sessionKey, params.agentId),
      contextKey: `model:${effectiveModelRef}`,
    });
  }

  return {
    status: "applied",
    provider,
    model,
    effectiveModelRef,
    agentRuntime,
    changed: selectionChanged,
    contextTokens: resolveContextTokens({
      cfg: params.cfg,
      provider,
      model,
      modelContextWindow: selectedCatalogEntry?.contextWindow,
      modelContextTokens: selectedCatalogEntry?.contextTokens,
    }),
    ...(configuredDefaultUpdate ? { configuredDefaultUpdate } : {}),
    ...(runtime.kind === "clear" || runtime.kind === "set" ? { runtimeChange: runtime } : {}),
  };
}
