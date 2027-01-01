import { parseBoolean } from "@openclaw/normalization-core/boolean-coercion";
import {
  asOptionalObjectRecord,
  readStringField,
} from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../../agents/spawned-context.js";
import { attributeDelegatedSessionCreator } from "../../config/sessions/session-entry-provenance.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  assertValidCronAnnounceDelivery,
  assertValidCronFailureAlert,
  resolveCronFailureValidationRoute,
} from "../../cron/delivery-channel-validation.js";
import { resolveCronDeliveryDefaultsScope } from "../../cron/delivery-defaults.js";
import {
  resolveCronDeliveryAccountRoute,
  resolveCronDeliveryPlan,
  withKnownLastChannel,
} from "../../cron/delivery-plan.js";
import { resolveCronReportDestination } from "../../cron/delivery-preview.js";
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
import { assertCronScriptToolScopes } from "../../cron/script-activation.js";
import { clearRetargetedCronDeliveryAccount } from "../../cron/service/delivery-merge.js";
import {
  applyFailureReportSnapshot,
  isFailureAlertEnabled,
  resolveFailureReportSnapshotPlan,
  retargetFailureDelivery,
} from "../../cron/service/failure-alerts.js";
import type { CronSaver } from "../../cron/service/job-options.types.js";
import { assertFailureDestinationSupport } from "../../cron/service/jobs-validation.js";
import { applyJobPatch } from "../../cron/service/jobs.js";
import type { CronUpdateOptions } from "../../cron/service/state.js";
import {
  resolveCronDeliverySessionKey,
  resolveCronSessionTargetSessionKey,
} from "../../cron/session-target.js";
import { GUEST_CREATE_REFUSED } from "../../cron/store/saved-login-retirement.js";
import { cronJobUsesToolRuntime } from "../../cron/tools-allow.js";
import type { CronJob, CronJobCreate, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import { resolveTargetPrefixedChannel } from "../../infra/outbound/channel-target-prefix.js";
import {
  isIncognitoSessionKey,
  normalizeAgentId,
  resolveAgentIdFromSessionKey,
} from "../../routing/session-key.js";
import {
  AGENT_HARNESS_SESSION_ID_LOCKED_MESSAGE,
  AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE,
  isAgentHarnessSessionKey,
} from "../../sessions/agent-harness-session-key.js";
import { isAcpSessionKey, isCronSessionKey } from "../../sessions/session-key-utils.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { prepareUserChannelIdentityAuthority } from "../../state/user-channel-identity-operations.js";
import { readGatewayDeviceSourceAuthority } from "../device-revocation.js";
import { pickScheduleLineage } from "../openclaw-id/schedule-lineage.js";
import { operatorRefusalText } from "../operator-refusal.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { resolveOperatorSessionCreation } from "../session-creation-provenance.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import type { CronCallerScope } from "./cron-caller-scope.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { preparePersonalModelSelection } from "./users-model-account-access.js";

export async function prepareCronModelSelectionGuard(
  options: Pick<GatewayRequestHandlerOptions, "client" | "context" | "signal">,
  payload: CronJobPatch["payload"],
): Promise<(() => void) | undefined> {
  if (payload?.kind !== "agentTurn") {
    return undefined;
  }
  const guards: Array<() => void> = [];
  for (const model of new Set([payload.model, ...(payload.fallbacks ?? [])])) {
    const selection = preparePersonalModelSelection(options, model);
    if (selection) {
      guards.push((await selection).assertCurrent);
    }
  }
  return guards.length ? () => guards.forEach((assertCurrent) => assertCurrent()) : undefined;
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

function normalizeCronRequestDeliveryMode(input: CronJobPatch | null): void {
  const delivery = input?.delivery;
  if (typeof delivery?.mode === "string" && delivery.mode.trim().toLowerCase() === "deliver") {
    delivery.mode = "announce";
  }
}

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
  lastChannel?: string;
  sourceConversation?: CronStoredJob["sourceConversation"];
  adoptPersonalOwner?: CronStoredJob["owner"];
  toolOptions?: Pick<CronUpdateOptions, "scheduledToolPolicy" | "toolsAllowExecTarget">;
}) {
  const nextJob = structuredClone(params.currentJob);
  if (params.sourceConversation) {
    nextJob.sourceConversation = params.sourceConversation;
  }
  if (params.adoptPersonalOwner) {
    nextJob.owner = params.adoptPersonalOwner;
  }
  applyJobPatch(nextJob, params.patch, {
    ...params.toolOptions,
    defaultAgentId: params.defaultAgentId,
    cronConfig: params.cfg.cron,
  });
  const alertDeps = {
    deps: { cronConfig: params.cfg.cron, defaultAgentId: params.defaultAgentId },
  };
  const previousJob = withKnownLastChannel(params.currentJob, nextJob, params.lastChannel);
  if (params.patch.delivery) {
    clearRetargetedCronDeliveryAccount(
      nextJob.delivery,
      params.patch.delivery,
      resolveCronDeliveryAccountRoute(previousJob),
      resolveCronDeliveryAccountRoute(nextJob),
    );
  }
  retargetFailureDelivery(alertDeps, previousJob, nextJob, params.patch);
  const reportPlan = resolveFailureReportSnapshotPlan(
    alertDeps,
    previousJob,
    nextJob,
    params.patch,
  );
  if (reportPlan) {
    applyFailureReportSnapshot(
      nextJob,
      await resolveCronReportDestination({
        cfg: params.cfg,
        defaultAgentId: params.defaultAgentId,
        job: nextJob,
        plan: reportPlan,
      }),
    );
  }
  assertFailureDestinationSupport(nextJob);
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
      failureAlert: nextJob.failureAlert,
      owner: nextJob,
      defaultAgentId: params.defaultAgentId,
      failureDestinationUnchanged: !Object.hasOwn(
        params.patch.delivery ?? {},
        "failureDestination",
      ),
    });
  }
  const failureAlertPatch = params.patch.failureAlert;
  const failureAlertRoutingPatched =
    failureAlertPatch &&
    ("channel" in failureAlertPatch || "to" in failureAlertPatch || "mode" in failureAlertPatch);
  const currentAlert = resolveCronFailureValidationRoute({
    cfg: params.cfg,
    owner: params.currentJob,
    delivery: params.currentJob.delivery,
    failureAlert: params.currentJob.failureAlert,
    defaultAgentId: params.defaultAgentId,
  });
  const nextAlert = resolveCronFailureValidationRoute({
    cfg: params.cfg,
    owner: nextJob,
    delivery: effectiveDelivery,
    failureAlert: nextJob.failureAlert,
    defaultAgentId: params.defaultAgentId,
  });
  const alertNewlyEnabled =
    isFailureAlertEnabled(params.cfg.cron, nextJob.failureAlert) &&
    (!isFailureAlertEnabled(params.cfg.cron, params.currentJob.failureAlert) ||
      (currentAlert === null && nextAlert !== null));
  const alertRouteChanged =
    currentAlert?.mode !== nextAlert?.mode ||
    currentAlert?.channel !== nextAlert?.channel ||
    currentAlert?.to !== nextAlert?.to ||
    currentAlert?.accountId !== nextAlert?.accountId ||
    currentAlert?.threadId !== nextAlert?.threadId ||
    currentAlert?.alternateRoute !== nextAlert?.alternateRoute;
  if (failureAlertRoutingPatched || alertNewlyEnabled || alertRouteChanged) {
    await assertValidCronFailureAlert({
      cfg: params.cfg,
      failureAlert: nextJob.failureAlert,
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
    return;
  }

  throw new Error(AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE);
}

export async function resolveLinkedCronPerson(
  profileId: string | undefined,
  callerScope: CronCallerScope | undefined,
): Promise<string | undefined> {
  const requester = callerScope?.toolsAllowProvenance?.channelRequester;
  if (profileId !== GATEWAY_OWNER_PROFILE_ID || !requester) {
    return profileId;
  }
  const { channel: channelId, accountId, senderId } = requester;
  const sender = await prepareUserChannelIdentityAuthority({ channelId, accountId, senderId });
  return sender?.linked.profileId ?? profileId;
}

function resolveCronSaver(
  client: GatewayRequestHandlerOptions["client"],
  authority: AdmittedRunOperatorAuthority | undefined,
  callerScope: CronCallerScope | undefined,
  currentJob: CronStoredJob | undefined,
): CronSaver | undefined {
  const admitted = authority ?? client?.internal?.scheduledRequesterCeiling;
  const profileId =
    callerScope?.personalProfileId ??
    admitted?.profileId ??
    callerScope?.creatorProfileId ??
    client?.authenticatedUserProfile?.profileId;
  if (!profileId) {
    return undefined;
  }
  const known = callerScope?.personalProfileId
    ? callerScope.personalScopes
    : (admitted?.scopes ?? (callerScope ? undefined : client?.connect?.scopes));
  const scopes =
    known ??
    (!callerScope || callerScope.manageAll
      ? undefined
      : currentJob?.ownerProfileId === profileId
        ? currentJob.scopeLimit
        : callerScope.toolsAllowProvenance?.channelRequester
          ? undefined
          : ["operator.cron"]);
  const principal = (authority ?? client?.internal)?.openclawIdPrincipal;
  const guestLimit = (authority ?? client?.internal?.operatorRunAuthority)?.participationCeiling;
  return {
    profileId,
    ...(guestLimit ? { guestLimit } : {}),
    ...(principal
      ? {
          accessSource: {
            kind: "openclaw-id" as const,
            ...(principal.authority ? { lineage: pickScheduleLineage(principal.authority) } : {}),
          },
        }
      : {}),
    ...(scopes && !operatorScopeSatisfied("operator.admin", scopes)
      ? { scopeLimit: [...scopes] }
      : {}),
  };
}

export async function captureCronCreatorSession(
  job: CronJobCreate,
  creatorScope: CronCallerScope | undefined,
  caller: Pick<GatewayRequestHandlerOptions, "client" | "context" | "hasCurrentClientAuthority"> & {
    callerScope?: CronCallerScope;
    executionParent?: CronStoredJob["owner"];
    currentJob?: CronStoredJob;
    unchanged?: boolean;
  },
  cfg: OpenClawConfig,
) {
  const { client } = caller;
  const hasConversationResult =
    job.sessionTarget !== "main" &&
    (job.payload.kind === "agentTurn" ||
      job.payload.kind === "script" ||
      job.payload.kind === "command");
  const directGatewayRequester =
    !client?.internal?.syntheticClient &&
    !client?.internal?.agentRuntimeIdentity &&
    !client?.internal?.agentToolCaller &&
    Boolean(client?.connId) &&
    readGatewayDeviceSourceAuthority(caller.hasCurrentClientAuthority) !== undefined;
  const previous = caller.currentJob;
  const reportingOnly =
    directGatewayRequester &&
    previous?.sessionTarget === "isolated" &&
    job.sessionTarget === "isolated" &&
    job.payload.kind === "agentTurn" &&
    job.agentId &&
    previous.agentId === job.agentId &&
    previous.sessionKey === job.sessionKey &&
    resolveAgentIdFromSessionKey(job.sessionKey, job.agentId) !== job.agentId;
  const sessionKey =
    caller.executionParent?.sessionKey ??
    creatorScope?.sessionKey ??
    (hasConversationResult && !reportingOnly ? job.sessionKey : undefined);
  const agentId = caller.executionParent?.agentId ?? creatorScope?.agentId ?? job.agentId;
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
  const actor = creatorScope
    ? creatorSession?.createdActor
    : resolveOperatorSessionCreation(client).actor;
  const actorId = normalizeOptionalString(actor?.id);
  const legacyActor = actor ? { ...actor, ...(actorId ? { id: actorId } : {}) } : undefined;
  const createdActor = creatorScope
    ? attributeDelegatedSessionCreator(
        legacyActor ??
          (creatorScope.creatorProfileId ? { type: "agent", id: creatorScope.agentId } : undefined),
        creatorScope.creatorProfileId,
        creatorScope.agentId,
      )
    : legacyActor;
  const inherited = client?.internal?.operatorRunAuthority;
  const captured =
    !inherited && directGatewayRequester && caller.hasCurrentClientAuthority
      ? await prepareGatewayOperatorRunAuthority({
          client,
          context: caller.context,
          hasCurrentClientAuthority: caller.hasCurrentClientAuthority,
        })
      : undefined;
  try {
    const operatorAuthority = captured?.authority ?? inherited;
    if (
      operatorAuthority?.participationCeiling &&
      !caller.unchanged &&
      (job.payload.kind === "systemEvent" ||
        job.payload.kind === "command" ||
        (job.payload.kind === "script" && !operatorAuthority.openclawIdPrincipal))
    ) {
      throw new TypeError(GUEST_CREATE_REFUSED);
    }
    const admitted = operatorAuthority ?? client?.internal?.scheduledRequesterCeiling;
    if (admitted && !caller.unchanged) {
      if (job.payload.kind === "script" || job.trigger !== undefined) {
        assertCronScriptToolScopes(admitted, job.payload.toolsAllow);
      }
      if (
        (job.payload.kind === "command" ||
          job.schedule.kind === "on-exit" ||
          job.schedule.kind === "stream") &&
        !operatorScopeSatisfied("operator.write", admitted.scopes)
      ) {
        throw new TypeError(operatorRefusalText("role-denies", "authorize this automation"));
      }
    }
    const saver = resolveCronSaver(
      client,
      operatorAuthority,
      caller.callerScope ?? creatorScope,
      caller.currentJob,
    );
    if (saver) {
      saver.profileId =
        (await resolveLinkedCronPerson(saver.profileId, caller.callerScope ?? creatorScope)) ??
        saver.profileId;
      if (saver.profileId === GATEWAY_OWNER_PROFILE_ID) {
        saver.channelRequester = (
          caller.callerScope ?? creatorScope
        )?.toolsAllowProvenance?.channelRequester;
      }
      const current = caller.currentJob?.accessSource;
      const chat = creatorSession && sourceConversation?.sessionKey;
      const ordinaryChat =
        chat &&
        (!job.sessionTarget.startsWith("session:") || job.sessionTarget === `session:${chat}`) &&
        !(
          creatorSession.incognito ||
          creatorSession.acp ||
          creatorSession.pluginOwnerId ||
          creatorSession.cronRunContinuation
        ) &&
        ![isIncognitoSessionKey, isCronSessionKey, isAcpSessionKey, isAgentHarnessSessionKey].some(
          (special) => special(chat),
        );
      const signed =
        operatorAuthority?.recoverySnapshot &&
        operatorScopeSatisfied("operator.cron", operatorAuthority.scopes) &&
        (directGatewayRequester ||
          operatorAuthority.participationCeiling ||
          saver.accessSource ||
          (job.payload.kind !== "agentTurn"
            ? current && !current.unsigned
            : creatorScope
              ? ordinaryChat
              : client?.internal?.agentToolCaller && !client.internal.agentRuntimeIdentity));
      saver.unsigned = !signed;
    }
    return {
      saver,
      admin: operatorAuthority?.grant.owner === true,
      operatorAuthority,
      release: captured?.release,
      ...(sourceConversation ? { sourceConversation } : {}),
      ...(createdActor ? { createdActor } : {}),
      ...(creatorScope && creatorSession?.skillLibrarySelections
        ? { skillLibrarySelections: creatorSession.skillLibrarySelections }
        : {}),
    };
  } catch (error) {
    captured?.release();
    throw error;
  }
}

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
    return true;
  }
}
