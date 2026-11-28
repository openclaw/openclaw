import { randomUUID } from "node:crypto";
import { parseBoolean } from "@openclaw/normalization-core/boolean-coercion";
import {
  asOptionalObjectRecord,
  readStringField,
} from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveAgentDir, tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope.js";
import {
  AuthProfileAuthorizationError,
  type AuthProfileAuthorization,
} from "../../agents/auth-profiles/authorization-contract.js";
import { captureAuthProfileAuthorization } from "../../agents/auth-profiles/authorization.js";
import { resolveCliRuntimeExecutionProvider } from "../../agents/model-runtime-aliases.js";
import { captureScheduledOperatorSource } from "../../agents/operator-run-recovery-source.js";
import { resolveSessionModelRef } from "../../agents/session-model-ref.js";
import { resolveSimpleCompletionSelectionForAgent } from "../../agents/simple-completion-selection.js";
import { resolveCanonicalMainSessionKey } from "../../config/sessions/main-session-key.js";
import { attributeDelegatedSessionCreator } from "../../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  resolveCronJobEffectiveAgentId,
  tryResolveCronJobEffectiveAgentId,
} from "../../cron/agent-id.js";
import {
  assertValidCronAnnounceDelivery,
  assertValidCronFailureAlert,
} from "../../cron/delivery-channel-validation.js";
import { resolveCronDeliveryDefaultsScope } from "../../cron/delivery-defaults.js";
import { resolveCronDeliveryPlan } from "../../cron/delivery-plan.js";
import { assertCronDeliveryInputNonBlankFields } from "../../cron/delivery-target-validation.js";
import {
  acquireCronInferenceAuthorization,
  captureCronInferenceBinding,
} from "../../cron/inference-binding.runtime.js";
import {
  requiresExternalCronDelivery,
  resolveDeliveryTarget,
} from "../../cron/isolated-agent/delivery-target.js";
import { resolveCarriedCronModelSelection } from "../../cron/isolated-agent/session-carried-model.js";
import { resolveCronAgentSessionKey } from "../../cron/isolated-agent/session-key.js";
import { normalizeCronJobCreate, normalizeCronJobPatch } from "../../cron/normalize.js";
import { resolveFailureAlert } from "../../cron/service/failure-alerts.js";
import { applyJobPatch } from "../../cron/service/jobs.js";
import {
  isCronOperatorSourceParent,
  resolveCronDeliverySessionKey,
  resolveCronSessionTargetSessionKey,
} from "../../cron/session-target.js";
import { cronJobUsesToolRuntime } from "../../cron/tools-allow.js";
import type { CronJob, CronJobCreate, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import { resolveTargetPrefixedChannel } from "../../infra/outbound/channel-target-prefix.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { resolveHookExternalContentSource } from "../../security/external-content-source.js";
import {
  AGENT_HARNESS_SESSION_ID_LOCKED_MESSAGE,
  AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE,
  isAgentHarnessSessionKey,
} from "../../sessions/agent-harness-session-key.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { isUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import { readGatewayDeviceSourceAuthority } from "../device-revocation.js";
import type { UserModelAccountSelection } from "../model-account-authority.js";
import { captureGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { resolveOperatorSessionCreation } from "../session-creation-provenance.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import type { CronCallerScope } from "./cron-caller-scope.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { preparePersonalModelAccountSelection } from "./users-model-account-access.js";

type InferenceCaller = Pick<
  GatewayRequestHandlerOptions,
  "client" | "context" | "signal" | "hasCurrentClientAuthority"
> & {
  /** Native workflows may retain their authenticated requester without a creating conversation. */
  captureIndependentOperatorSource?: true;
};

/**
 * The entry a job's cron session takes its runtime override from: the target row of a
 * `session:` job, or what a `current` job carries from its creating conversation.
 */
async function loadCronRuntimeSessionEntry(params: {
  cfg: OpenClawConfig;
  job: Pick<CronJob, "sessionTarget" | "sessionKey">;
  agentId?: string;
  executionEntry?: SessionEntry;
  loaded?: { key: string; entry?: SessionEntry };
}): Promise<Partial<SessionEntry> | undefined> {
  if (params.executionEntry) {
    return params.executionEntry;
  }
  const sourceKey =
    params.job.sessionTarget === "current" ? params.job.sessionKey?.trim() : undefined;
  if (!sourceKey) {
    return undefined;
  }
  const source =
    params.loaded?.key === sourceKey
      ? params.loaded.entry
      : (
          await loadGatewaySessionEntryReadOnlyInWorker({
            cfg: params.cfg,
            key: sourceKey,
            agentId: params.agentId,
          })
        )?.entry;
  return source ? resolveCarriedCronModelSelection(source) : undefined;
}

async function captureCronInferenceForCaller(
  params: Parameters<typeof captureCronInferenceBinding>[0],
  caller: InferenceCaller,
  creatorProfileId?: string,
) {
  let selection: UserModelAccountSelection | undefined;
  let authority: AuthProfileAuthorization | undefined;
  const inferenceBinding = await captureCronInferenceBinding({
    ...params,
    retainAuthorization: (captured) => {
      authority = captured;
    },
    authorizeProfile: async (profileId, inherited) => {
      // Trusted creator selections already carry their owner's permission. New
      // personal selections require the same live human authority as chat.
      if (isUserModelAuthProfileId(profileId) && !(inherited && profileId === creatorProfileId)) {
        selection = await preparePersonalModelAccountSelection(caller, profileId);
        return selection.assertCurrent;
      }
      return undefined;
    },
  });
  return {
    inferenceBinding,
    assertInferenceSelectionCurrent: () => {
      selection?.assertCurrent();
      authority?.assertCurrent();
    },
    disposeInferenceAuthorization: () => authority?.dispose(),
  };
}

export function requiresExplicitAgentRuntimeToolsAllow(params: {
  job: Pick<CronJob, "payload" | "trigger">;
  callerScope: CronCallerScope | undefined;
}): boolean {
  return (
    params.callerScope !== undefined &&
    !params.callerScope.manageAll &&
    cronJobUsesToolRuntime(params.job) &&
    params.job.payload.toolsAllow === undefined
  );
}

// Published clients send "deliver"; translate only the already-snapshotted request.
function normalizeCronRequestDeliveryMode(input: CronJobPatch | null): void {
  const delivery = input?.delivery;
  if (typeof delivery?.mode === "string" && delivery.mode.trim().toLowerCase() === "deliver") {
    delivery.mode = "announce";
  }
}

/** Validate authored fields before normalization can erase blank or invalid input. */
export function normalizeCronAddRequest(params: unknown): {
  candidate: unknown;
  enabledExplicit: boolean;
} {
  const rawParams = asOptionalObjectRecord(params);
  for (const key of ["declarationKey", "displayName"]) {
    const value = rawParams?.[key];
    if (typeof value === "string" && value.trim().length === 0) {
      throw new Error(`${key} must not be blank`);
    }
  }
  const hasEnabled = Boolean(rawParams && Object.hasOwn(rawParams, "enabled"));
  const parsedEnabled = hasEnabled ? parseBoolean(rawParams?.enabled) : undefined;
  if (hasEnabled && parsedEnabled === undefined) {
    throw new Error("enabled must be a boolean");
  }
  assertCronDeliveryInputNonBlankFields(rawParams?.delivery);
  const normalized = normalizeCronJobCreate(params, {
    sessionContext: { sessionKey: readStringField(rawParams, "sessionKey") },
  });
  normalizeCronRequestDeliveryMode(normalized);
  return {
    candidate: normalized ?? params,
    enabledExplicit: parsedEnabled !== undefined,
  };
}

export function normalizeCronUpdateRequest(params: unknown): {
  candidate: unknown;
  normalizedPatch: CronJobPatch | null;
} {
  const rawParams = asOptionalObjectRecord(params);
  const rawPatch = rawParams?.patch;
  const patchFields = asOptionalObjectRecord(rawPatch);
  const rawDisplayName = patchFields?.displayName;
  if (typeof rawDisplayName === "string" && rawDisplayName.trim().length === 0) {
    throw new Error("displayName must not be blank");
  }
  assertCronDeliveryInputNonBlankFields(patchFields?.delivery);
  const normalizedPatch = normalizeCronJobPatch(rawPatch);
  normalizeCronRequestDeliveryMode(normalizedPatch);
  return {
    candidate: normalizedPatch && rawParams ? { ...rawParams, patch: normalizedPatch } : params,
    normalizedPatch,
  };
}

export async function assertValidCronUpdatePatch(params: {
  cfg: OpenClawConfig;
  defaultAgentId?: string;
  currentJob: CronStoredJob;
  patch: CronJobPatch;
}) {
  // Apply the full patch so service-owned payload/session constraints are
  // checked before mutation; configured-channel checks stay delivery-scoped so
  // stale existing delivery does not block unrelated updates like disabling.
  const nextJob = structuredClone(params.currentJob);
  applyJobPatch(nextJob, params.patch, {
    defaultAgentId: params.defaultAgentId,
    cronConfig: params.cfg.cron,
  });
  if (
    "agentId" in params.patch ||
    "sessionTarget" in params.patch ||
    "sessionKey" in params.patch
  ) {
    await assertCronDoesNotTargetAgentHarness(nextJob, params.cfg);
  }
  // Clearing a concrete channel (channel: null) while keeping a bare announce `to`
  // intentionally falls back to "last" in multi-channel configs. Use the same
  // adjusted delivery for both the delivery check and the inherited-alert check so
  // an alert that inherits the route is judged identically to the delivery itself.
  const effectiveDelivery =
    params.patch.delivery?.channel === null &&
    nextJob.delivery &&
    (nextJob.delivery.mode ?? "announce") === "announce" &&
    nextJob.delivery.channel === undefined &&
    resolveTargetPrefixedChannel(nextJob.delivery.to) === undefined
      ? { ...nextJob.delivery, channel: "last" as const }
      : nextJob.delivery;
  if ("delivery" in params.patch) {
    await assertValidCronAnnounceDelivery({
      cfg: params.cfg,
      delivery: effectiveDelivery,
    });
  }
  // Compare the canonical before/after policy so route-changing edits are
  // validated without blocking threshold-only edits on legacy stored channels.
  const failureAlertPatch = params.patch.failureAlert;
  const failureAlertRoutingPatched =
    failureAlertPatch &&
    ("channel" in failureAlertPatch || "to" in failureAlertPatch || "mode" in failureAlertPatch);
  const alertDeps = {
    deps: { cronConfig: params.cfg.cron, defaultAgentId: params.defaultAgentId },
  };
  const currentAlert = resolveFailureAlert(alertDeps, params.currentJob);
  const nextAlert = resolveFailureAlert(alertDeps, { ...nextJob, delivery: effectiveDelivery });
  const alertNewlyEnabled = currentAlert === null && nextAlert !== null;
  const alertRouteChanged =
    currentAlert?.mode !== nextAlert?.mode ||
    currentAlert?.channel !== nextAlert?.channel ||
    currentAlert?.to !== nextAlert?.to ||
    currentAlert?.accountId !== nextAlert?.accountId ||
    currentAlert?.threadId !== nextAlert?.threadId;
  if (
    failureAlertRoutingPatched ||
    alertNewlyEnabled ||
    (alertRouteChanged && (params.patch.delivery !== undefined || failureAlertPatch === null))
  ) {
    await assertValidCronFailureAlert({
      cfg: params.cfg,
      failureAlert: nextJob.failureAlert,
      delivery: effectiveDelivery,
      owner: nextJob,
      defaultAgentId: params.defaultAgentId,
    });
  }
  return nextJob;
}

export async function assertCronDoesNotTargetAgentHarness(
  input: {
    agentId?: string | null;
    sessionTarget?: string | null;
    sessionKey?: string | null;
  },
  cfg: OpenClawConfig,
): Promise<void> {
  const targetSessionKey =
    resolveCronSessionTargetSessionKey(input.sessionTarget) ??
    (input.sessionTarget === "current" ? input.sessionKey?.trim() : undefined);
  if (!targetSessionKey) {
    return;
  }

  const loaded = await loadGatewaySessionEntryReadOnlyInWorker({
    cfg,
    key: targetSessionKey,
    agentId: input.agentId?.trim() || undefined,
  });
  const reservedKey =
    isAgentHarnessSessionKey(targetSessionKey) || isAgentHarnessSessionKey(loaded.canonicalKey);
  if (loaded.entry?.modelSelectionLocked === true) {
    // Detached cron execution is a generic model path and cannot preserve a
    // harness-owned runtime lock, even when the durable row uses an ordinary key.
    throw new Error(
      reservedKey
        ? AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE
        : AGENT_HARNESS_SESSION_ID_LOCKED_MESSAGE,
    );
  }
  if (!reservedKey || loaded.entry) {
    // `harness:*` was historically a valid public key. Preserve an existing
    // unlocked row while reserving missing keys for trusted harness creation.
    return;
  }

  // Cron's detached runner does not carry the owning harness lock. Harness
  // execution targets must enter through ordinary session dispatch instead.
  throw new Error(AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE);
}

/** Capture the account for a scheduled prompt at the definition mutation boundary. */
export async function captureCronPromptInference(
  job: CronJobCreate,
  cfg: OpenClawConfig,
  caller: InferenceCaller,
  context: {
    creatingSession?: SessionEntry;
    editingScope?: Pick<CronCallerScope, "sessionKey" | "agentId">;
    loaded?: { key: string; entry?: SessionEntry };
    creatorAgentId?: string;
  },
) {
  if (job.payload.kind !== "agentTurn") {
    return undefined;
  }
  const main = job.sessionTarget === "main";
  const agentId = resolveCronJobEffectiveAgentId(
    main ? { agentId: job.agentId } : { ...job, agentId: job.agentId ?? context.creatorAgentId },
    tryResolveAmbientOwnerAgentId(cfg),
  );
  const executionKey = main
    ? resolveCanonicalMainSessionKey({
        agentId,
        mainKey: cfg.session?.mainKey,
        sessionScope: cfg.session?.scope,
      })
    : resolveCronSessionTargetSessionKey(job.sessionTarget);
  const executionEntry = executionKey
    ? (await loadGatewaySessionEntryReadOnlyInWorker({ cfg, key: executionKey, agentId }))?.entry
    : undefined;
  if (main && executionEntry?.modelSelectionLocked) {
    return undefined;
  }
  const accountSession = main ? executionEntry : context.creatingSession;
  const editingScope = context.editingScope;
  const authorizingSession =
    accountSession?.authProfileOverride && editingScope?.sessionKey
      ? (
          await loadGatewaySessionEntryReadOnlyInWorker({
            cfg,
            key: editingScope.sessionKey,
            agentId: editingScope.agentId,
          })
        )?.entry
      : context.creatingSession;
  const hookKey = executionKey ?? "";
  return await captureCronInferenceForCaller(
    {
      cfg,
      agentId,
      model: job.payload.model,
      isGmailHook:
        (job.payload.externalContentSource ??
          resolveHookExternalContentSource(parseAgentSessionKey(hookKey)?.rest ?? hookKey)) ===
        "gmail",
      sessionEntry: accountSession,
      executionSessionEntry: executionEntry,
      runtimeSessionEntry: await loadCronRuntimeSessionEntry({
        cfg,
        job,
        agentId,
        executionEntry,
        loaded: context.loaded,
      }),
    },
    caller,
    authorizingSession?.authProfileOverride,
  );
}

export async function captureCronCreatorSession(
  job: CronJobCreate & Partial<Pick<CronStoredJob, "operatorSource" | "streamOperatorSource">>,
  callerScope: CronCallerScope | undefined,
  caller: InferenceCaller,
  cfg: OpenClawConfig,
  hasRuntimeAuthority = false,
) {
  const inheritedAuthority = caller.client?.internal?.operatorRunAuthority;
  const hasConversationResult =
    job.sessionTarget !== "main" &&
    (job.payload.kind === "agentTurn" ||
      job.payload.kind === "script" ||
      job.payload.kind === "command");
  const sessionKey =
    callerScope?.sessionKey ?? (hasConversationResult ? job.sessionKey : undefined);
  const agentId = callerScope?.agentId ?? job.agentId;
  const loaded = sessionKey
    ? await loadGatewaySessionEntryReadOnlyInWorker({ cfg, key: sessionKey, agentId })
    : undefined;
  const creatorSession = loaded?.entry;
  const sourceConversation =
    hasConversationResult && loaded && creatorSession?.sessionId
      ? {
          sessionKey: loaded.canonicalKey,
          sessionId: creatorSession.sessionId,
          lifecycleRevision: creatorSession.lifecycleRevision,
        }
      : undefined;
  // Operator-supplied sessions bind delivery only; agent callers inherit creator facts.
  const actor = callerScope
    ? creatorSession?.createdActor
    : resolveOperatorSessionCreation(caller.client).actor;
  const actorId = normalizeOptionalString(actor?.id);
  const legacyActor = actor ? { ...actor, ...(actorId ? { id: actorId } : {}) } : undefined;
  const createdActor = callerScope
    ? attributeDelegatedSessionCreator(
        legacyActor ??
          (callerScope.creatorProfileId ? { type: "agent", id: callerScope.agentId } : undefined),
        callerScope.creatorProfileId,
        callerScope.agentId,
      )
    : legacyActor;
  // A creator runtime grant owns its own inference identity. Never bind an ambient host profile.
  const inference = !hasRuntimeAuthority
    ? await captureCronPromptInference(job, cfg, caller, {
        creatingSession: callerScope ? creatorSession : undefined,
        loaded: sessionKey ? { key: sessionKey, entry: loaded?.entry } : undefined,
        creatorAgentId: agentId,
      })
    : undefined;
  const directControlUi =
    caller.client?.internal?.authenticatedControlUi === true &&
    !caller.client.internal.syntheticClient &&
    !caller.client.internal.agentRuntimeIdentity &&
    !caller.client.internal.agentToolCaller &&
    Boolean(caller.client.connId) &&
    readGatewayDeviceSourceAuthority(caller.hasCurrentClientAuthority) !== undefined;
  const independent = Boolean(
    directControlUi ||
    caller.captureIndependentOperatorSource ||
    inheritedAuthority?.openclawIdPrincipal ||
    caller.client?.internal?.openclawIdPrincipal ||
    job.operatorSource?.source.kind === "gateway" ||
    job.operatorSource?.source.snapshot.openclawIdPrincipal ||
    job.streamOperatorSource,
  );
  let captured: Awaited<ReturnType<typeof captureGatewayOperatorRunAuthority>>;
  try {
    if (!inheritedAuthority && independent) {
      if (!caller.hasCurrentClientAuthority) {
        throw new TypeError(
          "Current authenticated requester authority is required to reauthorize this automation.",
        );
      }
      captured = await captureGatewayOperatorRunAuthority({
        client: caller.client,
        context: caller.context,
        hasCurrentClientAuthority: caller.hasCurrentClientAuthority,
      });
    }
    const operatorAuthority = captured?.authority ?? inheritedAuthority;
    const parentLinked =
      callerScope &&
      loaded &&
      creatorSession &&
      isCronOperatorSourceParent(
        { sessionTarget: job.sessionTarget, sourceConversation },
        loaded.canonicalKey,
      );
    const legacyParent = parentLinked && caller.client?.internal?.agentRuntimeIdentity;
    const operatorSource =
      operatorAuthority &&
      operatorScopeSatisfied("operator.cron", operatorAuthority.scopes) &&
      (independent || (legacyParent && job.payload.kind === "agentTurn"))
        ? captureScheduledOperatorSource({
            authority: operatorAuthority,
            entry: creatorSession,
            agentId: independent
              ? (() => {
                  const selected = tryResolveCronJobEffectiveAgentId(
                    job,
                    caller.context.cron.getDefaultAgentId(),
                  );
                  if (!selected) {
                    throw new TypeError(
                      "The automation has no effective agent for its authenticated source.",
                    );
                  }
                  return selected;
                })()
              : (loaded?.agentId ??
                resolveCronJobEffectiveAgentId(
                  { ...job, agentId },
                  tryResolveAmbientOwnerAgentId(cfg),
                )),
            sessionKey: loaded?.canonicalKey,
            sourceRunId:
              caller.client?.internal?.agentRuntimeIdentity?.operationalRunInstance.runId ??
              randomUUID(),
            independent,
          })
        : undefined;
    if (independent && !operatorSource) {
      throw new TypeError(
        "This requester cannot retain the authenticated execution authority for the automation.",
      );
    }
    return {
      ...inference,
      ...(operatorSource ? { operatorSource } : {}),
      operatorSourceUnavailable: Boolean(
        parentLinked && operatorAuthority && job.payload.kind === "agentTurn" && !operatorSource,
      ),
      assertOperatorSourceCurrent: operatorSource ? operatorAuthority?.assertCurrent : undefined,
      disposeOperatorSource: captured?.release,
      ...(sourceConversation ? { sourceConversation } : {}),
      ...(createdActor ? { createdActor } : {}),
      ...(callerScope && creatorSession?.skillLibrarySelections
        ? { skillLibrarySelections: creatorSession.skillLibrarySelections }
        : {}),
    };
  } catch (error) {
    captured?.release();
    inference?.disposeInferenceAuthorization();
    throw error;
  }
}

/** Account edits replace ownership; a plain-model edit can release a deleted account onto a key. */
export async function captureCronUpdatedInferenceBinding(
  nextJob: CronStoredJob,
  patch: CronJobPatch,
  cfg: OpenClawConfig,
  caller: InferenceCaller,
) {
  const systemEventAccountEdit =
    nextJob.payload.kind === "systemEvent" &&
    patch.payload?.kind === "agentTurn" &&
    typeof patch.payload.model === "string";
  if (
    nextJob.runtimeAuthority !== undefined ||
    (nextJob.payload.kind !== "agentTurn" && !systemEventAccountEdit)
  ) {
    return undefined;
  }
  const model = patch.payload && "model" in patch.payload ? patch.payload.model : undefined;
  // The owner the job runs as. Cron's default is the ambient owner (configured system agent),
  // read from config because the lazy cron service has no default before it loads.
  const agentId = resolveCronJobEffectiveAgentId(nextJob, tryResolveAmbientOwnerAgentId(cfg));
  const selection = model
    ? resolveSimpleCompletionSelectionForAgent({ cfg, agentId, modelRef: model })
    : null;
  let recoverMissingAccount = false;
  if (
    model &&
    selection &&
    !selection.profileId &&
    nextJob.inferenceBinding &&
    !isUserModelAuthProfileId(nextJob.inferenceBinding.profileId) &&
    patch.agentId === undefined
  ) {
    try {
      const authority = await captureAuthProfileAuthorization({
        profileId: nextJob.inferenceBinding.profileId,
        cfg,
        agentDir: resolveAgentDir(cfg, agentId),
        assertCurrent() {},
      });
      authority.dispose();
    } catch (error) {
      if (
        !(error instanceof AuthProfileAuthorizationError) ||
        error.code !== "MCP_AUTHORIZATION_RETIRED"
      ) {
        throw error;
      }
      recoverMissingAccount = true;
    }
  }
  // Capture validates the execution route before authorizing a clear; an empty
  // capture alone must never release an existing stored account.
  const cliExecution = selection
    ? resolveCliRuntimeExecutionProvider({
        cfg,
        agentId,
        provider: selection.provider,
        modelId: selection.modelId,
        authProfileId: selection.profileId,
      })
    : undefined;
  if (!model || !selection || (!selection.profileId && !recoverMissingAccount)) {
    if (systemEventAccountEdit) {
      throw new TypeError("Select a stored account for the main session’s current model.");
    }
    if (patch.agentId !== undefined && nextJob.inferenceBinding) {
      // A move may keep the account only when the new agent sees the same credential owner.
      const authority = await acquireCronInferenceAuthorization({
        binding: nextJob.inferenceBinding,
        cfg,
        agentDir: resolveAgentDir(cfg, agentId),
      });
      return {
        inferenceBinding: undefined,
        assertInferenceSelectionCurrent: () => authority.assertCurrent(),
        disposeInferenceAuthorization: () => authority.dispose(),
      };
    }
    return undefined;
  }
  // An account edit keeps the runtime the job records; otherwise it resolves the way create does.
  const recordedRuntime =
    recoverMissingAccount && selection.provider !== nextJob.inferenceBinding?.provider
      ? undefined
      : nextJob.inferenceBinding?.runtime;
  const executionKey = systemEventAccountEdit
    ? "main"
    : resolveCronSessionTargetSessionKey(nextJob.sessionTarget);
  const executionEntry = executionKey
    ? (await loadGatewaySessionEntryReadOnlyInWorker({ cfg, key: executionKey, agentId }))?.entry
    : undefined;
  if (systemEventAccountEdit) {
    const sessionModel = resolveSessionModelRef(cfg, executionEntry, agentId);
    if (
      executionEntry?.modelSelectionLocked ||
      sessionModel?.provider !== selection.provider ||
      sessionModel.model !== selection.modelId
    ) {
      throw new TypeError(
        "A system event uses its main session’s model. Select an account for that model, not a different model or runtime.",
      );
    }
  }
  const runtimeSessionEntry = await loadCronRuntimeSessionEntry({
    cfg,
    job: nextJob,
    agentId,
    executionEntry,
  });
  const inference = await captureCronInferenceForCaller(
    {
      cfg,
      agentId,
      model,
      runtimeSessionEntry,
      recordedRuntime,
      recoverConfiguredKeyFrom: recoverMissingAccount
        ? nextJob.inferenceBinding?.profileId
        : undefined,
    },
    caller,
  );
  if (recoverMissingAccount) {
    if (inference.inferenceBinding === null) {
      return inference;
    }
    inference.disposeInferenceAuthorization();
    throw new Error(
      "Recover this automation with a model using a key in the environment or provider config, or select a stored account explicitly with model@profile.",
    );
  }
  if (
    systemEventAccountEdit &&
    (!inference.inferenceBinding || inference.inferenceBinding.profileId !== selection.profileId)
  ) {
    inference.disposeInferenceAuthorization();
    throw new TypeError("The selected stored account is unavailable for this system event.");
  }
  if (inference.inferenceBinding === undefined) {
    if (cliExecution && !nextJob.inferenceBinding) {
      return undefined;
    }
    throw new Error("The selected automation account is unavailable.");
  }
  // An account edit on the same provider never moves the job off the runtime it records;
  // when that runtime is no longer available, the edit fails and the binding stays as it was.
  const capturedRuntime =
    inference.inferenceBinding === null ? cliExecution : inference.inferenceBinding.runtime;
  if (
    recordedRuntime &&
    capturedRuntime !== recordedRuntime &&
    (inference.inferenceBinding?.provider ?? selection.provider) ===
      nextJob.inferenceBinding?.provider
  ) {
    inference.disposeInferenceAuthorization();
    throw new Error(
      `The automation runs on runtime ${recordedRuntime}, which is unavailable for this account; the edit would move it to runtime ${capturedRuntime ?? "unknown"}.`,
    );
  }
  return inference;
}

/** Waiting cannot finish while the caller owns the execution or result conversation lane. */
export async function cronRunQueuesBehindCaller(params: {
  job: CronStoredJob;
  cfg: OpenClawConfig;
  caller?: { agentId: string; sessionKey: string };
  resolveDefaultAgentId: () => string | undefined;
}): Promise<boolean> {
  const { job, cfg, caller } = params;
  if (!caller?.sessionKey) {
    return false;
  }
  if (job.sessionTarget === "main") {
    return true;
  }
  const agentId = normalizeAgentId(job.agentId ?? params.resolveDefaultAgentId());
  const isCallerSession = (sessionKey: string | undefined) => {
    if (sessionKey === undefined) {
      return false;
    }
    const targetKey =
      cfg.session?.scope === "global" && sessionKey.trim() === "global"
        ? "global"
        : resolveCronAgentSessionKey({
            sessionKey,
            agentId,
            mainKey: cfg.session?.mainKey,
            cfg,
          });
    // The literal global key identifies separate conversations for different agents.
    return (
      targetKey === caller.sessionKey &&
      (targetKey !== "global" || agentId === normalizeAgentId(caller.agentId))
    );
  };
  if (
    job.payload.kind === "agentTurn" &&
    isCallerSession(resolveCronSessionTargetSessionKey(job.sessionTarget))
  ) {
    return true;
  }
  const delivery = resolveCronDeliveryPlan(
    job,
    resolveCronDeliveryDefaultsScope(cfg.cron, job, params.resolveDefaultAgentId()),
  );
  if (!delivery.requested) {
    return false;
  }
  const sourceSessionKey = resolveCronDeliverySessionKey(job);
  try {
    const resolved = await resolveDeliveryTarget(
      cfg,
      agentId,
      {
        ...delivery,
        sessionTarget: job.sessionTarget,
        sourceConversation: job.sourceConversation,
        sessionKey: sourceSessionKey,
      },
      { dryRun: true },
    );
    if (resolved.ok) {
      return isCallerSession(resolved.sessionRoute?.sessionKey);
    }
    return !requiresExternalCronDelivery(delivery, resolved) && isCallerSession(sourceSessionKey);
  } catch {
    // The run is already enqueued; uncertain routing must not hold its caller's lane.
    return true;
  }
}
