import { resolveCronStyleNow } from "../agents/current-time.js";
import type { ScheduledSessionAutomation } from "../auto-reply/reply/session-event-contract.js";
import {
  captureSessionEventTargetForHost as captureSessionEventTarget,
  enqueueSessionEventForHost as enqueueSessionEvent,
} from "../auto-reply/reply/session-event-handoff.js";
import { getLoadedChannelPluginForRead } from "../channels/plugins/registry-loaded.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readSessionEntryInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveSessionStoreIdentity } from "../gateway/session-store-key.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import { scheduledNoticeBatches, scheduledNoticePreparations } from "../infra/scheduled-notice.js";
import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-error.js";
import { resolveSystemEventQueueKey } from "../infra/system-event-ownership.js";
import { prepareAutomationSystemEvents } from "../infra/system-events.js";
import { PluginStateStoreError } from "../plugin-state/plugin-state-error.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { resolveHookExternalContentSource } from "../security/external-content-source.js";
import { isCronWithinActiveHours } from "./active-hours.js";
import { normalizeCronCompletionText } from "./completion-status.js";
import { isCronExecutionIdle } from "./execution-idle.js";
import { requiresExternalCronDelivery } from "./isolated-agent/delivery-target.js";
import {
  buildCronDeliveryTrace,
  collectFinalCronMessageToolTargets,
  finalizeCronPromptForResolvedTools,
  resolveCronDeliveryContext,
} from "./isolated-agent/run-delivery-trace.js";
import { resolveCronAgentSessionKey } from "./isolated-agent/session-key.js";
import { CronOperatorSourceError } from "./operator-source-error.js";
import { resolveCronAgentErrorClassification } from "./run-error-reason.js";
import { appendCronJobScratchPrompt, buildCronCommandBody } from "./run-prompt.js";
import { normalizeCronScheduledToolPolicy } from "./scheduled-tool-policy.js";
import { isCronScratchEffectivelyEmpty } from "./scratch-contract.js";
import { readCronScratchSnapshot } from "./scratch-read.js";
import type { CronServiceDeps } from "./service/state.js";
import { resolveCronDeliverySessionKey } from "./session-target.js";
import { resolveCronJobsStorePathFromConfigAsync } from "./store.js";
import type { CronResolvedDeliveryState, CronRunErrorClassification } from "./types.js";

type SessionRun = NonNullable<CronServiceDeps["runSessionEvent"]>;

function sameDeliveryThread(
  current: { channel: string; to: string; threadId?: string | number },
  admittedThreadId: string | number | undefined,
): boolean {
  if (current.threadId === admittedThreadId) {
    return true;
  }
  if (current.threadId !== undefined && admittedThreadId !== undefined) {
    return false;
  }
  const threadId = current.threadId ?? admittedThreadId;
  return (
    threadId !== undefined &&
    getLoadedChannelPluginForRead(current.channel)?.threading?.isThreadAddressedByTarget?.({
      to: current.to,
      threadId,
    }) === true
  );
}

export async function runCronSessionTurn(
  params: Parameters<SessionRun>[0] & {
    cfg: OpenClawConfig;
    agentId: string;
    sessionKey: string;
    cronStorePath?: string;
  },
): ReturnType<SessionRun> {
  const { job } = params;
  await params.prepare?.();
  params.assertCurrent();
  const queueKey = resolveSystemEventQueueKey(params.sessionKey, params.agentId);
  if (
    params.sessionPreparation &&
    (params.sessionPreparation.agentId !== params.agentId ||
      resolveSystemEventQueueKey(
        params.sessionPreparation.sessionKey,
        params.sessionPreparation.agentId,
      ) !== queueKey)
  ) {
    throw new Error("Automation session target changed after notice preparation");
  }
  const notices =
    params.sessionPreparation?.notices ??
    (await prepareAutomationSystemEvents(queueKey, job, job.state.runningAtMs));
  const batch = scheduledNoticeBatches.get(notices.assertCurrent);
  let noticesStarted = false;
  let exposure: Promise<void> | undefined;
  let noticePreflightFailure: CronRunErrorClassification | undefined;
  let operator: Awaited<
    ReturnType<typeof import("../gateway/cron-operator-source.js").restoreCronOperatorSource>
  >;
  using _ = { [Symbol.dispose]: () => operator?.release() };
  let operatorAdmissionFailure: CronRunErrorClassification | undefined;
  const assertCurrent = () => {
    params.assertCurrent();
    if (!noticesStarted) {
      notices.assertCurrent();
    }
  };
  const restoreOperator = async (
    signal?: AbortSignal,
  ): Promise<Pick<ScheduledSessionAutomation, "operatorAuthority">> => {
    operator?.release();
    operator = undefined;
    const { restoreCronOperatorSource } = await import("../gateway/cron-operator-source.js");
    try {
      operator = await restoreCronOperatorSource({
        job,
        target: { agentId: params.agentId, sessionKey: params.sessionKey },
        signal,
        deliveryAttemptFence: params.deliveryAttemptFence,
      });
    } catch (error) {
      if (error instanceof CronOperatorSourceError) {
        operatorAdmissionFailure = { kind: "permanent" };
      } else if (
        isOperatorAuthorityUnavailable(error) ||
        (error instanceof GatewayDispatchUnavailableError && error.retryable)
      ) {
        operatorAdmissionFailure = { kind: "reason", reason: "server_error" };
      }
      throw error;
    }
    assertCurrent();
    return { operatorAuthority: operator?.authority };
  };
  try {
    const delivery =
      job.payload.kind === "agentTurn" ? await resolveCronDeliveryContext(params) : undefined;
    assertCurrent();
    const policy = normalizeCronScheduledToolPolicy(job.scheduledToolPolicy);
    const expectedTarget = await captureSessionEventTarget(params.agentId, params.sessionKey, {
      assertCurrent,
    });
    assertCurrent();
    const admission = job.operatorSource ? await restoreOperator(params.abortSignal) : undefined;
    const requestedChat = delivery?.deliveryRequested && delivery.deliveryPlan.mode !== "webhook";
    const deliverySessionKey = resolveCronDeliverySessionKey(job);
    const resultInRunSession =
      deliverySessionKey !== undefined &&
      resolveSystemEventQueueKey(
        resolveCronAgentSessionKey({
          sessionKey: deliverySessionKey,
          agentId: params.agentId,
          mainKey: params.cfg.session?.mainKey,
          cfg: params.cfg,
        }),
        params.agentId,
      ) === queueKey;
    const conversationDelivery = Boolean(
      requestedChat &&
      delivery &&
      !delivery.resolvedDelivery.ok &&
      !delivery.resolvedDelivery.sourceConversationUnavailable &&
      !requiresExternalCronDelivery(delivery.deliveryPlan, delivery.resolvedDelivery) &&
      (resultInRunSession || job.sourceConversation),
    );
    const resultConversation =
      conversationDelivery && !resultInRunSession ? job.sourceConversation : undefined;
    const deliverySuppressionReason =
      delivery && !delivery.resolvedDelivery.ok
        ? delivery.resolvedDelivery.deliverySuppressionReason
        : undefined;
    const deliveryError =
      requestedChat &&
      !delivery.resolvedDelivery.ok &&
      !conversationDelivery &&
      !deliverySuppressionReason
        ? delivery.resolvedDelivery.error.message
        : undefined;
    const route = delivery
      ? delivery.resolvedDelivery.ok
        ? delivery.resolvedDelivery
        : undefined
      : params.deliveryContext;
    let checkedDeliveryConfig: OpenClawConfig | undefined;
    const assertDeliveryConfig = (cfg: OpenClawConfig | undefined) => {
      if (cfg && cfg !== getRuntimeConfig()) {
        throw new Error("Automation delivery policy changed before send");
      }
    };
    const assertDeliveryCurrent = () => assertDeliveryConfig(checkedDeliveryConfig);
    const checkDelivery = async () => {
      await params.prepare?.();
      assertCurrent();
      const cfg = getRuntimeConfig();
      if (delivery) {
        const current = await resolveCronDeliveryContext({ ...params, cfg });
        assertCurrent();
        const sameRoute = conversationDelivery
          ? !current.resolvedDelivery.ok &&
            !current.resolvedDelivery.sourceConversationUnavailable &&
            !requiresExternalCronDelivery(current.deliveryPlan, current.resolvedDelivery)
          : current.resolvedDelivery.ok &&
            route &&
            current.resolvedDelivery.channel === route.channel &&
            current.resolvedDelivery.to === route.to &&
            current.resolvedDelivery.accountId === route.accountId &&
            sameDeliveryThread(current.resolvedDelivery, route.threadId);
        if (!current.deliveryRequested || !sameRoute) {
          throw new Error(
            "Automation delivery policy or route changed while queued; inspect the run and retry with the current destination",
          );
        }
      }
      assertDeliveryConfig(cfg);
      return cfg;
    };
    const beforeDeliver = async () => {
      checkedDeliveryConfig = await checkDelivery();
      await params.deliveryAttemptFence?.beforeAttempt();
      assertCurrent();
    };
    const scratch = (
      params.sessionPreparation?.scratch ??
      (
        await readCronScratchSnapshot(
          params.cronStorePath ?? (await resolveCronJobsStorePathFromConfigAsync(params.cfg)),
          { kind: "job", jobId: job.id, createdAtMsFallback: job.createdAtMs },
          {},
          { assertCurrent, signal: params.abortSignal },
        )
      )?.state
    )?.scratch;
    assertCurrent();
    if (
      notices.events.length === 0 &&
      job.payload.kind === "agentTurn" &&
      job.payload.skipIfScratchEmpty &&
      isCronScratchEffectivelyEmpty(scratch?.content)
    ) {
      return {
        status: "ok",
        summary: "Automation scratch is explicitly empty",
        executionStarted: false,
        delivered: false,
        deliveryAttempted: false,
        deliverySuppressionReason: "empty",
      };
    }
    const baseSessionKey = parseAgentSessionKey(params.sessionKey)?.rest ?? params.sessionKey;
    const externalSource =
      (job.payload.kind === "agentTurn" ? job.payload.externalContentSource : undefined) ??
      resolveHookExternalContentSource(baseSessionKey);
    const promptTimeMs = Date.now();
    let sessionId: string | undefined;
    if (batch) {
      scheduledNoticePreparations.set(
        assertCurrent,
        (assertInputCurrent, source) =>
          (exposure ??= batch.markExposure(assertInputCurrent, source).catch((error: unknown) => {
            if (
              error instanceof PluginStateStoreError &&
              error.code === "PLUGIN_STATE_WRITE_FAILED" &&
              isSqliteLockError(error.cause) &&
              !hasSqliteWorkerOutcomeUnknown(error)
            ) {
              noticePreflightFailure = { kind: "transient-preflight" };
            }
            throw error;
          })),
      );
    }
    const receipt = enqueueSessionEvent(params.text, {
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      source: "cron",
      contextKey: `cron:${job.id}`,
      expectedTarget,
      createIfMissing: true,
      deliveryContext: route,
      abortSignal: params.abortSignal,
      scheduledAutomation: {
        job,
        readOwnerReadOnly:
          policy?.mode === "account"
            ? async () => {
                // The saved scheduling address survives retargeting and session scope changes.
                const { agentId, canonicalKey: sessionKey } = resolveSessionStoreIdentity({
                  cfg: params.cfg,
                  agentId: job.owner?.agentId,
                  sessionKey: policy.ownerSessionKey,
                  preserveQualifiedAddress: true,
                });
                const owner = await readSessionEntryInWorker({
                  agentId,
                  sessionKey,
                  storePath: resolveSessionStorePathCore(params.cfg.session?.store, { agentId }),
                  projection: "list",
                  readConsistency: "latest",
                });
                return owner?.permissionMode === "read-only";
              }
            : undefined,
        occurrence: params.occurrence,
        ...admission,
        readmitOperator: admission ? restoreOperator : undefined,
        admissionSource: params.admissionSource,
        providerRunSlot: params.providerRunSlot,
        prepare: params.prepare,
        preparePrompt: async (cfg) => {
          const { applyLegacyHeartbeatPromptContribution } =
            await import("../infra/heartbeat-compat.js");
          const message = await applyLegacyHeartbeatPromptContribution({
            cfg,
            jobId: job.id,
            name: job.name,
            agentId: params.agentId,
            sessionKey: expectedTarget.sessionKey!,
            prompt: params.text,
            assertCurrent,
          });
          assertCurrent();
          const { commandBody } = buildCronCommandBody({
            job,
            cfg,
            message,
            baseSessionKey,
            hookExternalContentSource: externalSource,
            ...resolveCronStyleNow(cfg, promptTimeMs),
          });
          assertCurrent();
          const prompt = appendCronJobScratchPrompt(commandBody, scratch);
          return notices.events.length
            ? `${prompt}\n\nPending session notices:\n${notices.events.map((event) => event.text).join("\n")}`
            : prompt;
        },
        executionIdentity: params.executionIdentity,
        deliveryAttemptFence:
          requestedChat && (route || conversationDelivery)
            ? {
                recordWithheld: params.deliveryAttemptFence?.recordWithheld,
                prepare: async () => {
                  await checkDelivery();
                },
                beforeAttempt: beforeDeliver,
                assertCurrent: () => {
                  params.deliveryAttemptFence?.assertCurrent();
                  assertDeliveryCurrent();
                },
              }
            : params.deliveryAttemptFence,
        assertCurrent,
        bindSessionCreation: (operation) => notices.bindCreation(operation),
        beforeDeliver,
        assertDeliveryCurrent,
        waitForIdle: params.waitForIdle
          ? (signal, operation) => params.waitForIdle!(expectedTarget.sessionKey, signal, operation)
          : undefined,
        beforeStart: (operation) => {
          const cfg = getRuntimeConfig();
          if (
            !isCronWithinActiveHours(
              job.activeHours,
              Date.now(),
              cfg.agents?.defaults?.userTimezone,
            )
          ) {
            return "active-hours";
          }
          return job.idleOnly &&
            !isCronExecutionIdle(cfg, job, params.agentId, expectedTarget.sessionKey, operation)
            ? "busy"
            : true;
        },
        onStarted: (source) => {
          if (source === "cli") {
            notices.settleStarted();
          } else {
            notices.start();
          }
          noticesStarted = true;
        },
        sourceDelivery: delivery?.sourceDelivery,
        ...(resultConversation && { resultConversation }),
        finalizePromptForResolvedTools: delivery
          ? (candidate) =>
              finalizeCronPromptForResolvedTools({
                ...candidate,
                execution: "conversation",
                deliveryRequested: delivery.deliveryRequested,
                resolvedDelivery: delivery.resolvedDelivery,
                sourceDelivery: delivery.sourceDelivery,
                messageToolFormatPrompt: delivery.messageToolFormatPrompt,
              })
          : undefined,
        onLaneWait: params.onLaneWait,
        onExecutionStarted: (info) => {
          sessionId = info.sessionId;
          params.onExecutionStarted?.({
            jobId: job.id,
            agentId: params.agentId,
            sessionId,
            sessionKey: info.sessionKey,
            runId: info.runId,
            provider: info.provider,
            model: info.model,
            isFallback: info.isFallback,
            phase: "runner_entered",
          });
        },
        onExecutionPhase: params.onExecutionPhase,
        onPotentialSideEffects: params.onPotentialSideEffects,
        onReplyCommitted: params.onReplyCommitted,
      },
      deliver: delivery
        ? Boolean(requestedChat && !deliveryError && !deliverySuppressionReason)
        : true,
    });
    const result = await receipt.settled;
    const unsubmittedNoticeAtMs =
      exposure && batch && !noticesStarted
        ? await exposure.then(
            () => batch.restoreUnsubmitted(),
            () => undefined,
          )
        : undefined;
    const confirmedNoticeFailure =
      result.status === "failed" && !result.executionStarted ? noticePreflightFailure : undefined;
    const failureClassification =
      confirmedNoticeFailure ?? result.automationResult?.errorClassification;
    const conversationDelivered =
      conversationDelivery && result.conversationResultCommitted === true;
    const delivered = result.deliveryAmbiguous
      ? undefined
      : result.delivered || conversationDelivered;
    const finalDeliveredRoutes = result.deliveredRoutes?.length
      ? result.deliveredRoutes.flatMap((deliveredRoute) => {
          const channel = deliveredRoute.channel?.trim();
          if (!channel) {
            return [];
          }
          const to = deliveredRoute.to?.trim() || undefined;
          const accountId = deliveredRoute.accountId?.trim() || undefined;
          const threadId =
            typeof deliveredRoute.threadId === "number"
              ? Number.isFinite(deliveredRoute.threadId)
                ? String(deliveredRoute.threadId)
                : undefined
              : deliveredRoute.threadId?.trim() || undefined;
          return [
            {
              channel,
              ...(to ? { to } : {}),
              ...(accountId ? { accountId } : {}),
              ...(threadId ? { threadId } : {}),
            },
          ];
        })
      : undefined;
    const finalMessageToolSentTo = delivery
      ? collectFinalCronMessageToolTargets({
          sourceDeliveryOutcome: result.sourceDeliveryOutcome ?? {
            visibleDeliveries: [],
            verifiedMessageToolDelivery: false,
            satisfiesSourceDelivery: delivered === true,
            unverifiedMessageToolDelivery: false,
          },
          resolvedDelivery: delivery.resolvedDelivery,
        })
      : undefined;
    const hasFinalMessageToolReport = (finalMessageToolSentTo?.length ?? 0) > 0;
    const finalSuppressionReason = result.deliverySuppressionReason ?? deliverySuppressionReason;
    const hasFinalOutput =
      !result.admissionDeferred &&
      result.status === "completed" &&
      result.executionStarted !== false &&
      result.automationResult?.result?.outcome !== "no_change" &&
      (hasFinalMessageToolReport ||
        (finalSuppressionReason === undefined &&
          ((finalDeliveredRoutes?.length ?? 0) > 0 ||
            conversationDelivered ||
            normalizeCronCompletionText(result.summary) !== undefined)));
    return {
      ...result.automationResult,
      ...(unsubmittedNoticeAtMs !== undefined && { unsubmittedNoticeAtMs }),
      status: result.admissionDeferred ? "skipped" : result.status === "completed" ? "ok" : "error",
      admissionDeferred: result.admissionDeferred,
      admissionDeferredReason: result.admissionDeferredReason,
      interruptedByRestart: result.interruptedByRestart,
      errorClassification:
        operatorAdmissionFailure ??
        (result.terminalOutcome
          ? resolveCronAgentErrorClassification(
              result.terminalOutcome,
              result.errorReason,
              failureClassification,
            )
          : failureClassification),
      error:
        confirmedNoticeFailure && !operatorAdmissionFailure
          ? "Notice inbox is busy. The notice is still queued."
          : (result.error ??
            (result.status === "cancelled" ? "Automation session turn was cancelled" : undefined)),
      summary: result.summary,
      sessionId,
      sessionKey: expectedTarget.sessionKey,
      executionStarted: result.executionStarted,
      delivered,
      hasFinalOutput,
      deliveryState: result.deliveryAmbiguous
        ? ({
            status: "unknown",
            failureNotification: { status: "not-requested" },
          } satisfies CronResolvedDeliveryState)
        : undefined,
      deliveryError: result.deliveryError ?? deliveryError,
      deliveryAttempted: result.deliveryAttempted || conversationDelivered,
      deliverySuppressionReason: finalSuppressionReason,
      ...(finalDeliveredRoutes?.length ? { finalDeliveredRoutes } : {}),
      ...(delivery
        ? {
            delivery: buildCronDeliveryTrace({
              deliveryPlan: delivery.deliveryPlan,
              resolvedDelivery: delivery.resolvedDelivery,
              sourceDeliveryOutcome: result.sourceDeliveryOutcome ?? {
                visibleDeliveries: [],
                verifiedMessageToolDelivery: false,
                satisfiesSourceDelivery: delivered === true,
                unverifiedMessageToolDelivery: false,
              },
              fallbackUsed: conversationDelivered,
              delivered,
            }),
            finalMessageToolSentTo,
          }
        : {}),
      ...(result.nextCheckMs !== undefined ? { nextCheck: { delayMs: result.nextCheckMs } } : {}),
    };
  } catch (error) {
    if (!operatorAdmissionFailure) {
      throw error;
    }
    return {
      status: "error",
      error: error instanceof Error ? error.message : String(error),
      errorClassification: operatorAdmissionFailure,
      executionStarted: false,
    };
  } finally {
    if (batch) {
      scheduledNoticePreparations.delete(assertCurrent);
    }
    if (!params.sessionPreparation) {
      notices.release();
    }
  }
}
