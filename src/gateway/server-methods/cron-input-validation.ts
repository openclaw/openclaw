import { randomUUID } from "node:crypto";
import { parseBoolean } from "@openclaw/normalization-core/boolean-coercion";
import {
  asOptionalObjectRecord,
  isRecord,
  readStringField,
} from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope.js";
import { captureScheduledOperatorSource } from "../../agents/operator-run-recovery-source.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../../agents/spawned-context.js";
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
  requiresExternalCronDelivery,
  resolveDeliveryTarget,
} from "../../cron/isolated-agent/delivery-target.js";
import { resolveCronAgentSessionKey } from "../../cron/isolated-agent/session-key.js";
import { normalizeCronJobCreate, normalizeCronJobPatch } from "../../cron/normalize.js";
import {
  resolveCronRunAdmissionSource,
  resolveCronSessionWorkspaceOwnershipError,
} from "../../cron/run-authority.js";
import { authorizeCronScriptTools } from "../../cron/script-activation.js";
import { resolveFailureAlert } from "../../cron/service/failure-alerts.js";
import { applyJobPatch } from "../../cron/service/jobs.js";
import {
  isCronOperatorSourceParent,
  resolveCronDeliverySessionKey,
  resolveCronSessionTargetSessionKey,
} from "../../cron/session-target.js";
import { cronJobUsesToolRuntime } from "../../cron/tools-allow.js";
import type {
  CronJob,
  CronJobCreate,
  CronJobPatch,
  CronSchedule,
  CronStoredJob,
} from "../../cron/types.js";
import { resolveTargetPrefixedChannel } from "../../infra/outbound/channel-target-prefix.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { resolveHookExternalContentSource } from "../../security/external-content-source.js";
import {
  AGENT_HARNESS_SESSION_ID_LOCKED_MESSAGE,
  AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE,
  isAgentHarnessSessionKey,
} from "../../sessions/agent-harness-session-key.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { readGatewayDeviceSourceAuthority } from "../device-revocation.js";
import { operatorRefusalText } from "../operator-refusal.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { resolveOperatorSessionCreation } from "../session-creation-provenance.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import type { CronCallerScope } from "./cron-caller-scope.js";
import {
  captureCronInferenceForCaller,
  loadCronRuntimeSessionEntry,
  type InferenceCaller,
} from "./cron-inference-account.js";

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

const MCP_EVENT_OPTION_KEYS = new Set(["server", "name", "arguments"]);

/** Only the source plugin reads an event job, so a job it cannot read would never run. */
export function assertCronEventSourceSchedule(schedule: CronSchedule): void {
  if (schedule.kind !== "event") {
    return;
  }
  const registry =
    getPluginRuntimeGatewayRequestScope()?.pluginRegistry ?? getActivePluginRegistry();
  const plugin = registry?.plugins.find((entry) => entry.id === schedule.source);
  if (plugin?.status !== "loaded" || plugin.services.length === 0) {
    throw new Error(
      `event source "${schedule.source}" is not a loaded event-source plugin. source is a plugin ID, not a server name; for MCP server events use the schedule that mcp_events returns`,
    );
  }
  if (schedule.source !== "mcp-events") {
    return;
  }
  const { server, name, arguments: args = {} } = schedule.options;
  const unexpected = Object.keys(schedule.options).filter((key) => !MCP_EVENT_OPTION_KEYS.has(key));
  if (
    unexpected.length > 0 ||
    typeof server !== "string" ||
    !server.trim() ||
    typeof name !== "string" ||
    !name.trim() ||
    !isRecord(args)
  ) {
    throw new Error(
      "mcp-events options are {server, name, arguments}: server is the configured MCP server name, name is the event name from mcp_events, and arguments is an object matching its inputSchema" +
        (unexpected.length > 0 ? `; unexpected keys: ${unexpected.join(", ")}` : ""),
    );
  }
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
  if ("schedule" in params.patch) {
    assertCronEventSourceSchedule(nextJob.schedule);
  }
  if (
    "agentId" in params.patch ||
    "sessionTarget" in params.patch ||
    "sessionKey" in params.patch ||
    "payload" in params.patch ||
    "schedule" in params.patch ||
    "trigger" in params.patch ||
    params.patch.enabled === true
  ) {
    await assertValidCronSessionTarget(nextJob, params.cfg);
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
      // Editors may resend an existing custom destination with an unrelated change.
      previousWebhookTo:
        currentAlert?.mode === "webhook" && params.currentJob.failureAlert
          ? params.currentJob.failureAlert.to
          : undefined,
      delivery: effectiveDelivery,
      owner: nextJob,
      defaultAgentId: params.defaultAgentId,
    });
  }
  return nextJob;
}

export async function assertValidCronSessionTarget(
  input: CronJobCreate &
    Partial<Pick<CronStoredJob, "scheduledToolPolicy" | "toolsAllowProvenance">>,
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
  if (
    input.payload.kind === "agentTurn" &&
    resolveCronSessionTargetSessionKey(input.sessionTarget)
  ) {
    const entry = loaded.entry;
    const ownershipError = resolveCronSessionWorkspaceOwnershipError({
      cfg,
      agentId: loaded.agentId,
      sessionKey: loaded.canonicalKey,
      ownerSessionKey: input.owner?.sessionKey,
      admissionSource: resolveCronRunAdmissionSource(input),
      hasWorkspaceBinding: Boolean(
        entry &&
        (entry.spawnedCwd?.trim() ||
          entry.worktree ||
          resolveIngressWorkspaceOverrideForSessionRun({
            spawnedBy: entry.spawnedBy,
            workspaceDir: entry.spawnedWorkspaceDir,
            cwd: entry.spawnedCwd,
          })),
      ),
    });
    if (ownershipError) {
      throw new TypeError(ownershipError);
    }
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

export async function captureCronPromptInference(
  job: CronJobCreate,
  cfg: OpenClawConfig,
  caller: InferenceCaller,
  context: {
    creatingSession?: SessionEntry;
    editingScope?: Pick<CronCallerScope, "sessionKey" | "agentId">;
    loaded?: { key: string; entry?: SessionEntry };
  },
) {
  if (job.payload.kind !== "agentTurn") {
    return undefined;
  }
  const main = job.sessionTarget === "main";
  const agentId = resolveCronJobEffectiveAgentId(
    main ? { agentId: job.agentId } : job,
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
    ? (await loadGatewaySessionEntryReadOnlyInWorker({ cfg, key: executionKey, agentId })).entry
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
        ).entry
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
  job: CronJobCreate &
    Pick<CronStoredJob, "operatorSource" | "streamOperatorSource" | "requiresOperatorSource">,
  callerScope: CronCallerScope | undefined,
  caller: InferenceCaller & {
    onOperatorAuthority?: (authority: AdmittedRunOperatorAuthority) => void;
  },
  cfg: OpenClawConfig,
  hasRuntimeAuthority = false,
) {
  const inheritedAuthority = caller.client?.internal?.operatorRunAuthority;
  const scriptCopy = job.activationPending || job.requiresOperatorSource;
  const hasConversationResult =
    !scriptCopy &&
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
  const inference = !hasRuntimeAuthority
    ? await captureCronPromptInference(job, cfg, caller, {
        creatingSession: callerScope ? creatorSession : undefined,
        loaded: sessionKey ? { key: sessionKey, entry: loaded?.entry } : undefined,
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
  let captured: Awaited<ReturnType<typeof prepareGatewayOperatorRunAuthority>>;
  try {
    if (!inheritedAuthority && independent) {
      if (!caller.hasCurrentClientAuthority) {
        throw new TypeError(
          "Current authenticated requester authority is required to reauthorize this automation.",
        );
      }
      captured = await prepareGatewayOperatorRunAuthority({
        client: caller.client,
        context: caller.context,
        hasCurrentClientAuthority: caller.hasCurrentClientAuthority,
      });
    }
    const operatorAuthority = captured?.authority ?? inheritedAuthority;
    if (scriptCopy) {
      const profileId = caller.client?.authenticatedUserProfile?.profileId;
      if (
        !directControlUi ||
        !profileId ||
        operatorAuthority?.recoverySnapshot?.profileId !== profileId
      ) {
        throw new TypeError(
          operatorRefusalText("automation-script-source-required", "authorize this script"),
        );
      }
      authorizeCronScriptTools(operatorAuthority, job.payload.toolsAllow);
    }
    if (operatorAuthority?.participationCeiling && job.payload.kind === "systemEvent") {
      throw new TypeError(
        "Participating inputs require an agentTurn automation with retained authority.",
      );
    }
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
      (independent ||
        operatorAuthority.participationCeiling ||
        (legacyParent && job.payload.kind === "agentTurn"))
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
    if ((independent || operatorAuthority?.participationCeiling) && !operatorSource) {
      throw new TypeError(
        "This requester cannot retain the authenticated execution authority for the automation.",
      );
    }
    // Optional work inside this request may use the same grant; never put it into job options.
    if (operatorAuthority) {
      caller.onOperatorAuthority?.(operatorAuthority);
    }
    return {
      ...inference,
      ...(operatorSource ? { operatorSource } : {}),
      operatorSourceUnavailable: Boolean(
        parentLinked && operatorAuthority && job.payload.kind === "agentTurn" && !operatorSource,
      ),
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
