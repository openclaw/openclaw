import { randomUUID } from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  type ErrorShape,
  errorShape,
  type SessionsPatchParams,
} from "../../packages/gateway-protocol/src/index.js";
import { SESSION_COMMUNICATION_MODES } from "../../packages/gateway-protocol/src/session-communication.js";
import { readAcpSessionMetaForEntryAsync } from "../acp/runtime/session-meta-readonly.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../agents/agent-scope.js";
import { prepareAuthProfileProvider } from "../agents/auth-profiles/store-runtime.js";
import {
  requiresAgentHarnessPluginSelection,
  resolveAgentHarnessOwnerPluginIds,
} from "../agents/harness/runtime-plugin-load-plan.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import {
  type ModelRef,
  NO_MODEL_CONFIGURED_MESSAGE,
  normalizeProviderId,
  resolveDefaultModelForAgent,
  resolveSubagentConfiguredModelSelection,
} from "../agents/model-selection.js";
import {
  resolveSessionModelRef,
  resolveSessionSpeedModelRef,
} from "../agents/session-model-ref.js";
import { resolveEffectiveAgentRuntime } from "../agents/thinking-runtime.js";
import { normalizeGroupActivation } from "../auto-reply/group-activation.js";
import {
  applyModelRuntimeDirective,
  resolveModelRuntimeDirective,
} from "../auto-reply/reply/directive-handling.model-runtime.js";
import {
  normalizeElevatedLevel,
  normalizeFastMode,
  normalizeReasoningLevel,
  normalizeThinkLevel,
  normalizeTraceLevel,
  normalizeUsageDisplay,
  normalizeVerboseLevel,
  resolveThinkingProfile,
} from "../auto-reply/thinking.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions.js";
import {
  buildSessionCreationStamp,
  type SessionCreatedVia,
} from "../config/sessions/session-entry-provenance.js";
import type { inheritSessionSelection } from "../config/sessions/session-entry-selection.js";
import {
  advancePendingModelFallback,
  createAgentPatchedSessionModelFallback,
  realignModelFallbackPreferences,
} from "../config/sessions/session-model-fallback.js";
import { normalizeSessionToolOverrides } from "../config/sessions/session-tool-overrides.js";
import { projectCanonicalSessionEntryShape } from "../config/sessions/store-entry-shape.js";
import type { SessionAcpMeta } from "../config/sessions/types.js";
import type { ModelSelectionScope } from "../config/types.agent-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeExecTarget } from "../infra/exec-approvals.js";
import {
  isSubagentSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import { applyModelOverrideWithAuthProfileCompatibility } from "../sessions/auth-profile-preservation.js";
import type { ChatRef } from "../sessions/chat-ref.js";
import { applyModelOverrideToSessionEntry } from "../sessions/model-overrides.js";
import { normalizeSendPolicy } from "../sessions/send-policy.js";
import {
  isSessionAgentAttentionIconId,
  resolveActiveSessionAgentStatus,
  sanitizeSessionAgentStatusNote,
  sessionAgentStatusExpiresAt,
  SESSION_AGENT_STATUS_MAX_TTL_MINUTES,
} from "../sessions/session-agent-status.js";
import { sameModelRoute } from "../shared/model-key.js";
import { isUserModelAuthProfileId } from "../state/user-model-account-id.js";
import { resolveActiveFallbackModel } from "../status/fallback-notice-state.js";
import type { UserModelAccountSelection } from "./model-account-authority.js";
import {
  createSessionAccessProgramValidation,
  isSessionOnlyModelPatch,
  prepareSessionPatchModelSelection,
  resolveSessionPatchModelSelection,
} from "./server-methods/sessions-patch-model-selection.js";
import type { SessionPatchCatalog } from "./server-model-catalog-auth.js";
import { applySessionExecutionSettings } from "./session-execution-settings.js";
import {
  isAgentSessionModelPatchOrigin,
  isSessionStatusModelPatchOrigin,
} from "./session-model-patch-origin.js";
import { invalidSessionRequest as invalid } from "./session-request-error.js";
import {
  resolveEffectiveSessionModelRef,
  shouldClearSessionModelPin,
} from "./session-utils-model-selection.js";
import { validateSessionPatchAdmission } from "./sessions-patch-admission.js";
import { applySessionContextWindowPatch } from "./sessions-patch-context-window.js";
import { applySessionsPatchDisplayMetadata } from "./sessions-patch-display-metadata.js";
import {
  applySessionPatchLifecycleFlags,
  preservesSessionRecency,
} from "./sessions-patch-lifecycle-flags.js";
import { applySessionsPatchSubagentPolicy } from "./sessions-patch-subagent-policy.js";
import { resolveSessionPatchThinkingProfile } from "./sessions-patch-thinking.js";

type SessionPatchProjectionParams = {
  patchModelTarget?: ModelSelectionScope;
  cfg: OpenClawConfig;
  creation?: { via: SessionCreatedVia; actor?: SessionEntry["createdActor"] };
  existingEntry?: SessionEntry;
  validationSelection?: ReturnType<typeof inheritSessionSelection>;
  isLabelInUse: (label: string) => boolean;
  storeKey: string;
  agentId?: string;
  patch: SessionsPatchParams;
  recordFullAccessConsent?: boolean;
  preparedSessionRoot?: string;
  preparedAgentRuntime?: string;
  archivedBy?: SessionEntry["archivedBy"];
  deferredSelfSnooze?: ChatRef;
  authorizedAgentHarnessId?: string;
  personalModelSelection?: UserModelAccountSelection;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  preparedModelSelection?: ModelRef;
};

type SessionPatchProjectionResult =
  | {
      ok: true;
      entry: SessionEntry;
      stickyTarget?: "agent" | "global";
      validateModelSelection?: () => ErrorShape | undefined;
    }
  | { ok: false; error: ErrorShape };

type PatchModelPreparation = {
  recordedProvider?: { provider: string | undefined };
  literalModel?: ModelRef;
};

type SessionPatchPreparation =
  | { kind: "complete"; result: SessionPatchProjectionResult }
  | {
      kind: "model-catalog";
      finish: (catalog: SessionPatchCatalog | undefined) => SessionPatchProjectionResult;
    };

function isExplicitPatchProfile(cfg: OpenClawConfig, provider: string, profile: string) {
  const separator = profile.indexOf(":");
  return (
    isUserModelAuthProfileId(profile) ||
    Object.hasOwn(cfg.auth?.profiles ?? {}, profile) ||
    (separator > 0 &&
      normalizeProviderId(profile.slice(0, separator)) === normalizeProviderId(provider))
  );
}

export async function prepareSessionsPatchEntry(
  params: SessionPatchProjectionParams,
): Promise<SessionPatchPreparation> {
  const invalidPatch = validateSessionPatchAdmission(params);
  if (invalidPatch) {
    return { kind: "complete", result: invalidPatch };
  }
  const needsRuntimeMetadata =
    "thinkingLevel" in params.patch ||
    "model" in params.patch ||
    "agentRuntime" in params.patch ||
    "contextWindow" in params.patch;
  const sessionAgentId = normalizeAgentId(
    params.agentId ??
      parseAgentSessionKey(params.storeKey)?.agentId ??
      resolveDefaultAgentId(params.cfg),
  );
  const acpMeta = needsRuntimeMetadata
    ? await readAcpSessionMetaForEntryAsync({
        sessionKey: params.storeKey,
        agentId: sessionAgentId,
        entry: params.existingEntry,
      })
    : undefined;
  const pinnedProfile =
    "model" in params.patch && params.existingEntry?.authProfileOverride?.trim();
  const raw = params.patch.model?.trim() ?? "";
  const { profile } = splitTrailingAuthProfile(raw);
  const modelPreparation: PatchModelPreparation = {};
  if (pinnedProfile && !profile) {
    modelPreparation.recordedProvider = await prepareAuthProfileProvider({
      agentDir: resolveAgentDir(params.cfg, sessionAgentId),
      profileId: pinnedProfile,
    });
  }
  const projection = projectSessionPatchSteps(params, acpMeta, modelPreparation);
  const first = projection.next();
  if (first.done) {
    return { kind: "complete", result: first.value };
  }
  return {
    kind: "model-catalog",
    finish: (catalog) => {
      const literal =
        params.patchModelTarget &&
        profile &&
        catalog?.entries.find(({ provider, id }) => `${provider}/${id}` === raw);
      if (
        literal &&
        profile &&
        !isExplicitPatchProfile(params.cfg, literal.provider, profile) &&
        !catalog?.profileProviders?.has(profile)
      ) {
        modelPreparation.literalModel = { provider: literal.provider, model: literal.id };
        if (pinnedProfile === profile) {
          return invalid(
            "The saved auth profile is unavailable and matches this model suffix. Restore the profile to keep using that account, or start a new session and select the listed model there. This session was not changed.",
          );
        }
        if (pinnedProfile) {
          modelPreparation.recordedProvider = {
            provider: catalog?.profileProviders?.get(pinnedProfile),
          };
        }
      }
      const completed = projection.next(catalog);
      if (!completed.done) {
        throw new Error("Session patch preparation requested the catalog more than once");
      }
      return completed.value;
    },
  };
}

export async function projectSessionsPatchEntry(
  params: SessionPatchProjectionParams & {
    loadGatewayModelCatalogSnapshot?: () => Promise<SessionPatchCatalog>;
  },
): Promise<SessionPatchProjectionResult> {
  const preparation = await prepareSessionsPatchEntry(params);
  if (preparation.kind === "complete") {
    return preparation.result;
  }
  if (!params.loadGatewayModelCatalogSnapshot) {
    return preparation.finish(undefined);
  }
  const catalog = await params.loadGatewayModelCatalogSnapshot();
  return preparation.finish(catalog);
}

function* projectSessionPatchSteps(
  params: SessionPatchProjectionParams,
  acpMeta: SessionAcpMeta | undefined,
  modelPreparation: PatchModelPreparation,
): Generator<void, SessionPatchProjectionResult, ModelCatalogSnapshot | undefined> {
  const { cfg, storeKey, patch, creation } = params;
  const now = Date.now();
  const sessionAgentId = normalizeAgentId(
    params.agentId ?? parseAgentSessionKey(storeKey)?.agentId ?? resolveDefaultAgentId(cfg),
  );
  let resolvedDefault: ModelRef | undefined;
  const getResolvedDefault = () =>
    (resolvedDefault ??= resolveDefaultModelForAgent({ cfg, agentId: sessionAgentId }));
  const resolveThinkingRuntime = (
    provider: string,
    model: string,
    entry?: SessionEntry,
  ): string => {
    return (
      params.preparedAgentRuntime ??
      acpMeta?.backend ??
      resolveEffectiveAgentRuntime({
        cfg,
        provider,
        modelId: model,
        agentId: sessionAgentId,
        sessionKey: storeKey,
        sessionEntry: params.validationSelection
          ? { ...entry, ...params.validationSelection }
          : entry,
      })
    );
  };
  let loadedModelCatalog: ModelCatalogSnapshot | undefined;
  let validateModelSelection: (() => ErrorShape | undefined) | undefined;
  let catalogPrepared = false;
  function* loadPreparedModelCatalogForPatch(): Generator<
    void,
    ModelCatalogEntry[] | undefined,
    ModelCatalogSnapshot | undefined
  > {
    if (!catalogPrepared) {
      loadedModelCatalog = yield;
      catalogPrepared = true;
    }
    return loadedModelCatalog?.entries;
  }
  function* loadThinkingProfileForPatch(
    provider: string,
    model: string,
    entry?: SessionEntry,
  ): Generator<void, ReturnType<typeof resolveThinkingProfile>, ModelCatalogSnapshot | undefined> {
    yield* loadPreparedModelCatalogForPatch();
    const agentRuntime = resolveThinkingRuntime(provider, model, entry);
    return resolveSessionPatchThinkingProfile({
      provider,
      model,
      agentRuntime,
      catalog: loadedModelCatalog,
    });
  }

  const existing = params.existingEntry && projectCanonicalSessionEntryShape(params.existingEntry);
  const nextUpdatedAt = preservesSessionRecency(patch)
    ? (existing?.updatedAt ?? now)
    : Math.max(existing?.updatedAt ?? 0, now);
  const next: SessionEntry = {
    ...existing,
    sessionId: existing?.sessionId || randomUUID(),
    ...(existing?.sessionId ? {} : { lifecycleRevision: randomUUID() }),
    updatedAt: nextUpdatedAt,
    ...(params.preparedSessionRoot ? { sessionRoot: params.preparedSessionRoot } : {}),
    ...(creation && params.existingEntry === undefined ? buildSessionCreationStamp(creation) : {}),
  };
  const inheritedModel = params.validationSelection
    ? resolveSessionModelRef(cfg, { ...next, ...params.validationSelection }, sessionAgentId)
    : undefined;
  if (params.validationSelection && !inheritedModel) {
    return invalid(NO_MODEL_CONFIGURED_MESSAGE);
  }
  if (existing && !existing.sessionId) {
    delete next.label;
    delete next.autoLabel;
    delete next.category;
    delete next.displayName;
  }

  function applyNormalizedPreference<Key extends keyof SessionEntry & keyof SessionsPatchParams>(
    key: Key,
    normalize: (raw: NonNullable<SessionsPatchParams[Key]>) => SessionEntry[Key] | undefined,
    error: string,
  ): string | undefined {
    const raw = patch[key];
    if (raw === null) {
      delete next[key];
    } else if (raw !== undefined) {
      const value = normalize(raw);
      if (value === undefined) {
        return error;
      }
      next[key] = value;
    }
    return undefined;
  }

  const subagentPolicyError = applySessionsPatchSubagentPolicy({
    existing,
    next,
    patch,
    storeKey,
  });
  if (subagentPolicyError) {
    return invalid(subagentPolicyError);
  }

  const displayMetadataError = applySessionsPatchDisplayMetadata({
    patch,
    next,
    isLabelInUse: params.isLabelInUse,
  });
  if (displayMetadataError) {
    return invalid(displayMetadataError);
  }

  if ("statusNote" in patch || "attention" in patch || "ttlMinutes" in patch) {
    const rawNote = patch.statusNote;
    const rawAttention = patch.attention;
    const ttlMinutes = patch.ttlMinutes;
    if (
      ttlMinutes !== undefined &&
      (!Number.isInteger(ttlMinutes) ||
        ttlMinutes < 1 ||
        ttlMinutes > SESSION_AGENT_STATUS_MAX_TTL_MINUTES)
    ) {
      return invalid(`invalid ttlMinutes (use 1-${SESSION_AGENT_STATUS_MAX_TTL_MINUTES})`);
    }
    if (rawNote === null || rawAttention === null) {
      if (
        (rawNote !== undefined && rawNote !== null) ||
        (rawAttention !== undefined && rawAttention !== null)
      ) {
        return invalid("cannot clear and set agent status in the same patch");
      }
      delete next.agentStatus;
    } else {
      const current = resolveActiveSessionAgentStatus(next.agentStatus, now);
      const note = rawNote === undefined ? current?.note : sanitizeSessionAgentStatusNote(rawNote);
      if (!note) {
        return invalid("statusNote required before setting attention or ttlMinutes");
      }
      if (rawAttention !== undefined && !isSessionAgentAttentionIconId(rawAttention)) {
        return invalid("invalid attention icon");
      }
      const attention = rawAttention ?? current?.attention;
      next.agentStatus = {
        note,
        expiresAt: sessionAgentStatusExpiresAt(now, ttlMinutes),
        ...(attention ? { attention } : {}),
      };
    }
  }

  const lifecycleFlagsError = applySessionPatchLifecycleFlags({
    cfg,
    patch,
    next,
    existingEntry: params.existingEntry,
    storeKey,
    now,
    archivedBy: params.archivedBy,
  });
  if (lifecycleFlagsError) {
    return { ok: false, error: lifecycleFlagsError };
  }

  const thinkingFallback = (selectedProvider: string, selectedModel: string) =>
    "model" in patch
      ? undefined
      : resolveActiveFallbackModel({ selectedProvider, selectedModel, config: cfg, entry: next });
  const rawThinking = patch.thinkingLevel;
  if (rawThinking === null) {
    delete next.thinkingLevel;
  } else if (rawThinking !== undefined) {
    const normalized = normalizeThinkLevel(rawThinking);
    if (!normalized) {
      const hintProvider =
        inheritedModel?.provider ||
        normalizeOptionalString(existing?.providerOverride) ||
        getResolvedDefault()?.provider;
      const hintModel =
        inheritedModel?.model ||
        normalizeOptionalString(existing?.modelOverride) ||
        getResolvedDefault()?.model;
      if (!hintProvider || !hintModel) {
        return invalid(NO_MODEL_CONFIGURED_MESSAGE);
      }
      const fallback = thinkingFallback(hintProvider, hintModel);
      const profile = yield* loadThinkingProfileForPatch(
        fallback?.provider ?? hintProvider,
        fallback?.model ?? hintModel,
        existing,
      );
      return invalid(
        `invalid thinkingLevel (use ${profile.levels.map(({ label }) => label).join("|")})`,
      );
    }
    next.thinkingLevel = normalized;
  }

  if (patch.cyberAccessProgram === null) {
    delete next.cyberAccessProgram;
  } else if (patch.cyberAccessProgram !== undefined) {
    next.cyberAccessProgram = patch.cyberAccessProgram;
  }

  const fastModeError = applyNormalizedPreference(
    "fastMode",
    normalizeFastMode,
    'invalid fastMode (use true, false, "auto", or "ultrafast")',
  );
  if (fastModeError) {
    return invalid(fastModeError);
  }

  if ("toolOverrides" in patch) {
    const raw = patch.toolOverrides;
    if (raw === null) {
      delete next.toolOverrides;
    } else if (raw !== undefined) {
      const normalized = normalizeSessionToolOverrides(raw);
      if (normalized) {
        next.toolOverrides = normalized;
      } else {
        delete next.toolOverrides;
      }
    }
  }

  if (patch.communication === null) {
    delete next.communication;
  } else if (patch.communication !== undefined) {
    const communication = { ...next.communication };
    for (const direction of ["send", "receive"] as const) {
      const mode = patch.communication[direction];
      if (mode === null) {
        delete communication[direction];
      } else if (mode !== undefined) {
        if (!SESSION_COMMUNICATION_MODES.some((allowed) => allowed === mode)) {
          return invalid(`invalid communication.${direction} (use always|ask|never)`);
        }
        communication[direction] = mode;
      }
    }
    if (Object.keys(communication).length) {
      next.communication = communication;
    } else {
      delete next.communication;
    }
  }

  const preferenceError =
    applyNormalizedPreference(
      "verboseLevel",
      normalizeVerboseLevel,
      'invalid verboseLevel (use "on"|"off"|"full")',
    ) ??
    applyNormalizedPreference(
      "traceLevel",
      normalizeTraceLevel,
      'invalid traceLevel (use "on"|"off"|"raw")',
    ) ??
    applyNormalizedPreference(
      "reasoningLevel",
      normalizeReasoningLevel,
      'invalid reasoningLevel (use "on"|"off"|"stream")',
    ) ??
    applyNormalizedPreference(
      "responseUsage",
      normalizeUsageDisplay,
      'invalid responseUsage (use "off"|"tokens"|"full")',
    ) ??
    applyNormalizedPreference(
      "elevatedLevel",
      normalizeElevatedLevel,
      'invalid elevatedLevel (use "on"|"off"|"ask"|"full")',
    ) ??
    applyNormalizedPreference(
      "execHost",
      (raw) => normalizeExecTarget(raw) ?? undefined,
      'invalid execHost (use "auto"|"sandbox"|"gateway"|"node")',
    );
  if (preferenceError) {
    return invalid(preferenceError);
  }

  const executionError = applySessionExecutionSettings(next, patch, params.recordFullAccessConsent);
  if (executionError) {
    return invalid(executionError);
  }
  if ("agentRuntime" in patch && acpMeta) {
    return invalid("Runtime selection is owned by this ACP session.");
  }
  if (patch.agentRuntime === null) {
    applyModelRuntimeDirective(next, { kind: "clear" });
  }
  if (typeof patch.nativeRuntimeConsent === "string" && typeof patch.model !== "string") {
    getResolvedDefault();
    yield* loadPreparedModelCatalogForPatch();
  }
  if ("model" in patch) {
    const statusModelPatch = isSessionStatusModelPatchOrigin();
    const previousModel = resolveEffectiveSessionModelRef({
      cfg,
      agentId: sessionAgentId,
      entry: next,
      sessionKey: storeKey,
    });
    const speedModel = resolveSessionSpeedModelRef(cfg, existing, sessionAgentId);
    const agentModelFallback = isAgentSessionModelPatchOrigin()
      ? next.modelFallback?.source === "agent-patch"
        ? advancePendingModelFallback(next.modelFallback, existing?.fastMode, now)
        : previousModel &&
          createAgentPatchedSessionModelFallback({
            ...previousModel,
            entry: { ...next, fastMode: existing?.fastMode },
            ts: now,
          })
      : undefined;
    if (!statusModelPatch) {
      delete next.modelFallback;
    }
    const raw = patch.model;
    let selection: (ModelRef & { profile?: string; isDefault: boolean }) | undefined;
    const clearedToDefault = raw === null ? getResolvedDefault() : undefined;
    if (clearedToDefault) {
      selection = { ...clearedToDefault, isDefault: true };
    } else if (raw === null) {
      applyModelOverrideToSessionEntry({ entry: next, selection: { isDefault: true } });
    } else if (raw !== undefined) {
      const trimmed = normalizeOptionalString(raw) ?? "";
      if (!trimmed) {
        return invalid("invalid model: empty");
      }
      const selectionDefault = getResolvedDefault();
      const subagentModelHint = isSubagentSessionKey(storeKey)
        ? resolveSubagentConfiguredModelSelection({ cfg, agentId: sessionAgentId })
        : undefined;
      const catalog = yield* loadPreparedModelCatalogForPatch();
      if (!catalog) {
        return {
          ok: false,
          error: errorShape(
            ErrorCodes.UNAVAILABLE,
            "model catalog is still loading; retry in a few seconds",
          ),
        };
      }
      const resolved = resolveSessionPatchModelSelection({
        cfg,
        agentId: sessionAgentId,
        catalog,
        raw: trimmed,
        defaultProvider:
          (statusModelPatch && next.providerOverride?.trim()) || selectionDefault?.provider,
        defaultModel: selectionDefault?.model,
        subagentModelHint,
        preparedModelSelection: params.preparedModelSelection,
        literalModel: modelPreparation.literalModel,
      });
      if (!resolved.ok) {
        return invalid(resolved.error);
      }
      selection = resolved;
      selection.isDefault = shouldClearSessionModelPin(selection, next, {
        cfg,
        agentId: sessionAgentId,
        sessionKey: storeKey,
      });
    }
    if (selection) {
      const prepared = prepareSessionPatchModelSelection({
        cfg,
        agentId: sessionAgentId,
        selection,
        resetToDefault: raw === null,
        operatorAuthority: params.operatorAuthority,
      });
      if (!prepared.ok) {
        return prepared;
      }
      selection = prepared.selection;
      validateModelSelection = params.operatorAuthority ? prepared.validate : undefined;
      if (raw === null) {
        resolvedDefault = selection;
      }
      if (
        typeof patch.agentRuntime === "string" &&
        (selection.profile ? splitTrailingAuthProfile(raw ?? "").model : raw?.trim()) !==
          `${selection.provider}/${selection.model}`
      ) {
        return invalid("agentRuntime requires an explicit provider/model selection using full IDs");
      }
      const runtime = resolveModelRuntimeDirective({
        cfg,
        provider: selection.provider,
        previousProvider: previousModel?.provider,
        model: selection.model,
        previousModel: previousModel?.model,
        rawRuntime: patch.agentRuntime ?? undefined,
        sessionEntry: next,
      });
      if (runtime.kind === "invalid") {
        return invalid(runtime.errorText);
      }
      if (
        typeof patch.agentRuntime === "string" &&
        (runtime.kind !== "set" || runtime.runtime !== patch.agentRuntime)
      ) {
        return invalid("Use a full agentRuntime ID, or null to follow configured routing");
      }
      applyModelRuntimeDirective(next, runtime);
      if (selection.profile && isUserModelAuthProfileId(selection.profile)) {
        if (params.personalModelSelection?.authProfileId !== selection.profile) {
          return {
            ok: false,
            error: errorShape(
              ErrorCodes.FORBIDDEN,
              "Choose your personal account from an identified Gateway connection.",
            ),
          };
        }
        params.personalModelSelection.assertCurrent();
      }
      const harnessSelection = {
        provider: selection.provider,
        modelId: selection.model,
        runtime:
          params.preparedAgentRuntime ??
          resolveEffectiveAgentRuntime({
            cfg,
            provider: selection.provider,
            modelId: selection.model,
            agentId: sessionAgentId,
            sessionKey: storeKey,
            sessionEntry: next,
            mode: "execution",
          }),
        agentId: sessionAgentId,
      };
      if (
        !acpMeta &&
        requiresAgentHarnessPluginSelection(harnessSelection, cfg) &&
        resolveAgentHarnessOwnerPluginIds({
          ...harnessSelection,
          config: cfg,
          workspaceDir: resolveAgentWorkspaceDir(cfg, sessionAgentId),
        }).length === 0
      ) {
        return invalid(
          `Model ${selection.provider}/${selection.model} requires agent harness "${harnessSelection.runtime}", but no enabled plugin provides it. Install and enable its plugin, restart the Gateway, then select the model again.`,
        );
      }
      applyModelOverrideWithAuthProfileCompatibility({
        cfg,
        agentDir: resolveAgentDir(cfg, sessionAgentId),
        entry: next,
        currentProvider:
          next.providerOverride ?? next.modelProvider ?? getResolvedDefault()?.provider,
        selection,
        explicitDefaultSelection: selection.isDefault,
        profileOverride: selection.profile,
        recordedProvider: modelPreparation.recordedProvider,
        markLiveSwitchPending: statusModelPatch || raw !== null,
      });
      if (raw === null && !statusModelPatch) {
        delete next.liveModelSwitchPending;
      }
    }
    if (
      raw !== undefined &&
      patch.fastMode === undefined &&
      speedModel &&
      !sameModelRoute(speedModel, selection)
    ) {
      delete next.fastMode;
    }
    if (agentModelFallback) {
      next.modelFallback = agentModelFallback;
    }
  }

  if (typeof rawThinking === "string") {
    const effectiveProvider =
      inheritedModel?.provider ?? next.providerOverride ?? getResolvedDefault()?.provider;
    const effectiveModel =
      inheritedModel?.model ?? next.modelOverride ?? getResolvedDefault()?.model;
    if (!effectiveProvider || !effectiveModel) {
      return invalid(NO_MODEL_CONFIGURED_MESSAGE);
    }
    let profile = yield* loadThinkingProfileForPatch(effectiveProvider, effectiveModel, next);
    const supportsLevel = () => profile.levels.some(({ id }) => id === next.thinkingLevel);
    if (!supportsLevel()) {
      const fallback = thinkingFallback(effectiveProvider, effectiveModel);
      if (fallback) {
        profile = yield* loadThinkingProfileForPatch(fallback.provider, fallback.model, next);
      }
      if (!fallback || !supportsLevel()) {
        return invalid(
          `thinkingLevel "${next.thinkingLevel}" is not supported for ${fallback?.provider ?? effectiveProvider}/${fallback?.model ?? effectiveModel} (use ${profile.levels.map(({ label }) => label).join("|")})`,
        );
      }
    }
  }

  const contextWindowPatch = yield* applySessionContextWindowPatch({
    resolveDefaultModel: getResolvedDefault,
    modelSelection: inheritedModel,
    loadModelCatalog: loadPreparedModelCatalogForPatch,
    runtimeId: resolveThinkingRuntime,
    routeVariants: () => loadedModelCatalog?.routeVariants,
    next,
    patch,
  });
  if (!contextWindowPatch.ok) {
    return invalid(contextWindowPatch.error);
  }

  if (!("model" in patch)) {
    realignModelFallbackPreferences(next, Object.keys(patch));
  }

  const deliveryPreferenceError =
    applyNormalizedPreference(
      "sendPolicy",
      normalizeSendPolicy,
      'invalid sendPolicy (use "allow"|"deny")',
    ) ??
    applyNormalizedPreference(
      "groupActivation",
      normalizeGroupActivation,
      'invalid groupActivation (use "mention"|"always")',
    );
  if (deliveryPreferenceError) {
    return invalid(deliveryPreferenceError);
  }

  if ("agentRuntime" in patch && existing?.agentRuntimeOverride !== next.agentRuntimeOverride) {
    delete next.contextTokens;
    delete next.contextTokensSource;
    delete next.contextBudgetStatus;
    delete next.promptCacheExpiresAt;
    next.liveModelSwitchPending = true;
  }

  if (!existing?.sessionId) {
    delete next.liveModelSwitchPending;
  }

  if (
    params.operatorAuthority &&
    (patch.cyberAccessProgram !== undefined || "model" in patch || "agentRuntime" in patch)
  ) {
    validateModelSelection = createSessionAccessProgramValidation({
      operatorAuthority: params.operatorAuthority,
      entry: next,
      accessContext:
        "model" in patch && patch.cyberAccessProgram === undefined ? "model-change" : undefined,
      validateModelSelection,
    });
    const error = validateModelSelection();
    if (error) {
      return { ok: false, error };
    }
  }
  const stickyTarget =
    params.patchModelTarget &&
    params.patchModelTarget !== "session" &&
    !isSessionOnlyModelPatch(patch, next)
      ? params.patchModelTarget
      : undefined;
  if (stickyTarget && modelPreparation.literalModel) {
    return invalid(
      "This model ID contains @ and cannot be saved as a default. Use modelSelectionScope: session to select it for this session only.",
    );
  }
  return {
    ok: true,
    entry: next,
    stickyTarget,
    ...(validateModelSelection ? { validateModelSelection } : {}),
  };
}
