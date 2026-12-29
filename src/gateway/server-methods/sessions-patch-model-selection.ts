import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { AgentRuntimeRestrictionErrorDetails } from "../../../packages/gateway-protocol/src/agent-runtime-restriction-error-details.js";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  type SessionsPatchParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  assertOperatorAccessProgramAllowed,
  assertOperatorModelAllowed,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { resolveSessionRuntimeExecutionMetadata } from "../../agents/cli-runtime-execution.js";
import { DEFAULT_PROVIDER } from "../../agents/defaults.js";
import {
  resolveAgentHarnessSessionExecutionRestriction,
  type AgentHarnessExecutionMetadata,
} from "../../agents/harness/execution-environment.js";
import { getRegisteredAgentHarness } from "../../agents/harness/registry.js";
import type { AgentHarnessImplementation } from "../../agents/harness/types.js";
import { findModelInCatalog } from "../../agents/model-catalog-lookup.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import {
  getModelRefStatus,
  NO_MODEL_CONFIGURED_MESSAGE,
  normalizeProviderId,
  resolveAllowedModelRef,
  resolveDefaultModelForAgent,
  type ModelRef,
} from "../../agents/model-selection.js";
import { createModelVisibilityPolicy } from "../../agents/model-visibility-policy.js";
import { resolveAgentHarnessOperatorPolicyError } from "../../agents/operator-access-program.js";
import { resolveOperatorModelDefault } from "../../agents/operator-model-policy.js";
import { resolveSessionModelRef } from "../../agents/session-model-ref.js";
import { persistStickyModelSelectionBestEffort } from "../../agents/sticky-model-selection.js";
import { prepareSessionCapabilityRead } from "../../agents/subagents/spawn/subagent-session-store.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { applyModelRuntimeDirective } from "../../auto-reply/reply/directive-handling.model-runtime.js";
import { prepareModelSelectionRuntime } from "../../auto-reply/reply/model-runtime-normalization.js";
import { refreshQueuedFollowupSession } from "../../auto-reply/reply/queue.js";
import { hasRememberedNativeRuntimeConsent } from "../../config/native-runtime-consent.js";
import { assertRequiredWorkerSelection } from "../../config/required-worker-profile.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { SessionTarget } from "../../sessions/session-controller.target.js";
import { isSessionStatusModelPatchOrigin } from "../session-model-patch-origin.js";
import { SessionMutationAuthorizationChangedError } from "../session-sharing.js";
import {
  resolveEffectiveSessionModelRef,
  resolvePatchedSessionModelRef,
} from "../session-utils-model-selection.js";
import type { SessionWorkerPlacementContext } from "../worker-environments/session-placement-lifecycle.js";
import { resolveGatewayModelSelectionPolicy } from "./session-model-selection-policy.js";
import { prepareSessionWorkerPlacementPatchValidation } from "./sessions-shared.js";

export function createSessionAccessProgramValidation(params: {
  operatorAuthority: AdmittedRunOperatorAuthority | undefined;
  entry: SessionEntry;
  accessContext?: "model-change";
  validateModelSelection?: () => ErrorShape | undefined;
}): () => ErrorShape | undefined {
  return () => {
    const modelError = params.validateModelSelection?.();
    if (modelError) {
      return modelError;
    }
    try {
      assertOperatorAccessProgramAllowed(
        params.operatorAuthority,
        params.entry.cyberAccessProgram,
        params.accessContext,
      );
      return undefined;
    } catch (error) {
      return errorShape(ErrorCodes.FORBIDDEN, formatErrorMessage(error));
    }
  };
}

export function persistSessionPatchModelSelection(params: {
  callerScopes: readonly string[];
  cfg: OpenClawConfig;
  entry: SessionEntry;
  patch: SessionsPatchParams;
  sessionKey: string;
  targetAgentId: string;
}): void {
  if (
    isSessionStatusModelPatchOrigin() ||
    typeof params.patch.model !== "string" ||
    params.patch.sandboxMode !== undefined ||
    params.patch.nativeRuntimeConsent !== undefined ||
    params.entry.nativeRuntimeConsent !== undefined
  ) {
    return;
  }
  const policy = resolveGatewayModelSelectionPolicy({
    callerScopes: params.callerScopes,
    cfg: params.cfg,
  });
  if (policy.target === "session") {
    return;
  }
  const agentId = resolveSessionAgentId({
    config: params.cfg,
    sessionKey: params.sessionKey,
    agentId: params.targetAgentId,
  });
  const resolved = resolveSessionModelRef(params.cfg, params.entry, agentId);
  if (!resolved) {
    return;
  }
  persistStickyModelSelectionBestEffort({
    agentId,
    model: `${resolved.provider}/${resolved.model}`,
    target: policy.target === "agent" ? "agent" : "defaults",
  });
}

export function refreshSessionPatchQueuedSelection(params: {
  operatorPolicy?: AdmittedRunOperatorAuthority["modelPolicy"];
  cfg: OpenClawConfig;
  entry: SessionEntry;
  directClient?: boolean;
  patch: SessionsPatchParams;
  target: SessionTarget;
  agentId: string;
  catalog?: ModelCatalogEntry[];
}): void {
  const modelSelectionChanged = "agentRuntime" in params.patch || params.patch.model !== undefined;
  const thinkingChanged = modelSelectionChanged || params.patch.thinkingLevel !== undefined;
  if (!thinkingChanged && params.patch.cyberAccessProgram === undefined) {
    return;
  }
  const { cfg, entry, target, agentId, operatorPolicy } = params;
  const { sessionKey } = target;
  const model = resolvePatchedSessionModelRef(cfg, entry, agentId, sessionKey, operatorPolicy);
  if (!model) {
    return;
  }
  refreshQueuedFollowupSession({
    target,
    ...(modelSelectionChanged
      ? {
          explicitModelSelection: params.directClient,
          nextProvider: model.provider,
          nextModel: model.model,
          nextRouteResolution: entry.modelOverrideRouteResolution,
          nextModelOverrideSource:
            entry.modelOverrideSource === "default" ? undefined : entry.modelOverrideSource,
          nextAuthProfileId: entry.authProfileOverride,
          nextAuthProfileIdSource: resolveCollapsedSessionAuthPinSource(entry),
        }
      : {}),
    ...(params.patch.cyberAccessProgram !== undefined
      ? { nextCyberAccessProgram: entry.cyberAccessProgram ?? null }
      : {}),
    nextThinking: thinkingChanged
      ? {
          level: entry.thinkingLevel,
          catalog: params.catalog,
          agentRuntime: resolveEffectiveAgentRuntime({
            cfg,
            provider: model.provider,
            modelId: model.model,
            agentId,
            sessionKey,
            sessionEntry: entry,
          }),
        }
      : undefined,
  });
}

export function resolveSessionPatchModelSelection(params: {
  cfg: OpenClawConfig;
  agentId: string;
  catalog: ModelCatalogEntry[];
  raw: string;
  defaultProvider?: string;
  defaultModel: string | undefined;
  subagentModelHint?: string;
  preparedModelSelection?: ModelRef;
}):
  | { ok: true; provider: string; model: string; profile?: string; isDefault: boolean }
  | { ok: false; error: string } {
  const { cfg, agentId } = params;
  const defaultProvider = params.defaultProvider ?? DEFAULT_PROVIDER;
  const raw = params.raw.trim();
  const requested = raw.includes("@") ? parseProviderModelRef(raw) : null;
  // The picker sends full catalog IDs. Only an exact match owns the @ as part of the ID.
  const literal =
    requested &&
    findModelInCatalog(params.catalog, requested.provider, requested.model)?.id === requested.model
      ? requested
      : undefined;
  const { model: modelWithoutProfile, profile } = literal
    ? { model: raw, profile: undefined }
    : splitTrailingAuthProfile(raw);
  const configuredDefault = resolveDefaultModelForAgent({ cfg, agentId });
  const isDefault = (ref: ModelRef) =>
    ref.provider === configuredDefault?.provider && ref.model === configuredDefault.model;
  const policy = {
    cfg,
    agentId,
    catalog: params.catalog,
    defaultProvider,
    defaultModel:
      params.subagentModelHint ??
      (params.defaultModel && { provider: defaultProvider, model: params.defaultModel }),
  };
  const ref = params.preparedModelSelection ?? literal;
  if (ref) {
    if (modelWithoutProfile !== `${ref.provider}/${ref.model}`) {
      return { ok: false, error: "Resolved spawn model does not match the requested model." };
    }
    const status = getModelRefStatus({
      ...policy,
      ref,
    });
    return status.allowed
      ? { ok: true, ...ref, ...(profile ? { profile } : {}), isDefault: isDefault(ref) }
      : { ok: false, error: `model not allowed: ${status.key}` };
  }
  const resolved = resolveAllowedModelRef({
    ...policy,
    raw: modelWithoutProfile,
  });
  if ("error" in resolved) {
    return { ok: false, error: resolved.error };
  }
  return {
    ok: true,
    provider: resolved.ref.provider,
    model: resolved.ref.model,
    ...(profile ? { profile } : {}),
    isDefault: isDefault(resolved.ref),
  };
}

export function prepareSessionPatchModelSelection(params: {
  cfg: OpenClawConfig;
  agentId: string;
  selection: ModelRef & { profile?: string; isDefault: boolean };
  resetToDefault: boolean;
  operatorAuthority?: AdmittedRunOperatorAuthority;
}):
  | { ok: true; selection: typeof params.selection; validate: () => ErrorShape | undefined }
  | { ok: false; error: ErrorShape } {
  const selected =
    params.resetToDefault && params.operatorAuthority?.modelPolicy
      ? resolveOperatorModelDefault({
          cfg: params.cfg,
          agentId: params.agentId,
          policy: params.operatorAuthority.modelPolicy,
          model: params.selection,
          allows: createModelVisibilityPolicy({
            cfg: params.cfg,
            agentId: params.agentId,
            catalog: [],
            defaultProvider: params.selection.provider,
            defaultModel: params.selection,
          }).allows,
        })
      : params.selection;
  const validate = () => {
    try {
      assertOperatorModelAllowed(params.operatorAuthority, selected);
      return undefined;
    } catch (error) {
      return error instanceof SessionMutationAuthorizationChangedError
        ? error.error
        : errorShape(ErrorCodes.FORBIDDEN, formatErrorMessage(error));
    }
  };
  const error = validate();
  if (error || !selected) {
    return {
      ok: false,
      error:
        error ??
        errorShape(ErrorCodes.FORBIDDEN, "No model is available for this operator role and agent."),
    };
  }
  return { ok: true, selection: { ...params.selection, ...selected }, validate };
}

export function resolveSessionNativeRuntimeRestriction(params: {
  operation: "fork" | "selection" | "send";
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  entry: Parameters<typeof resolveAgentHarnessSessionExecutionRestriction>[0]["entry"];
  preparedSessionCapabilityEntry?: Parameters<
    typeof resolveAgentHarnessSessionExecutionRestriction
  >[0]["preparedSessionCapabilityEntry"];
  persistedEntry: SessionEntry | undefined;
  harness: AgentHarnessExecutionMetadata;
  provider?: string;
  modelId?: string;
  callerCanConsent: boolean;
}): ErrorShape | undefined {
  const { harness } = params;
  const restriction = resolveAgentHarnessSessionExecutionRestriction(params);
  if (!restriction) {
    return undefined;
  }
  const optional =
    restriction.reason !== "sandbox-required" && restriction.reason !== "remote-execution";
  const persisted = params.persistedEntry;
  if (params.operation === "selection" && !persisted && optional) {
    return undefined;
  }
  const canRecover = params.callerCanConsent && optional && persisted;
  const details: AgentRuntimeRestrictionErrorDetails = {
    code: "AGENT_RUNTIME_RESTRICTED",
    runtimeId: harness.id,
    runtimeLabel: harness.label,
    reason: restriction.reason,
    ...(canRecover
      ? {
          recovery: {
            action: "use-native-permissions" as const,
            sessionId: persisted.sessionId,
            ...(persisted.lifecycleRevision
              ? { lifecycleRevision: persisted.lifecycleRevision }
              : {}),
            expectedPermissionMode: persisted.permissionMode ?? null,
            expectedSandboxMode: persisted.sandboxMode ?? null,
            expectedNativeRuntimeConsent: persisted.nativeRuntimeConsent ?? null,
          },
        }
      : {}),
  };
  return errorShape(ErrorCodes.INVALID_REQUEST, restriction.message, { details });
}

export async function prepareSessionPatchRuntimeSelection(params: {
  cfg: OpenClawConfig;
  agentId: string;
  patch: SessionsPatchParams;
  entry: SessionEntry;
  placement?: { context: SessionWorkerPlacementContext; sessionKey: string };
  catalog?: readonly ModelCatalogEntry[];
  callerCanConsent?: boolean;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  validateInheritedRuntime?: boolean;
  expectedEntry?: SessionEntry;
  hydrateThinkingCatalog?: boolean;
  prepareNativeCatalog?: <T>(operation: () => Promise<T>) => Promise<T>;
  validateModelSelection?: () => ErrorShape | undefined;
}): Promise<
  | { ok: true; validate?: () => ErrorShape | undefined; release?: () => void }
  | { ok: false; error: ErrorShape }
> {
  const invalid = (message: string) => ({
    ok: false as const,
    error: errorShape(ErrorCodes.INVALID_REQUEST, message),
  });
  try {
    assertRequiredWorkerSelection(params.cfg, params.patch);
  } catch (error) {
    return invalid(formatErrorMessage(error));
  }
  let validateRuntime: (() => string | undefined) | undefined;
  let selectedHarness: AgentHarnessImplementation | undefined;
  let readSelectedHarness = () => selectedHarness;
  let validateEnvironment: (() => ErrorShape | undefined) | undefined;
  let releaseEnvironment: (() => void) | undefined;
  const grantingConsent = typeof params.patch.nativeRuntimeConsent === "string";
  const preparesRuntimeSelection =
    typeof params.patch.agentRuntime === "string" ||
    typeof params.patch.model === "string" ||
    grantingConsent;
  const modelError = params.validateModelSelection?.();
  if (modelError) {
    return { ok: false, error: modelError };
  }
  const model = resolveSessionModelRef(params.cfg, params.entry, params.agentId);
  if (!model && preparesRuntimeSelection) {
    return invalid(NO_MODEL_CONFIGURED_MESSAGE);
  }
  if (
    model &&
    (preparesRuntimeSelection ||
      params.patch.agentRuntime === null ||
      params.patch.model === null ||
      params.validateInheritedRuntime)
  ) {
    const previousModel = params.expectedEntry
      ? resolveEffectiveSessionModelRef({
          cfg: params.cfg,
          agentId: params.agentId,
          entry: params.expectedEntry,
          sessionKey: params.placement?.sessionKey ?? params.patch.key,
        })
      : undefined;
    const requestedProfile =
      typeof params.patch.model === "string" &&
      params.patch.model.trim() !== `${model.provider}/${model.model}`
        ? splitTrailingAuthProfile(params.patch.model).profile
        : undefined;
    const preservesRuntimeSelection =
      params.patch.agentRuntime === undefined &&
      !grantingConsent &&
      requestedProfile !== undefined &&
      previousModel?.provider === model.provider &&
      previousModel.model === model.model &&
      params.expectedEntry?.authProfileOverride === params.entry.authProfileOverride;
    if (!preparesRuntimeSelection || preservesRuntimeSelection) {
      readSelectedHarness = () =>
        getRegisteredAgentHarness(
          resolveEffectiveAgentRuntime({
            cfg: params.cfg,
            agentId: params.agentId,
            provider: model.provider,
            modelId: model.model,
            sessionEntry: params.entry,
            mode: "execution",
          }),
        )?.harness;
    } else {
      const choice = await prepareModelSelectionRuntime({
        cfg: params.cfg,
        agentId: params.agentId,
        workspaceDir: params.entry.spawnedWorkspaceDir,
        ...model,
        previousProvider: previousModel?.provider,
        previousModel: previousModel?.model,
        catalog: params.catalog ?? [],
        hydrateThinkingCatalog: params.hydrateThinkingCatalog,
        prepareNativeCatalog: params.prepareNativeCatalog,
        rawRuntime:
          typeof params.patch.agentRuntime === "string" ? params.patch.agentRuntime : undefined,
        sessionEntry: {
          ...params.entry,
          authProfileOverrideSource: resolveCollapsedSessionAuthPinSource(params.entry),
        },
      });
      if (choice.status === "rejected") {
        return choice.retryable
          ? {
              ok: false,
              error: errorShape(ErrorCodes.UNAVAILABLE, choice.message, { retryable: true }),
            }
          : invalid(choice.message);
      }
      selectedHarness = choice.harness;
      const policyError = resolveAgentHarnessOperatorPolicyError(
        selectedHarness,
        params.operatorAuthority,
      );
      if (policyError) {
        return invalid(policyError);
      }
      applyModelRuntimeDirective(params.entry, choice.runtime);
      if (
        params.patch.agentRuntime === undefined &&
        params.patch.nativeRuntimeConsent === undefined &&
        params.expectedEntry?.agentRuntimeOverrideSource !== "user" &&
        params.expectedEntry?.nativeRuntimeConsent !== undefined &&
        params.entry.nativeRuntimeConsent === undefined &&
        previousModel &&
        normalizeProviderId(previousModel.provider) === normalizeProviderId(model.provider) &&
        params.entry.agentRuntimeOverride === params.expectedEntry.agentRuntimeOverride &&
        params.entry.agentRuntimeOverride === params.expectedEntry.nativeRuntimeConsent
      ) {
        params.entry.nativeRuntimeConsent = params.expectedEntry.nativeRuntimeConsent;
      }
      validateRuntime = choice.validateRuntimeSelection;
      if (
        choice.runtime.kind === "set" &&
        choice.runtime.runtime !== "openclaw" &&
        params.callerCanConsent === true &&
        hasRememberedNativeRuntimeConsent(params.cfg, params.agentId, choice.runtime.runtime)
      ) {
        params.entry.permissionMode = "full";
        params.entry.sandboxMode = "off";
      }
      if (grantingConsent) {
        const harness =
          choice.harness ??
          resolveSessionRuntimeExecutionMetadata({
            cfg: params.cfg,
            agentId: params.agentId,
            sessionKey: params.placement?.sessionKey ?? params.patch.key,
            provider: model.provider,
            modelId: model.model,
            sessionEntry: params.entry,
          });
        if (
          !harness ||
          harness.executionEnvironment !== "host-only" ||
          harness.id !== params.patch.nativeRuntimeConsent
        ) {
          return invalid("Native runtime consent does not match the selected external runtime.");
        }
        params.entry.nativeRuntimeConsent = harness.id;
      }
    }
    const harness =
      selectedHarness ??
      resolveSessionRuntimeExecutionMetadata({
        cfg: params.cfg,
        agentId: params.agentId,
        sessionKey: params.placement?.sessionKey ?? params.patch.key,
        provider: model.provider,
        modelId: model.model,
        sessionEntry: params.entry,
      });
    if (harness) {
      const environment = await prepareSessionCapabilityRead(() =>
        resolveSessionNativeRuntimeRestriction({
          operation: "selection",
          cfg: params.cfg,
          agentId: params.agentId,
          sessionKey: params.placement?.sessionKey ?? params.patch.key,
          entry: params.entry,
          persistedEntry: params.expectedEntry,
          harness,
          provider: model.provider,
          modelId: model.model,
          callerCanConsent: params.callerCanConsent === true,
        }),
      );
      validateEnvironment = environment.read;
      releaseEnvironment = environment.release;
    }
  }
  const placementParams = params.placement && {
    cfg: params.cfg,
    agentId: params.agentId,
    context: params.placement.context,
    entry: params.entry,
    previousEntry: params.expectedEntry,
    key: params.patch.key,
    sessionKey: params.placement.sessionKey,
    patch: params.patch,
    validateModelRuntime: true,
  };
  let placementValidation:
    | Awaited<ReturnType<typeof prepareSessionWorkerPlacementPatchValidation>>
    | undefined;
  const release = () => {
    releaseEnvironment?.();
    placementValidation?.release();
  };
  const validate = () => {
    try {
      assertRequiredWorkerSelection(params.cfg, {
        agentRuntime: params.entry.agentRuntimeOverride,
        execNode: params.entry.execNode,
      });
    } catch (error) {
      return errorShape(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error));
    }
    const policyError = params.validateModelSelection?.() || validateEnvironment?.();
    if (policyError) {
      return policyError;
    }
    const message =
      resolveAgentHarnessOperatorPolicyError(readSelectedHarness(), params.operatorAuthority) ??
      validateRuntime?.() ??
      placementValidation?.validate();
    return message ? errorShape(ErrorCodes.INVALID_REQUEST, message) : undefined;
  };
  try {
    placementValidation = placementParams
      ? await prepareSessionWorkerPlacementPatchValidation(placementParams)
      : undefined;
    const error = validate();
    if (error) {
      release();
      return { ok: false, error };
    }
    return {
      ok: true,
      ...(params.validateModelSelection ||
      params.validateInheritedRuntime ||
      params.patch.agentRuntime !== undefined ||
      params.patch.model !== undefined ||
      grantingConsent
        ? { validate }
        : {}),
      ...(releaseEnvironment || placementValidation ? { release } : {}),
    };
  } catch (error) {
    release();
    throw error;
  }
}
