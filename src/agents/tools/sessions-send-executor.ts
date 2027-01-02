import crypto from "node:crypto";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readAcpSessionMetaForEntryAsync } from "../../acp/runtime/session-meta-readonly.js";
import { resolveSessionThreadInfo } from "../../channels/plugins/session-conversation.js";
import { tryResolveLegacyCompatibilityAgentId } from "../../config/legacy.default-agent-owner.js";
import { createRuntimeConfigReader } from "../../config/runtime-snapshot.js";
import { readHandoverSupervisor } from "../../config/sessions/session-entry-lineage.js";
import {
  sessionEntryMatchesScopedAccess,
  sessionEntryViewPrecondition,
} from "../../config/sessions/session-entry-view.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../../config/sessions/session-store-owner.js";
import { resolveSessionStoreKey } from "../../gateway/session-store-key.js";
import { shouldResumeParentSubagent } from "../../gateway/session-subagent-resume.js";
import { readRunningCronJobId } from "../../infra/agent-run-registry.automation.js";
import {
  logSessionOwnershipLookupFailure,
  lookupFailedDenialMessage,
  lookupFailedOperationMessage,
  sessionOwnershipLookupFailure,
} from "../../plugin-sdk/session-visibility-internal.js";
import { createSessionHistoryVisibilityGuard } from "../../plugin-sdk/session-visibility.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import {
  classifySessionKeyShape,
  isUnscopedSessionKeySentinel,
  normalizeAgentId,
} from "../../routing/session-key.js";
import { annotateInterSessionPromptText } from "../../sessions/input-provenance.js";
import { isCronRunSessionKey, parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { formatSystemTurnPrompt } from "../../sessions/system-turn-prompt.js";
import { normalizeDeliveryContext } from "../../utils/delivery-context.shared.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { bindRequesterYieldCronAuthority } from "../cron-creator-authority-context.js";
import { RESTART_RECOVERY_INTERRUPTION_NOTE } from "../restart-recovery-prompt.js";
import { resolveSenderPermissionCeiling } from "../session-permission-mode.js";
import { CollectorContinuationError } from "../subagents/collector-input-contract.js";
import { visibleParentInputProvenance } from "../subagents/spawn/subagent-capabilities.js";
import { isSubagentSessionFromEntry } from "../subagents/spawn/subagent-depth-policy.js";
import { ToolInputError } from "../tool-input-error.js";
import {
  callAgentToolGatewayRequest,
  getInProcessGatewayToolContext,
} from "./in-process-gateway.js";
import {
  resolveSessionToolTargetAgentId,
  runWithScopedSessionAccess,
} from "./scoped-session-access.js";
import {
  createSessionVisibilityRowChecker,
  formatSessionToolAccessDenial,
  isExpectedSessionLookupMiss,
  resolveDisplaySessionKey,
  resolveSessionReference,
  resolveSessionToolAccess,
  resolveSessionToolContext,
  resolveVisibleSessionReference,
} from "./sessions-helpers.js";
import {
  prepareSessionsSendCommunication,
  THREAD_TARGET_REFUSAL,
} from "./sessions-send-communication.js";
import { dispatchSessionsSendFollowup } from "./sessions-send-followup.js";
import { sendFailure } from "./sessions-send-helpers.js";
import {
  finishSessionsSendReply,
  prepareSessionsSendReplyContext,
} from "./sessions-send-reply-flow.js";
import { captureSessionsSendResumeCaller, resumeSessionsSendTask } from "./sessions-send-resume.js";
import type { createSelfHeldSendRetainer } from "./sessions-send-self-hold.js";
import {
  createSessionsSendSessionReaders,
  resolveCronTranscriptKey,
} from "./sessions-send-session-source.js";
import {
  buildSessionsSendAgentParams,
  callSessionsSendGateway,
  createConfiguredAgentMainSession,
  isConfiguredAgentMainSessionKey,
  notifySessionsSendSession,
  recordSessionsSendForRequester,
  resolveConfiguredAgentMainSessionKey,
} from "./sessions-send-tool.delivery.js";
import {
  formatUnknownAgentError,
  readSessionsSendContent,
  readSessionsSendMode,
  readSessionsSendTarget,
} from "./sessions-send-tool.input.js";
import type { SessionsSendToolOptions } from "./sessions-send-tool.types.js";

export async function executeSessionsSend(
  opts: SessionsSendToolOptions,
  toolCallId: string,
  {
    params,
    mode,
    timeoutSeconds,
    onAdmissionComplete,
    onSteerPending,
  }: {
    params: Record<string, unknown>;
    mode: ReturnType<typeof readSessionsSendMode>;
    timeoutSeconds: number;
    onAdmissionComplete: (sessionKey: string) => void;
    onSteerPending: (sessionKey: string | undefined) => void;
  },
  retain?: ReturnType<typeof createSelfHeldSendRetainer>,
) {
  opts.signal?.throwIfAborted();
  const requesterOrigin = normalizeDeliveryContext(opts?.requesterOrigin);
  const withRequesterAuthority = bindRequesterYieldCronAuthority(opts?.requesterTurnRunId);

  const promptedAt = Date.now();
  const gatewayCall = opts?.callGateway ?? callAgentToolGatewayRequest;
  const sendGatewayCall = opts?.callGateway ?? callSessionsSendGateway;
  const { message, description } = readSessionsSendContent(params);
  const resumeCaller =
    mode === undefined || mode === "resume"
      ? captureSessionsSendResumeCaller(opts?.retainedReplay ? opts.assertSourceCurrent : undefined)
      : undefined;
  if (mode === "resume" && !resumeCaller) {
    return sendFailure("forbidden", "Task resume requires an admitted parent tool caller.");
  }
  const context = resolveSessionToolContext(opts);
  const {
    cfg,
    mainKey,
    alias,
    effectiveRequesterKey,
    mainSessionKey,
    restrictToSpawned,
    sessionVisibility,
    a2aPolicy,
  } = context;
  const readConfig = createRuntimeConfigReader(cfg);
  let requesterAgentId: string;
  try {
    requesterAgentId = resolveSessionAgentId({
      config: cfg,
      sessionKey: effectiveRequesterKey,
      agentId: opts?.agentId,
    });
  } catch (err) {
    return sendFailure("forbidden", formatErrorMessage(err));
  }
  const { readTarget: readSession, readRequester } = createSessionsSendSessionReaders(cfg);

  const sendScope = { ...context, requesterAgentId };
  const targetInput = readSessionsSendTarget(params, sendScope);
  if (!targetInput.ok) {
    return sendFailure("error", targetInput.error);
  }
  const { sessionKeyParam, labelParam, labelAgentIdInput, explicitTargetAgentId } = targetInput;

  let sessionKey = sessionKeyParam;
  let resolvedTargetAgentId: string | undefined;
  let resolvedLabelKey: string | undefined;
  if (!sessionKey && !labelParam && explicitTargetAgentId) {
    const agentMainKey = resolveConfiguredAgentMainSessionKey({
      cfg,
      agentId: explicitTargetAgentId,
      mainKey,
    });
    if (!agentMainKey) {
      return sendFailure("error", formatUnknownAgentError(labelAgentIdInput, sendScope));
    }
    sessionKey = agentMainKey;
  }
  if (!sessionKey && labelParam) {
    const requestedAgentId = explicitTargetAgentId;
    if (restrictToSpawned && requestedAgentId && requestedAgentId !== requesterAgentId) {
      return sendFailure(
        "forbidden",
        "Sandboxed sessions_send label lookup is limited to this agent",
      );
    }

    if (requesterAgentId && requestedAgentId && requestedAgentId !== requesterAgentId) {
      if (!a2aPolicy.enabled) {
        return sendFailure(
          "forbidden",
          "Agent-to-agent messaging is disabled. Set tools.agentToAgent.enabled=true to allow cross-agent sends.",
        );
      }
      if (!a2aPolicy.isAllowed(requesterAgentId, requestedAgentId)) {
        return sendFailure(
          "forbidden",
          "Agent-to-agent messaging denied by tools.agentToAgent.allow.",
        );
      }
    }

    let resolvedKey = "";
    try {
      const resolved = await gatewayCall<{ agentId?: string; key: string }>({
        method: "sessions.resolve",
        params: {
          label: labelParam,
          ...(explicitTargetAgentId ? { agentId: explicitTargetAgentId } : {}),
          ...(restrictToSpawned ? { spawnedBy: effectiveRequesterKey } : {}),
        },
        timeoutMs: 10_000,
      });
      resolvedKey = normalizeOptionalString(resolved?.key) ?? "";
      resolvedTargetAgentId = normalizeOptionalString(resolved?.agentId);
    } catch (err) {
      if (!isExpectedSessionLookupMiss(err)) {
        const failure = sessionOwnershipLookupFailure(err);
        logSessionOwnershipLookupFailure({
          requesterSessionKey: effectiveRequesterKey,
          failure,
        });
        return sendFailure(
          restrictToSpawned ? "forbidden" : "error",
          restrictToSpawned
            ? lookupFailedDenialMessage("send", failure.kind)
            : lookupFailedOperationMessage("send", failure.kind),
        );
      }
    }

    if (!resolvedKey) {
      return sendFailure(
        restrictToSpawned ? "forbidden" : "error",
        restrictToSpawned
          ? "Session not visible from this sandboxed agent session."
          : `No session found with label: ${labelParam}`,
      );
    }
    sessionKey = resolvedKey;
    resolvedLabelKey = resolvedKey;
  }

  if (!sessionKey) {
    return sendFailure("error", "Either sessionKey or label is required");
  }
  const allowMissingKey = isConfiguredAgentMainSessionKey({ cfg, sessionKey, mainKey });
  const resolvedSession = resolvedLabelKey
    ? {
        ok: true as const,
        ...(resolvedTargetAgentId ? { agentId: resolvedTargetAgentId } : {}),
        key: resolvedLabelKey,
        displayKey: resolveDisplaySessionKey({ key: resolvedLabelKey, alias, mainKey }),
        resolvedViaSessionId: false,
        requesterOwned: restrictToSpawned,
      }
    : await resolveSessionReference({
        action: "send",
        sessionKey,
        keyAgentId: requesterAgentId,
        alias,
        mainKey,
        requesterInternalKey: effectiveRequesterKey,
        restrictToSpawned,
        callGateway: gatewayCall,
      });
  if (!resolvedSession.ok) {
    return sendFailure(resolvedSession.status, resolvedSession.error);
  }
  if (
    resolvedSession.resolvedViaSessionId &&
    !resolvedSession.agentId &&
    classifySessionKeyShape(resolvedSession.key) === "legacy_or_alias"
  ) {
    return sendFailure(
      "forbidden",
      "Session ownership could not be verified. Upgrade the gateway or use an agent-prefixed session key.",
      sessionKey,
    );
  }
  const resolutionAccess = createSessionVisibilityRowChecker({
    action: "send",
    defaultAgentId: resolveSessionToolTargetAgentId({
      cfg,
      targetSessionKey: resolvedSession.key,
      resolvedAgentId: resolvedSession.agentId,
      requesterAgentId,
    }),
    requesterAgentId,
    requesterSessionKey: effectiveRequesterKey,
    mainSessionKey,
    visibility: sessionVisibility,
    a2aPolicy,
  }).check({ key: resolvedSession.key });
  const visibleSession = await resolveVisibleSessionReference({
    action: "send",
    resolvedSession,
    requesterSessionKey: effectiveRequesterKey,
    requesterAgentId,
    restrictToSpawned,
    visibilitySessionKey: sessionKey,
    allowMissingKey,
    concealResolutionError: resolutionAccess.allowed ? undefined : resolutionAccess.error,
    callGateway: gatewayCall,
  });
  const unresolvedDisplayKey = sessionKey;
  if (!visibleSession.ok) {
    return sendFailure(visibleSession.status, visibleSession.error, unresolvedDisplayKey);
  }
  let resolvedKey = visibleSession.key;
  const displayKey = visibleSession.displayKey;
  const isLiteralLegacyKeyInput =
    !labelParam && sessionKeyParam !== undefined && !resolvedSession.resolvedViaSessionId;
  const isLiteralUnscopedTarget =
    isLiteralLegacyKeyInput && classifySessionKeyShape(resolvedKey) === "legacy_or_alias";
  const persistedTargetOwner = isLiteralUnscopedTarget
    ? resolvePersistedSessionStoreOwnerForKey(cfg, resolvedKey)
    : { kind: "none" as const };
  const compatibilityTargetAgentId =
    isLiteralUnscopedTarget && persistedTargetOwner.kind === "none"
      ? tryResolveLegacyCompatibilityAgentId(cfg)
      : undefined;
  const isLiteralUnscopedMainTarget =
    isLiteralUnscopedTarget &&
    (isUnscopedSessionKeySentinel(sessionKeyParam.trim()) ||
      sessionKeyParam.trim().toLowerCase() === mainKey);
  if (persistedTargetOwner.kind === "retired") {
    return sendFailure(
      "forbidden",
      "Session ownership could not be verified because its fixed-store owner retired.",
      unresolvedDisplayKey,
    );
  }
  const resolvedTargetOwner =
    visibleSession.agentId ??
    resolvedTargetAgentId ??
    (labelParam ? explicitTargetAgentId : undefined);
  if (
    persistedTargetOwner.kind === "configured" &&
    resolvedTargetOwner &&
    normalizeAgentId(resolvedTargetOwner) !== persistedTargetOwner.agentId
  ) {
    return sendFailure(
      "forbidden",
      `Session belongs to agent "${persistedTargetOwner.agentId}", not "${normalizeAgentId(resolvedTargetOwner)}".`,
      unresolvedDisplayKey,
    );
  }
  const targetAgentId =
    (persistedTargetOwner.kind === "configured" ? persistedTargetOwner.agentId : undefined) ??
    resolvedTargetOwner ??
    parseAgentSessionKey(resolvedKey)?.agentId ??
    (isLiteralUnscopedMainTarget ? requesterAgentId : undefined) ??
    compatibilityTargetAgentId;
  if (!targetAgentId) {
    return sendFailure(
      "forbidden",
      "Session ownership could not be verified. Upgrade the gateway or use an agent-prefixed session key.",
      unresolvedDisplayKey,
    );
  }
  resolvedKey = resolveSessionStoreKey({
    cfg,
    sessionKey: resolvedKey,
    storeAgentId: targetAgentId,
  });
  const requesterSession = await readRequester(effectiveRequesterKey, requesterAgentId);
  if (!requesterSession) {
    return sendFailure("forbidden", "The requesting session is no longer available.");
  }
  const requesterSessionKey = opts?.agentSessionKey ? requesterSession.canonicalKey : undefined;
  const requesterSessionEntry = requesterSession.store[requesterSession.canonicalKey];
  if (opts?.agentSessionId && requesterSessionEntry?.sessionId !== opts.agentSessionId) {
    return sendFailure("forbidden", "The sending session incarnation changed.");
  }
  const requesterIsSubagent = isSubagentSessionFromEntry(
    requesterSession.canonicalKey,
    requesterSessionEntry,
    await readAcpSessionMetaForEntryAsync({
      sessionKey: requesterSession.canonicalKey,
      agentId: requesterSession.agentId,
      cfg,
      entry: requesterSessionEntry,
    }),
  );
  const timeoutMs = finiteSecondsToTimerSafeMilliseconds(timeoutSeconds) ?? 0;
  const replyTimeoutMs = timeoutSeconds === 0 ? 30_000 : timeoutMs;
  const runId = opts?.idempotencyKey ?? crypto.randomUUID();
  const sameSession = requesterSessionKey === resolvedKey && targetAgentId === requesterAgentId;
  if (timeoutSeconds !== 0 && sameSession) {
    return sendFailure(
      "error",
      "sessions_send cannot target the calling session; use your own reply instead",
      unresolvedDisplayKey,
      runId,
    );
  }
  if (
    cfg.tools?.sessions?.allowThreadTargets !== true &&
    resolveSessionThreadInfo(resolvedKey).threadId
  ) {
    return sendFailure("error", THREAD_TARGET_REFUSAL, unresolvedDisplayKey, runId);
  }
  const authorizationTargetKey =
    isLiteralUnscopedMainTarget &&
    normalizeAgentId(targetAgentId) === requesterAgentId &&
    resolvedKey === requesterSession.canonicalKey
      ? effectiveRequesterKey
      : !parseAgentSessionKey(resolvedKey)
        ? `agent:${targetAgentId}:${resolvedKey}`
        : resolvedKey;
  const access = await resolveSessionToolAccess({
    action: "send",
    readConfig,
    sandboxed: opts?.sandboxed,
    requesterAgentId,
    requesterSessionKey: effectiveRequesterKey,
    mainSessionKey,
    targetAgentId,
    targetSessionKey: resolvedKey,
    authorizationTargetSessionKey: authorizationTargetKey,
    requesterOwned: visibleSession.requesterOwned,
    visibility: sessionVisibility,
    a2aPolicy,
    callGateway: gatewayCall,
  });
  if (!access.allowed) {
    return sendFailure(
      access.status,
      formatSessionToolAccessDenial(access, {
        action: "send",
        targetSessionKey: unresolvedDisplayKey,
      }),
      unresolvedDisplayKey,
    );
  }
  const targetScope = {
    expectedSessionId: opts?.expectedTargetSessionId ?? access.expectedSessionId,
  };
  const persistentChildAccess =
    access.basis === "parent-lineage" && opts?.expectedTargetSessionId === undefined;
  if (mode === "notify" && targetScope.expectedSessionId && !persistentChildAccess) {
    return sendFailure(
      "forbidden",
      "Notifications cannot outlive an exact-session access grant. Use steer or followup.",
      displayKey,
      runId,
    );
  }

  return await runWithScopedSessionAccess({
    cfg,
    storePath: opts?.expectedTargetStorePath,
    agentId: targetAgentId,
    ...targetScope,
    ...(opts?.signal ? { signal: opts.signal } : {}),
    targetSessionKey: resolvedKey,
    run: async () => {
      if (visibleSession.missing && (mode === "notify" || mode === "resume")) {
        return sendFailure(
          "error",
          "Cannot notify or resume a missing session. Use mode=followup to start a new turn.",
          displayKey,
          runId,
        );
      }
      const isIsolatedCronRequester =
        isCronRunSessionKey(requesterSessionKey) ||
        /^cron:[^:]+:trigger$/.test(parseAgentSessionKey(requesterSessionKey)?.rest ?? "");
      let targetSession = await readSession(resolvedKey, targetAgentId);
      const runKey =
        !sameSession &&
        !targetScope.expectedSessionId &&
        (mode === "followup" || mode === undefined)
          ? await resolveCronTranscriptKey(targetSession, requesterSessionKey)
          : undefined;
      const deliveryKey = runKey ?? resolvedKey;
      const addressedJob = runKey
        ? {
            agentId: targetSession.agentId,
            sessionKey: targetSession.canonicalKey,
            storePath: targetSession.readSource?.path ?? targetSession.storePath,
            entry: targetSession.store[targetSession.canonicalKey],
          }
        : undefined;
      if (addressedJob?.entry) {
        targetSession = await readSession(deliveryKey, targetAgentId);
        const entry = targetSession.store[targetSession.canonicalKey];
        if (
          !entry ||
          !sessionEntryMatchesScopedAccess(
            { sessionId: entry.sessionId, archived: entry.archivedAt !== undefined },
            sessionEntryViewPrecondition(addressedJob.entry),
          )
        ) {
          return sendFailure(
            "error",
            "The automation run is unavailable. Check its run history before retrying.",
            displayKey,
            runId,
          );
        }
      }
      let targetSessionEntry = targetSession.store[targetSession.canonicalKey];
      const reportingJobId = readRunningCronJobId(opts?.requesterTurnRunId);
      const forwarded = {
        kind: "inter_session" as const,
        sourceSessionKey: requesterSessionKey,
        sourceChannel: opts?.agentChannel,
        sourceTool: "sessions_send",
        ...(reportingJobId && reportingJobId === opts?.cronSelfRemoveOnlyJobId
          ? { jobId: reportingJobId, runId: opts?.requesterTurnRunId }
          : {}),
        ...(description ? { sourceSummary: description } : {}),
        ...(requesterIsSubagent ? { sourceRole: "subagent" as const } : {}),
        ...visibleParentInputProvenance(requesterSessionKey, deliveryKey, targetSessionEntry),
      };
      let dispatchMessage = annotateInterSessionPromptText(message, forwarded);
      let targetAcpMeta = await readAcpSessionMetaForEntryAsync({
        sessionKey: targetSession.canonicalKey,
        agentId: targetSession.agentId,
        cfg,
        entry: targetSessionEntry,
      });
      if (
        !targetAcpMeta &&
        targetSessionEntry?.status === "interrupted" &&
        isSubagentSessionFromEntry(targetSession.canonicalKey, targetSessionEntry)
      ) {
        dispatchMessage = `${formatSystemTurnPrompt(RESTART_RECOVERY_INTERRUPTION_NOTE)}\n\n${dispatchMessage}`;
      }
      // A restricted sender's request runs as its own turn in a broader target, never folded
      // into a running turn. Own children are unchanged. Placed-worker sends carry no prepared
      // policy, so they use the sender session's stored mode, as worker spawns do.
      const senderMode =
        opts?.sessionPermissionPolicy?.mode ?? requesterSessionEntry?.permissionMode;
      // A child's report to its completion owner keeps its own delivery and carries no ceiling,
      // unless it is sent as the owner.
      // Neither does another agent's request to the agent trusted at Gateway startup to act as
      // the owner. That agent's own sends still limit its workers, even ones on the same agent.
      const limitingMode =
        (targetAgentId !== requesterAgentId &&
          getInProcessGatewayToolContext()?.isSessionOrchestrator?.(targetAgentId)) ||
        targetSessionEntry?.spawnedBy === requesterSession.canonicalKey ||
        (requesterSessionEntry?.completionOwnerSessionKey === targetSession.canonicalKey &&
          !getInProcessGatewayToolContext()?.isSessionOrchestrator?.(requesterAgentId)) ||
        mode === "resume"
          ? undefined
          : senderMode;
      const senderCeiling = resolveSenderPermissionCeiling(
        limitingMode,
        targetSessionEntry?.permissionMode,
      );
      const senderLabel = senderCeiling && senderMode && PERMISSION_MODE_LABELS[senderMode];
      const source = {
        agentId: requesterSession.agentId,
        sessionKey: requesterSession.canonicalKey,
        storePath: requesterSession.readSource?.path ?? requesterSession.storePath,
        entry: requesterSessionEntry,
      };
      const targetEndpoint = () => ({
        agentId: targetSession.agentId,
        sessionKey: targetSession.canonicalKey,
        storePath: targetSession.readSource?.path ?? targetSession.storePath,
        entry: targetSessionEntry,
      });
      const retainedSend = retain?.capture({
        runId,
        sessionKey: deliveryKey,
        targetAgentId,
        requesterParentOwned: requesterIsSubagent,
        args: { message, description, timeoutSeconds },
        readTarget: targetEndpoint,
        toolCallId,
      });
      let communication: Awaited<ReturnType<typeof prepareSessionsSendCommunication>>;
      try {
        communication = await prepareSessionsSendCommunication({
          config: cfg,
          allowApproval: opts?.retainedReplay ? false : undefined,
          sourcePermissionPolicy: opts?.sessionPermissionPolicy,
          sourceExecOverrides: opts?.execOverrides,
          expectTask: opts?.expectTargetTask,
          oneWay: timeoutSeconds === 0,
          source,
          target: targetEndpoint(),
          addressedJob,
          message,
          dispatchMessage,
          senderPermissionLabel: senderLabel,
          inputProvenance: forwarded,
          allowWorkerMessage: mode !== "notify" && mode !== "resume" && params.user === undefined,
          access: {
            sandboxed: opts?.sandboxed,
            requesterOwned: !runKey && visibleSession.requesterOwned,
            authorizationTargetSessionKey: runKey ?? authorizationTargetKey,
            controllerOnly: access.basis === "live-controller",
            ...targetScope,
            nativeParentLineage:
              persistentChildAccess &&
              !targetAcpMeta &&
              isSubagentSessionFromEntry(targetSession.canonicalKey, targetSessionEntry),
          },
          assertSourceCurrent: opts?.assertSourceCurrent,
          assertAccessCurrent: access.assertCurrent,
          signal: opts?.signal,
          callGateway: sendGatewayCall,
          ensureTarget:
            visibleSession.missing ||
            (allowMissingKey && (sessionKey === "main" || sessionKey === mainKey))
              ? async (assertCurrent) => {
                  await createConfiguredAgentMainSession({
                    mode,
                    inheritedToolPolicySource: opts?.inheritedToolPolicySource,
                    callGateway: sendGatewayCall,
                    agentId: targetAgentId,
                    sessionKey: deliveryKey,
                    requesterSessionKey,
                    useTrustedInProcessCreation: opts?.callGateway === undefined,
                    assertCurrent,
                  });
                  targetSession = await readSession(deliveryKey, targetAgentId);
                  targetSessionEntry = targetSession.store[targetSession.canonicalKey];
                  targetAcpMeta = await readAcpSessionMetaForEntryAsync({
                    sessionKey: targetSession.canonicalKey,
                    agentId: targetSession.agentId,
                    cfg,
                    entry: targetSessionEntry,
                  });
                  return targetEndpoint();
                }
              : undefined,
        });
      } catch (error) {
        return sendFailure(
          error instanceof CollectorContinuationError ? "error" : "forbidden",
          runKey
            ? formatErrorMessage(error).replaceAll(runKey, () => displayKey)
            : formatErrorMessage(error),
          displayKey,
          runId,
        );
      }
      try {
        const targetIsSubagent = isSubagentSessionFromEntry(
          targetSession.canonicalKey,
          targetSessionEntry,
          targetAcpMeta,
        );
        const reportsHere =
          readHandoverSupervisor(targetSessionEntry) === requesterSession.canonicalKey;
        const ownChild = targetSessionEntry?.spawnedBy === requesterSession.canonicalKey;
        const nativeChild = targetIsSubagent && !targetAcpMeta;
        // Notify stays passive (labeled context for the next turn); steer runs as its own turn.
        const deliveryMode = senderCeiling && mode === "steer" ? "followup" : mode;
        if (deliveryMode === "notify") {
          return await notifySessionsSendSession({
            // A passive notice changes no turn's tools, so it names only its origin.
            message: senderLabel
              ? `${formatSystemTurnPrompt(
                  `This notice came from session ${requesterSession.canonicalKey}, which runs in ${senderLabel}.`,
                )}\n\n${message}`
              : message,
            inputProvenance: forwarded,
            sessionKey: deliveryKey,
            targetAgentId,
            runId,
            displayKey,
            assertCurrent: communication.assertCurrent,
          });
        }
        const { workerMessageOwner } = communication;
        const inputProvenance = communication.inputProvenance ?? forwarded;
        const sendParams = buildSessionsSendAgentParams({
          message: communication.dispatchMessage,
          agentId: targetAgentId,
          sessionKey: deliveryKey,
          idempotencyKey: runId,
          nativeChild,
          inputProvenance,
          replyDestination: opts.replyDestination,
        });
        const fromOwnChild =
          requesterSessionEntry?.completionOwnerSessionKey === targetSession.canonicalKey;
        if (!workerMessageOwner && fromOwnChild) {
          return await recordSessionsSendForRequester({
            cfg,
            callGateway: communication.callGateway,
            runId,
            sendParams,
            sessionKey: deliveryKey,
            sessionStoreTarget: targetSession,
            preparedTargetSessionId: targetSessionEntry?.sessionId,
            assertSendCurrent: communication.assertCurrent,
            onSteerPending: (pending) => onSteerPending(pending ? displayKey : undefined),
            displayKey,
          });
        }
        if (
          deliveryMode === "resume" ||
          (mode === undefined &&
            resumeCaller &&
            !targetAcpMeta &&
            shouldResumeParentSubagent({
              cfg,
              caller: resumeCaller,
              childSessionKey: deliveryKey,
            }))
        ) {
          if (!resumeCaller) {
            throw new ToolInputError("Task resume requires an admitted parent tool caller.");
          }
          const attempt = await resumeSessionsSendTask({
            cfg,
            caller: resumeCaller,
            assertCurrent: communication.assertCurrent,
            targetAgentId,
            sessionKey: deliveryKey,
            displayKey,
            runId,
            sendParams,
            callGateway: communication.callGateway,
          });
          if (attempt.selfHeld && retainedSend && targetSessionEntry) {
            return retainedSend(attempt.selfHeld, "resume");
          }
          return attempt.result;
        }
        const startParams: Parameters<typeof dispatchSessionsSendFollowup>[0] = {
          cfg,
          callGateway: communication.callGateway,
          runId,
          mode: deliveryMode,
          ...(limitingMode && limitingMode !== "full"
            ? { senderPermissionMode: limitingMode }
            : {}),
          sendParams,
          workerMessageOwner,
          workerMessageAuthority: communication.workerMessageAuthority,
          mayCutStep: fromOwnChild || sameSession,
          targetSessionEntry,
          sourceOrigin: sameSession ? requesterOrigin : undefined,
          currentConversationOrigin: opts.currentConversationOrigin,
          sessionKey: deliveryKey,
          sessionStoreTarget: targetSession,
          requestedSessionKey: resolvedKey,
          allowActiveRunQueueDelivery:
            !senderCeiling && !sameSession && (timeoutSeconds === 0 || ownChild),
          ...targetScope,
          preparedTargetSessionId: targetSessionEntry?.sessionId,
          assertSendCurrent: communication.assertCurrent,
          onSteerPending: (pending) => onSteerPending(pending ? receiptKey : undefined),
          prepareFallback: async (fallbackSessionKey) => {
            const fallback = await readSession(fallbackSessionKey, targetAgentId);
            return prepareSessionsSendCommunication({
              config: cfg,
              allowApproval: opts?.retainedReplay ? false : undefined,
              sourcePermissionPolicy: opts?.sessionPermissionPolicy,
              sourceExecOverrides: opts?.execOverrides,
              source,
              target: {
                agentId: fallback.agentId,
                sessionKey: fallback.canonicalKey,
                storePath: fallback.readSource?.path ?? fallback.storePath,
                entry: fallback.store[fallback.canonicalKey],
              },
              message,
              dispatchMessage: sendParams.message,
              inputProvenance,
              access: { sandboxed: communication.sourceSandboxed },
              assertSourceCurrent: opts?.assertSourceCurrent,
              signal: opts?.signal,
              callGateway: sendGatewayCall,
            });
          },
        };
        const pluginOwner = getPluginRuntimeGatewayRequestScope()?.sessionSendCompletionOwner;
        let receiptKey = displayKey;
        if (runKey && targetSessionEntry) {
          const history = await createSessionHistoryVisibilityGuard({
            config: cfg,
            requesterAgentId,
            requesterSessionKey: effectiveRequesterKey,
            sandboxed: opts.sandboxed,
          });
          const historyAccess = await history.checkRow({
            key: runKey,
            agentId: targetAgentId,
            sessionId: targetSessionEntry.sessionId,
            archived: targetSessionEntry.archivedAt !== undefined,
          });
          if (historyAccess.allowed) {
            receiptKey = runKey;
          }
        }
        const replyContext = prepareSessionsSendReplyContext({
          requesterTarget: requesterSession,
          requesterSessionId: opts?.agentSessionId,
          callerOwnsCompletion:
            opts?.completionOwner === "caller" ||
            access.basis === "scoped-grant" ||
            Boolean(
              ownChild &&
              pluginOwner &&
              targetSessionEntry?.pluginOwnerId === pluginOwner.pluginId &&
              pluginOwner.requesterSessionKey === requesterSession.canonicalKey &&
              pluginOwner.childSessionKey === deliveryKey,
            ),
          requesterIsSubagent,
          ownedTask: communication.ownedTask,
          isIsolatedCronRequester,
          targetIsSubagent: targetIsSubagent || reportsHere,
          sameSession,
          context: {
            callGateway: gatewayCall,
            targetSessionKey: deliveryKey,
            targetAgentId,
            displayKey: receiptKey,
            replyTimeoutMs,
            requesterSessionKey,
            requesterAgentId,
            requesterOrigin,
            requesterChannel: opts?.agentChannel,
          },
        });
        const { start, completion, registryCompletion } = await dispatchSessionsSendFollowup(
          startParams,
          replyContext,
          {
            message,
            ownChild,
            persistentChildAccess,
            nativeChild,
            reportsHere: reportsHere && !targetAcpMeta,
            requesterSessionKey: requesterSession.canonicalKey,
            requesterAgentId,
            requesterTurnRunId: opts?.requesterTurnRunId,
            targetSession: targetSessionEntry,
            withRequesterAuthority,
          },
        );
        if (!start.ok && start.selfHeld && retainedSend && targetSessionEntry) {
          return retainedSend(start.selfHeld, "followup");
        }
        onAdmissionComplete(receiptKey);
        return await finishSessionsSendReply({
          start,
          completion,
          registryCompletion,
          requesterTurnRunId: opts?.requesterTurnRunId,
          replyContext,
          targetSession,
          cfg,
          requesterAgentId,
          workerMessageOwner,
          promptedAt,
          timeoutSeconds,
          deadlineAtMs: Date.now() + timeoutMs,
          signal: opts.signal,
          targetIsSubagent: targetIsSubagent || reportsHere,
          isIsolatedCronRequester,
        });
      } finally {
        communication.close();
      }
    },
  });
}

const PERMISSION_MODE_LABELS = {
  "read-only": "Read only",
  guarded: "Guarded",
  workspace: "Workspace",
  full: "Full access",
} as const;
