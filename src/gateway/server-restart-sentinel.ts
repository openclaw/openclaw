import {
  resolveCorrelatedSubagentDelivery,
  settleCorrelatedSubagentDelivery,
} from "../agents/subagents/completion/subagent-completion-delivery.js";
import type { CliDeps } from "../cli/deps.types.js";
import { getRuntimeConfig } from "../config/io.js";
import { resolveSystemMainSessionTarget } from "../config/sessions.js";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import { removeCronRunContinuationSessionIfIdle } from "../cron/run-continuation-cleanup.js";
import {
  captureDeliveryQueueStateContext,
  type DeliveryQueueStateContext,
} from "../infra/delivery-queue-state-context.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import {
  clearRestartSentinelIfRevision,
  formatRestartSentinelMessage,
  summarizeRestartSentinel,
} from "../infra/restart-sentinel.js";
import {
  recoverPendingSessionDeliveries,
  type SessionDeliveryRecoveryLogger,
  type SettleSessionDeliveryFn,
} from "../infra/session-delivery-queue-recovery.js";
import {
  isContinuationSessionDelivery,
  type QueuedSessionDelivery,
} from "../infra/session-delivery-queue.records.js";
import { isPendingControlPlaneUpdateRestartSentinel } from "../infra/update-control-plane-sentinel.js";
import { renderUpdateRunNotice } from "../infra/update-run-conversation-notice.js";
import { recordUpdateRunVerificationAsync as recordUpdateRunVerification } from "../infra/update-run-write.async.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../process/gateway-work-admission.js";
import { waitForAgentDatabasePreparation } from "../state/agent-database-preparation-context.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { deliverQueuedGeneratedMediaCompletion } from "./server-restart-sentinel-agent-delivery.js";
import { deliverQueuedSessionDeliveryCore } from "./server-restart-sentinel-delivery.js";
import {
  deliverRestartSentinelNotice,
  enqueueRestartSentinelNotice,
} from "./server-restart-sentinel-notice.js";
import {
  readRestartSentinelStartupSnapshot,
  type PendingUpdateSentinelIdentity,
} from "./server-restart-sentinel-snapshot.js";
import { finalizeRestartUpdateRun } from "./server-restart-update-run.js";
import { recordLatestUpdateRestartSentinel } from "./server-update-sentinel.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";
import { findCanonicalStoreMatch } from "./session-utils-store-selection.js";
import { resolveGatewaySessionStoreTargetInWorker } from "./session-utils-store-worker.js";
import { runStartupTasks, type StartupTask } from "./startup-tasks.js";
import { resolveUpdateNoticeDetails } from "./update-run-notice-links.js";
import {
  hasUpdateChatOrigin,
  recordUpdateRunNoticeSkipped,
  resolveUpdateRunNoticeTarget,
} from "./update-run-notice-target.js";
import {
  appendUpdateRunFinishedNotice,
  createUpdateRunNotifier,
} from "./update-run-notice.runtime.js";

const log = createSubsystemLogger("gateway/restart-sentinel");
const CONTROL_PLANE_UPDATE_PENDING_RETRY_DELAY_MS = 2_000;
const CONTROL_PLANE_UPDATE_PENDING_MAX_ATTEMPTS = 900;

export const settleQueuedSessionDelivery: SettleSessionDeliveryFn = async (
  entry,
  outcome,
  queueContext,
) => {
  await settleCorrelatedSubagentDelivery(entry, outcome, queueContext);
  await removeCronRunContinuationSessionIfIdle(entry.sessionKey, entry.id, queueContext);
};

export async function deliverQueuedSessionDelivery(params: {
  deps: CliDeps;
  entry: QueuedSessionDelivery;
  queueContext?: OpenClawStateWorkerContext;
  stateDir?: string;
  resolveGatewayContext?: import("./server-methods/types.js").GatewayContextResolver;
}) {
  const queueContext =
    params.queueContext ??
    (params.stateDir === undefined
      ? captureOpenClawStateWorkerContext()
      : captureOpenClawStateWorkerContext({
          env: { ...process.env, OPENCLAW_STATE_DIR: params.stateDir },
        }));
  queueContext.admission.assertCurrent();
  if (isContinuationSessionDelivery(params.entry)) {
    // Continuation's delivery core lives in server-restart-sentinel-delivery.ts.
    await deliverQueuedSessionDeliveryCore({
      deps: params.deps,
      entry: params.entry,
      queueContext,
      resolveGatewayContext: params.resolveGatewayContext,
    });
    return;
  }
  if (params.entry.kind !== "agentTurn" || !params.entry.expectedMediaUrls?.length) {
    return;
  }
  const queuedEntry = resolveCorrelatedSubagentDelivery(params.entry);
  if (queuedEntry.kind !== "agentTurn") {
    return;
  }
  if (queuedEntry.requesterBinding) {
    await deliverQueuedGeneratedMediaCompletion({
      ...params,
      ...queuedEntry.requesterBinding,
      entry: queuedEntry,
      queueContext,
      canonicalKey: queuedEntry.requesterBinding.sessionKey,
    });
    return;
  }
  const cfg = getRuntimeConfig();
  const { agentId, store, storeKeys, storePath, canonicalKey } =
    await resolveGatewaySessionStoreTargetInWorker({
      cfg,
      key: queuedEntry.sessionKey,
      env: queueContext.environment,
      assertActive: () => queueContext.admission.assertCurrent(),
    });
  queueContext.admission.assertCurrent();
  await deliverQueuedGeneratedMediaCompletion({
    ...params,
    entry: queuedEntry,
    queueContext,
    canonicalKey,
    agentId,
    storePath,
    sessionEntry: findCanonicalStoreMatch(store, storeKeys)?.entry,
  });
}

export async function recoverPendingProducedSessionDeliveries(params: {
  deps: CliDeps;
  queueContext: OpenClawStateWorkerContext;
  log?: SessionDeliveryRecoveryLogger;
  maxEnqueuedAt?: number;
  resolveGatewayContext?: import("./server-methods/types.js").GatewayContextResolver;
}) {
  return await recoverPendingSessionDeliveries({
    queueContext: params.queueContext,
    deliver: (entry, { queueContext }) =>
      deliverQueuedSessionDelivery({ ...params, entry, queueContext }),
    log: params.log ?? log,
    maxEnqueuedAt: params.maxEnqueuedAt,
    onSettled: settleQueuedSessionDelivery,
  });
}

async function loadRestartSentinelStartupTask(params: {
  scheduler: GatewayScheduler;
  startupStartedAt?: number;
  signal: AbortSignal;
  deps: CliDeps;
  attempt?: number;
  context: DeliveryQueueStateContext;
  shouldRun?: () => boolean;
  pendingUpdate?: PendingUpdateSentinelIdentity;
  trackWork?: (work: Promise<unknown>) => void;
}): Promise<StartupTask | null> {
  const noticeContext = params.context;
  const queueContext = noticeContext.workerContext;
  const env = queueContext.environment;
  const snapshot = await readRestartSentinelStartupSnapshot(params);
  if (!snapshot) {
    return null;
  }
  const { sentinel, pendingUpdate, pendingSnapshotSuperseded } = snapshot;
  let { updateRun } = snapshot;
  const payload = sentinel.payload;
  const sentinelRevision = sentinel.revision;
  if (payload.kind === "update") {
    recordLatestUpdateRestartSentinel(payload);
  }
  const sessionKey = updateRun?.origin.sessionKey ?? payload.sessionKey?.trim();
  const message = formatRestartSentinelMessage(payload);
  const updateRunId = updateRun?.runId;
  const summary = summarizeRestartSentinel(payload);

  const waitForSessionDatabase = async (key: string, agentId?: string) => {
    const target = resolveSessionStoreIdentity({
      cfg: getRuntimeConfig(),
      sessionKey: key,
      agentId,
    });
    await waitForAgentDatabasePreparation(target.agentId, { env, signal: params.signal });
    queueContext.admission.assertCurrent();
  };

  const run = async () => {
    if (params.signal.aborted || params.shouldRun?.() === false) {
      return { status: "skipped" as const, reason: "gateway-stopped" };
    }
    let routedSessionKey = sessionKey;
    let wakeAgentId: string | undefined;
    if (isPendingControlPlaneUpdateRestartSentinel(payload) && !pendingSnapshotSuperseded) {
      const attempt = params.attempt ?? 0;
      if (attempt < CONTROL_PLANE_UPDATE_PENDING_MAX_ATTEMPTS) {
        const cancel = () => retry.cancel();
        const retry = params.scheduler.schedule({
          id: "restart-sentinel:pending-update",
          delayMs: CONTROL_PLANE_UPDATE_PENDING_RETRY_DELAY_MS,
          run: () => {
            params.signal.removeEventListener("abort", cancel);
            if (params.signal.aborted || params.shouldRun?.() === false) {
              return undefined;
            }
            const work = runWithGatewayIndependentRootWorkAdmission(
              () =>
                scheduleRestartSentinelWake({
                  ...params,
                  attempt: attempt + 1,
                  ...(pendingUpdate ? { pendingUpdate } : {}),
                }),
              "restart-sentinel:wake",
              params.signal,
            ).catch((err: unknown) => {
              if (!params.signal.aborted) {
                log.warn(
                  `restart sentinel pending update retry failed: ${formatErrorMessage(err)}`,
                );
              }
            });
            params.trackWork?.(work);
            return work;
          },
        });
        params.signal.addEventListener("abort", cancel, { once: true });
        return { status: "skipped" as const, reason: "update-restart-pending" };
      }
      log.warn(`${summary}: update restart sentinel remained pending after retry window`, {
        sessionKey,
        reason: payload.stats?.reason ?? null,
      });
      if (updateRunId) {
        updateRun = await finalizeRestartUpdateRun(payload, true, noticeContext);
      }
    }

    if (updateRun?.status === "running") {
      return { status: "skipped" as const, reason: "update-restart-pending" };
    }

    if (
      payload.kind === "update" &&
      (!updateRun || !hasUpdateChatOrigin(updateRun) || !sessionKey)
    ) {
      if (updateRun && updateRun.verification.noticeDelivered === undefined) {
        await recordUpdateRunNoticeSkipped(updateRun.runId, "no delivery target", env);
      }
      await clearRestartSentinelIfRevision(sentinelRevision, env);
      return { status: "ran" as const };
    }
    if (sessionKey) {
      await waitForSessionDatabase(sessionKey);
    }
    if (
      updateRun?.steps.some((step) => step.step === "notice:ack" && step.status === "completed")
    ) {
      const notify = await createUpdateRunNotifier(
        updateRun,
        getRuntimeConfig,
        params.deps,
        undefined,
        noticeContext,
      );
      const result = await notify(updateRun, "finished");
      if (!result.owned) {
        return { status: "skipped" as const, reason: "update-notice-unowned" };
      }
      await clearRestartSentinelIfRevision(sentinelRevision, env);
      return { status: "ran" as const };
    }

    if (!routedSessionKey) {
      const controlPlaneOnlyAcknowledgement =
        (payload.kind === "config-patch" || payload.kind === "config-apply") &&
        (typeof payload.message !== "string" || payload.message.trim().length === 0) &&
        !payload.deliveryContext &&
        payload.threadId == null;
      if (controlPlaneOnlyAcknowledgement) {
        const consumed = await clearRestartSentinelIfRevision(sentinelRevision, env);
        if (!consumed) {
          log.info(`${summary}: newer restart sentinel preserved while consuming acknowledgement`);
        }
        return { status: "ran" as const };
      }
      const systemTarget = resolveSystemMainSessionTarget(getRuntimeConfig());
      routedSessionKey = systemTarget.sessionKey;
      wakeAgentId = systemTarget.agentId;
      await waitForSessionDatabase(routedSessionKey, wakeAgentId);
    }

    const cfg = getRuntimeConfig();
    const sessionTarget = await resolveGatewaySessionStoreTargetInWorker({
      cfg,
      key: routedSessionKey,
      agentId: wakeAgentId,
      env,
      assertActive: () => queueContext.admission.assertCurrent(),
    });
    queueContext.admission.assertCurrent();
    const { canonicalKey } = sessionTarget;
    const match = findCanonicalStoreMatch(sessionTarget.store, sessionTarget.storeKeys);
    const entry = match?.entry;
    const session = {
      cfg,
      ...sessionTarget,
      entry,
      legacyKey: match?.key !== canonicalKey ? match?.key : undefined,
    };
    const target = await resolveUpdateRunNoticeTarget({
      cfg,
      sessionKey,
      session,
      env,
      explicitDeliveryContext: sessionKey ? payload.deliveryContext : undefined,
      threadId: sessionKey ? payload.threadId : undefined,
    });
    queueContext.admission.assertCurrent();
    if (target.kind === "none") {
      await recordUpdateRunNoticeSkipped(updateRunId, target.reason, env);
      await clearRestartSentinelIfRevision(sentinelRevision, env);
      return { status: "ran" as const };
    }
    const noticeMessage = updateRun
      ? (renderUpdateRunNotice(
          updateRun,
          "finished",
          resolveUpdateNoticeDetails(cfg, target.kind === "internal" ? "internal" : "channel"),
        ) ?? message)
      : message;
    const route = target.kind === "route" ? target.route : undefined;
    let noticeQueueId: string | undefined;
    let noticeQueueCreated = false;

    const completedConfigRestart =
      (payload.kind === "config-patch" || payload.kind === "config-apply") &&
      payload.status === "ok" &&
      payload.stats?.requiresRestart === true &&
      params.startupStartedAt !== undefined &&
      payload.ts < params.startupStartedAt;
    if (
      target.kind === "internal" &&
      !completedConfigRestart &&
      !updateRun?.verification.noticeDelivered
    ) {
      const { agentId, entry: internalEntry, storePath } = target.session;
      const append = updateRunId
        ? appendUpdateRunFinishedNotice
        : appendAssistantMessageToSessionTranscript;
      const notice = await append({
        agentId,
        sessionKey: canonicalKey,
        expectedSessionId: internalEntry.sessionId,
        expectedLifecycleRevision: internalEntry.lifecycleRevision ?? null,
        storePath,
        text: noticeMessage,
        idempotencyKey: updateRunId
          ? `update-run-finished:${updateRunId}`
          : `restart-sentinel-notice:${canonicalKey}:${sentinelRevision}`,
      }).catch((error: unknown) => ({ ok: false as const, reason: formatErrorMessage(error) }));
      if (notice.ok && updateRunId) {
        await recordUpdateRunVerification(updateRunId, { noticeDelivered: true }, { env });
      }
      if (!notice.ok) {
        log.warn(`${summary}: internal restart notice append failed: ${notice.reason}`, {
          sessionKey: canonicalKey,
        });
        throw new Error(`Restart notice could not be persisted: ${notice.reason}`);
      }
    }

    if (route && !updateRun?.verification.noticeDelivered) {
      const queuedNotice = await enqueueRestartSentinelNotice(
        {
          cfg,
          ...route,
          message: noticeMessage,
          sessionKey: canonicalKey,
          revision: sentinelRevision,
          ...(updateRunId ? { deliveryIntentId: `update-run-finished:${updateRunId}` } : {}),
        },
        noticeContext,
      );
      noticeQueueId = queuedNotice.id;
      noticeQueueCreated = queuedNotice.created;
    }

    const consumed = await clearRestartSentinelIfRevision(sentinelRevision, env);
    if (params.signal.aborted || params.shouldRun?.() === false) {
      return { status: "skipped" as const, reason: "gateway-stopped" };
    }
    if (!consumed) {
      log.info(`${summary}: newer restart sentinel preserved while draining durable work`, {
        sessionKey: canonicalKey,
      });
    }

    if (route && noticeQueueId && noticeQueueCreated) {
      const delivered = await deliverRestartSentinelNotice(
        {
          deps: params.deps,
          cfg,
          sessionKey: canonicalKey,
          summary,
          message: noticeMessage,
          ...route,
          queueId: noticeQueueId,
        },
        noticeContext,
      );
      if (delivered && updateRunId) {
        await recordUpdateRunVerification(updateRunId, { noticeDelivered: true }, { env });
      }
    } else if (noticeQueueId && !noticeQueueCreated) {
      log.info(`${summary}: durable restart notice already owned`, { sessionKey: canonicalKey });
    }

    return { status: "ran" as const };
  };

  return {
    source: "restart-sentinel",
    ...(sessionKey ? { sessionKey } : {}),
    run,
  };
}

export async function scheduleRestartSentinelWake(params: {
  scheduler: GatewayScheduler;
  startupStartedAt?: number;
  signal: AbortSignal;
  deps: CliDeps;
  attempt?: number;
  context?: DeliveryQueueStateContext;
  shouldRun?: () => boolean;
  pendingUpdate?: PendingUpdateSentinelIdentity;
  trackWork?: (work: Promise<unknown>) => void;
}) {
  if (params.signal.aborted || params.shouldRun?.() === false) {
    return;
  }
  const task = await loadRestartSentinelStartupTask({
    ...params,
    context: params.context ?? captureDeliveryQueueStateContext(),
  });
  if (!task) {
    return;
  }
  await runStartupTasks({ tasks: [task], log });
}
