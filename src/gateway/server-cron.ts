import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { captureSessionMcpRuntimeRetirement } from "../agents/agent-bundle-mcp-manager-api.js";
import { prepareAgentRunTerminalReply } from "../agents/agent-run-terminal-reply.js";
import { listAgentIds, tryResolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import { stopSessionExecProcesses } from "../agents/bash-process-control.js";
import * as embeddedRuns from "../agents/embedded-agent-runner/runs.js";
import { loadPreparedInboundPluginRegistry } from "../agents/prepared-model-runtime.inbound-registry.js";
import type { CliDeps } from "../cli/deps.types.js";
import { DEFAULT_CRON_ENABLED } from "../config/cron-limits.js";
import { getRuntimeConfig } from "../config/io.js";
import { resolveSessionStoreCompatibilityAgentId } from "../config/legacy.default-agent-owner.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { listKnownSessionStoreAgentIdsAsync } from "../config/sessions/targets-runtime.js";
import { listConfiguredSessionStoreAgentIds } from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveCronJobEffectiveAgentId,
  tryResolveCronJobEffectiveAgentId,
} from "../cron/agent-id.js";
import { redactCronCommandSummaryForExternalDelivery } from "../cron/command-output-summary.js";
import { isCronExecutionIdle } from "../cron/execution-idle.js";
import { cronScriptFailureMetadata, cronScriptFailureOutcome } from "../cron/script-failure.js";
import { CronService } from "../cron/service.js";
import { resolveCronSessionTargetSessionKey } from "../cron/session-target.js";
import { createCronScriptRuntime } from "../cron/trigger-script.js";
import type {
  CronDeliveryTraceMessageTarget,
  CronEvent,
  CronJob,
  CronStoredJob,
} from "../cron/types.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { emitLegacyHeartbeatCronOutcome } from "../infra/heartbeat-events.js";
import { mergeSsrFPolicies } from "../infra/net/ssrf.js";
import { listConfiguredMessageChannels } from "../infra/outbound/channel-selection.js";
import { getChildLogger, getFileLogLevel, toPinoLikeLogger } from "../logging.js";
import type {
  PluginHookCronChangedEvent,
  PluginHookGatewayCronService,
  PluginHookGatewayContext,
} from "../plugins/hook-gateway.types.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import {
  getGatewaySuspendAdmissionPhase,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { parseCronRunScopeSuffix } from "../sessions/session-key-utils.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { truncateUtf16WithEllipsis } from "../shared/text-truncate.js";
import { bindAgentDatabaseAdmissionRefusalReader } from "../state/agent-database-admission.js";
import { watchConversationLearning } from "./conversation-learning.js";
import {
  createCronExitWatchers,
  type CronExitWatcherHandlers,
  type CronExitWatchers,
} from "./cron-exit-watchers.js";
import { runCronHostCommand, withCronHostProcess } from "./cron-host-process.js";
import { captureCronJobTurnTarget } from "./cron-job-turn-target.js";
import { assertCronOwnerSignIn } from "./cron-owner-admission.js";
import { createCronStreamWatchers, resolveStreamStopReason } from "./cron-stream-watchers.js";
import { normalizeCronCompletionText } from "./notification-intent.js";
import {
  createScheduledGatewayRunner,
  fenceScheduledGatewayContextResolver,
} from "./scheduled-run-gateway-context.js";
import type { GatewayBroadcastFn } from "./server-broadcast-types.js";
import { createGatewayCronAgentDeps } from "./server-cron-agent-run.js";
import { finalizeCronCompletionAnnouncement } from "./server-cron-completion.js";
import type { GatewayCronState } from "./server-cron-contract.js";
import {
  bindCronStreamRemoval,
  bindCronStreamUpdate,
  drainGatewayCron,
  withObservedCronStreamState,
} from "./server-cron-drain.js";
import {
  admitGatewayCronOccurrence,
  enqueueCronSystemEvent,
  fireOnExitJob,
  fireStreamJob,
  formatOnExitRunSummary,
  resolveGatewayCronOriginDeliveryContext,
  runGatewayCronSessionEvent,
} from "./server-cron-event-dispatch.js";
import { createGatewayCronHeartbeatSummary } from "./server-cron-heartbeat-summary.js";
import {
  dispatchGatewayCronFinishedNotifications,
  sendGatewayCronWebhook,
  sendGatewayCronFailureAlert,
  createGatewayCronFailureRepair,
} from "./server-cron-notifications.js";
import { toCronBroadcastEvent, toPluginCronChangedEvent } from "./server-cron-plugin-job.js";
import { createGatewayCronPublisher } from "./server-cron-publication.js";
import { createGatewayCronTargetResolver } from "./server-cron-targets.js";
import type {
  CronNotificationFacts,
  GatewayRequestContext,
  NotificationReplyOrigin,
} from "./server-methods/types.js";
import {
  createSessionAutomationSource,
  registerSessionAutomationSource,
  unregisterSessionAutomationSource,
} from "./session-automation-index.js";

function normalizeNotificationThreadId(value: string | number | undefined): string | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : undefined;
  }
  return normalizeOptionalString(value);
}

function toNotificationReplyOrigin(target: {
  channel?: string;
  accountId?: string;
  to?: string | null;
  threadId?: string | number;
}): NotificationReplyOrigin | undefined {
  const channel = normalizeOptionalString(target.channel);
  if (!channel) {
    return undefined;
  }
  const accountId = normalizeOptionalString(target.accountId);
  const to = normalizeOptionalString(target.to ?? undefined);
  const threadId = normalizeNotificationThreadId(target.threadId);
  return {
    channel,
    ...(accountId ? { accountId } : {}),
    ...(to ? { to } : {}),
    ...(threadId ? { threadId } : {}),
  };
}

function confirmedCronReplyOrigins(
  evt: CronEvent,
  completion?: {
    finalMessageToolSentTo?: readonly CronDeliveryTraceMessageTarget[];
    finalDeliveredRoutes?: readonly CronDeliveryTraceMessageTarget[];
  },
): NotificationReplyOrigin[] {
  const destinations: NotificationReplyOrigin[] = [];
  const seen = new Set<string>();
  const add = (origin: NotificationReplyOrigin | undefined) => {
    if (!origin) {
      return;
    }
    const key = JSON.stringify([
      origin.channel,
      origin.accountId ?? "",
      origin.to ?? "",
      origin.threadId ?? "",
    ]);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    destinations.push(origin);
  };
  for (const receipt of evt.delivery?.receipts ?? []) {
    add(toNotificationReplyOrigin(receipt));
  }
  const messageToolTargets =
    completion?.finalMessageToolSentTo !== undefined
      ? completion.finalMessageToolSentTo
      : (evt.delivery?.messageToolSentTo ?? []);
  for (const sent of messageToolTargets) {
    add(toNotificationReplyOrigin(sent));
  }
  for (const delivered of completion?.finalDeliveredRoutes ?? []) {
    add(toNotificationReplyOrigin(delivered));
  }
  const progressOnlyMessageTool =
    completion?.finalMessageToolSentTo !== undefined &&
    completion.finalMessageToolSentTo.length === 0 &&
    (evt.delivery?.messageToolSentTo?.length ?? 0) > 0 &&
    evt.delivery?.fallbackUsed !== true;
  if (
    destinations.length === 0 &&
    !progressOnlyMessageTool &&
    (evt.delivered === true ||
      evt.deliveryStatus === "delivered" ||
      evt.delivery?.delivered === true) &&
    evt.delivery?.resolved?.ok
  ) {
    add(toNotificationReplyOrigin(evt.delivery.resolved));
  }
  return destinations;
}

function buildCronNotificationFacts(
  evt: CronEvent,
  jobDeleted: boolean,
  eventContext?: {
    runNotStarted?: boolean;
    jobDeleted?: true;
    quietTrigger?: boolean;
    completionNotification?: {
      summary?: string;
      replyDisposition?: "visible" | "silent" | "empty";
      hasFinalOutput?: boolean;
      finalMessageToolSentTo?: readonly CronDeliveryTraceMessageTarget[];
      finalDeliveredRoutes?: readonly CronDeliveryTraceMessageTarget[];
    };
  },
  effectiveAgentId?: string,
): CronNotificationFacts | undefined {
  if (evt.action !== "finished") {
    return undefined;
  }
  if (evt.status === "error") {
    return jobDeleted ? { jobDeleted: true } : undefined;
  }
  if (evt.status !== "ok") {
    return undefined;
  }
  if (eventContext?.runNotStarted || eventContext?.quietTrigger) {
    return { runNotStarted: true };
  }
  const completion = eventContext?.completionNotification;
  if (completion?.hasFinalOutput === false) {
    return { suppressed: true };
  }
  const replyOrigins = confirmedCronReplyOrigins(evt, completion);
  let hasOutput: true | undefined;
  if (completion?.hasFinalOutput === true) {
    hasOutput = true;
  } else {
    if (completion?.replyDisposition === "silent" && replyOrigins.length === 0) {
      return { suppressed: true };
    }
    const rawSummary = completion ? completion.summary : evt.summary;
    const progressOnlyMessageTool =
      completion?.finalMessageToolSentTo !== undefined &&
      completion.finalMessageToolSentTo.length === 0 &&
      (evt.delivery?.messageToolSentTo?.length ?? 0) > 0 &&
      evt.delivery?.fallbackUsed !== true;
    if (
      (completion?.replyDisposition !== "empty" &&
        normalizeCronCompletionText(rawSummary) !== undefined) ||
      replyOrigins.length > 0 ||
      (!progressOnlyMessageTool &&
        !completion &&
        (evt.delivered === true || evt.deliveryStatus === "delivered"))
    ) {
      hasOutput = true;
    }
  }
  if (!hasOutput) {
    return { suppressed: true };
  }
  return {
    hasOutput: true,
    ...(jobDeleted ? { jobDeleted: true } : {}),
    ...(effectiveAgentId ? { effectiveAgentId } : {}),
    ...(replyOrigins.length > 0 ? { replyOrigins } : {}),
  };
}

export function buildGatewayCronService(params: {
  scheduler: GatewayScheduler;
  storePath: string;
  cfg: OpenClawConfig;
  deps: CliDeps;
  broadcast: GatewayBroadcastFn;
  env?: NodeJS.ProcessEnv;
  resolveGatewayContext?: () => GatewayRequestContext | undefined;
  resolvePluginRegistry?: () => PluginRegistry | undefined;
}): GatewayCronState {
  const cronLogger = getChildLogger({ module: "cron" });
  const cronServiceLogger = toPinoLikeLogger(cronLogger, getFileLogLevel());
  const scheduledGatewayContextResolver = fenceScheduledGatewayContextResolver(
    params.resolveGatewayContext,
  );
  const runSchedulerOwned = createScheduledGatewayRunner(
    scheduledGatewayContextResolver,
    params.resolvePluginRegistry,
  );
  const { storePath, env = process.env } = params;
  const cronEnabled =
    env.OPENCLAW_SKIP_CRON !== "1" && (params.cfg.cron?.enabled ?? DEFAULT_CRON_ENABLED);
  const hostExecutionDisabled = isTruthyEnvValue(env.OPENCLAW_DISABLE_CRON_HOST_EXECUTION);
  const webhookSsrfPolicy = mergeSsrFPolicies(params.cfg.cron?.webhookSsrfPolicy);

  const getStoreKey = (): string => cron.getStoreKey();
  const { resolveCronAgent, resolveCronTarget, ...sessionEventDeps } =
    createGatewayCronTargetResolver(
      env,
      cronLogger,
      scheduledGatewayContextResolver,
      getStoreKey,
      (): readonly CronStoredJob[] | undefined => cron.getLoadedJobs(),
    );

  const defaultAgentId = tryResolveAmbientOwnerAgentId(params.cfg);
  const resolveSessionStorePath = (agentId?: string) =>
    resolveSessionStorePathCore(params.cfg.session?.store, {
      agentId: agentId ?? resolveSessionStoreCompatibilityAgentId(getRuntimeConfig()),
    });
  const sessionStorePath = resolveSessionStorePath(defaultAgentId);
  const cronTriggersEnabled = params.cfg.cron?.triggers?.enabled !== false;
  const cronScriptsEnabled = cronTriggersEnabled && !hostExecutionDisabled;
  const scriptRuntime = cronScriptsEnabled
    ? createCronScriptRuntime({
        loadPluginRegistry: loadPreparedInboundPluginRegistry,
        resolveGatewayContext: scheduledGatewayContextResolver,
      })
    : undefined;

  const runCronChangedHook = (evt: PluginHookCronChangedEvent) => {
    const hookRunner = getGlobalHookRunner();
    if (!hookRunner?.hasHooks("cron_changed")) {
      return;
    }
    const hookCtx: PluginHookGatewayContext = {
      config: getRuntimeConfig(),
      getCron: () => cron as PluginHookGatewayCronService,
    };
    void runInDetachedAsyncContext(() =>
      runWithGatewayIndependentRootWorkAdmission(async () => {
        await runSchedulerOwned(() => hookRunner.runCronChanged(evt, hookCtx));
      }, "cron:changed-hook").catch((err: unknown) => {
        cronLogger.warn(
          { err: formatErrorMessage(err), jobId: evt.jobId },
          "cron_changed hook failed",
        );
      }),
    );
  };

  let exitWatchers: CronExitWatchers | undefined;
  let exitWatcherReconciliations = 0;
  let streamWatcherReconciliations = 0;
  const terminalExitCompletionTokens = new Map<
    string,
    Parameters<CronService["updateWithPrecondition"]>[2]
  >();
  let exitWatcherMutationRevision = 0;
  let exitWatchersStopped = false;
  let exitWatcherHandoffReady: { result: Deferred<boolean>; settled: boolean } | undefined;
  const settleExitWatcherHandoff = (ready: boolean, handoff = exitWatcherHandoffReady) => {
    if (!handoff) {
      return;
    }
    handoff.settled = true;
    handoff.result.resolve(ready);
    if (ready && exitWatcherHandoffReady === handoff) {
      exitWatcherHandoffReady = undefined;
    }
  };
  let streamWatcherMutationRevision = 0;
  let streamWatchersStopped = false;
  let sandboxStreams:
    | Promise<ReturnType<typeof import("./cron-stream-sandbox.js").createCronStreamSandboxExecutor>>
    | undefined;
  const getSandboxStreams = () =>
    (sandboxStreams ??= import("./cron-stream-sandbox.js").then(
      ({ createCronStreamSandboxExecutor }) =>
        createCronStreamSandboxExecutor({
          scheduler: params.scheduler,
          storePath,
          storeKey: getStoreKey(),
          resolveGatewayContext: scheduledGatewayContextResolver,
          getJob: (id) => cron.getJob(id),
          assertCurrent: () => {
            if (streamWatchersStopped || !cronEnabled || !cronTriggersEnabled) {
              throw new Error("Sandbox stream execution is no longer enabled.");
            }
          },
        }),
    ));
  const reconcileExitWatchers = async () => {
    const revision = ++exitWatcherMutationRevision;
    exitWatcherReconciliations += 1;
    try {
      if (!exitWatchers || exitWatchersStopped) {
        return;
      }
      const jobs = await cron.list({ includeDisabled: true });
      if (exitWatchersStopped || revision !== exitWatcherMutationRevision) {
        return;
      }
      if (cronEnabled && !hostExecutionDisabled) {
        exitWatchers.reconcile(jobs);
      } else {
        await exitWatchers.cancelAll();
      }
    } catch (err) {
      cronLogger.warn({ err: String(err) }, "cron-exit: reconcile failed");
    } finally {
      exitWatcherReconciliations -= 1;
    }
  };
  const reconcileStreamWatchers = async () => {
    streamWatcherReconciliations += 1;
    try {
      const watchers = streamWatchers;
      if (!watchers || streamWatchersStopped) {
        return;
      }
      const revision = streamWatcherMutationRevision;
      const jobs = await cron.list({ includeDisabled: true });
      if (streamWatchersStopped || revision !== streamWatcherMutationRevision) {
        return;
      }
      await watchers.reconcile(jobs, cronEnabled, cronTriggersEnabled);
    } catch (err) {
      cronLogger.warn({ err: String(err) }, "cron-stream: reconcile failed");
    } finally {
      streamWatcherReconciliations -= 1;
    }
  };

  const routeStreamWatcherMutation = async (
    jobId: string,
    action: "added" | "updated" | "removed" | "finished",
  ) => {
    const watchers = streamWatchers;
    if (!watchers || streamWatchersStopped) {
      return;
    }
    streamWatcherMutationRevision += 1;
    streamWatcherReconciliations += 1;
    try {
      const job = action === "removed" ? undefined : cron.getJob(jobId);
      if (!job) {
        await watchers.stop(jobId, "removed");
        return;
      }
      const reason = resolveStreamStopReason(job, cronEnabled, cronTriggersEnabled);
      if (reason) {
        await watchers.stop(jobId, reason, job);
      } else {
        await watchers.start(job);
      }
    } finally {
      streamWatcherReconciliations -= 1;
    }
  };

  const publishCronInventoryChange = createGatewayCronPublisher({
    broadcast: params.broadcast,
    getCron: () => cron,
    resolveGatewayContext: scheduledGatewayContextResolver,
    logger: cronLogger,
  });

  const heartbeatSummary = createGatewayCronHeartbeatSummary({
    storePath,
    prepareStoreKey: () => cron.prepareStoreKey(),
    isStopped: () => stopped,
  });
  const readHeartbeatSummary = (cfg: OpenClawConfig) => heartbeatSummary.read(cfg);
  const legacyMonitorJobs = new Map<string, CronJob>();
  let legacyProjectionClosed = false;
  let legacyProjectionRevision = 0;
  const refreshLegacyMonitorProjection = async () => {
    const revision = ++legacyProjectionRevision;
    const cfg = getRuntimeConfig();
    try {
      const jobs = await readHeartbeatSummary(cfg);
      if (
        legacyProjectionClosed ||
        revision !== legacyProjectionRevision ||
        cfg !== getRuntimeConfig()
      ) {
        return;
      }
      legacyMonitorJobs.clear();
      for (const job of jobs) {
        legacyMonitorJobs.set(job.id, job);
      }
    } catch (error) {
      cronLogger.warn({ error }, "Legacy heartbeat diagnostics could not read automation state");
    }
  };
  const readAgentDatabaseAdmissionRefusal = bindAgentDatabaseAdmissionRefusalReader({ env });
  const cron = new CronService({
    env,
    retiringOpenClawIdLineage: () =>
      params.resolveGatewayContext?.()?.openclawIdService?.retiringScheduleLineage(),
    resumeOpenClawIdSuspension: async () => {
      const context = params.resolveGatewayContext?.();
      if (params.resolveGatewayContext && !context) {
        throw new Error("Gateway scheduler context is unavailable during reset recovery");
      }
      await context?.openclawIdService?.resumeResetSuspension();
    },
    onProvisionedJobsReloaded: async () => {
      await Promise.all([
        reconcileExitWatchers(),
        reconcileStreamWatchers(),
        started ? refreshLegacyMonitorProjection() : undefined,
      ]);
    },
    isExecutionIdle: (job, ownSessionKey, ownReplyOperation) => {
      const cfg = getRuntimeConfig();
      const agentId = resolveCronJobEffectiveAgentId(job, tryResolveAmbientOwnerAgentId(cfg));
      return Boolean(
        agentId && isCronExecutionIdle(cfg, job, agentId, ownSessionKey, ownReplyOperation),
      );
    },
    resolveUserTimezone: () => getRuntimeConfig().agents?.defaults?.userTimezone,
    scheduler: params.scheduler,
    storePath,
    cronEnabled,
    cronConfig: params.cfg.cron,
    hostExecutionDisabled,
    listConfiguredChannels: () => listConfiguredMessageChannels(getRuntimeConfig()),
    admitScheduledOccurrence: async ({ job }) => {
      await assertCronOwnerSignIn(job, scheduledGatewayContextResolver?.());
      return await admitGatewayCronOccurrence(
        job,
        resolveCronAgent,
        scheduledGatewayContextResolver,
      );
    },
    ...(scriptRuntime ? { evaluateCronTrigger: scriptRuntime.evaluateTrigger } : {}),
    ...(defaultAgentId ? { defaultAgentId } : {}),
    resolveDefaultAgentId: () => tryResolveAmbientOwnerAgentId(getRuntimeConfig()),
    resolveSessionEventTarget: resolveCronTarget,
    captureSessionEventTarget: async (job) => {
      const { agentId, sessionKey } = resolveCronTarget({
        agentId: job.agentId,
        sessionKey: resolveCronSessionTargetSessionKey(job.sessionTarget) ?? job.sessionKey,
      });
      const context = scheduledGatewayContextResolver?.();
      return agentId && sessionKey && context
        ? await captureCronJobTurnTarget({ job, agentId, sessionKey, context, purpose: "followup" })
        : undefined;
    },
    resolveSessionStoreAgentIds: async () => {
      const cfg = getRuntimeConfig();
      try {
        return await listKnownSessionStoreAgentIdsAsync(cfg, { env });
      } catch (error) {
        cronLogger.warn(
          { err: formatErrorMessage(error) },
          "cron: persisted session-store owner discovery failed",
        );
        return listConfiguredSessionStoreAgentIds(cfg);
      }
    },
    isAgentAvailable: (agentId, facts) =>
      !facts.deletionBlocked &&
      !readAgentDatabaseAdmissionRefusal(agentId) &&
      listAgentIds(getRuntimeConfig()).some((id) => normalizeAgentId(id) === agentId),
    resolveSessionStorePath,
    sessionStorePath,
    enqueueSystemEvent: (text, opts) => enqueueCronSystemEvent(text, opts, resolveCronTarget(opts)),
    runSessionEvent: (request) => runGatewayCronSessionEvent(request, resolveCronTarget, storePath),
    resolveOriginDeliveryContext: (opts) =>
      resolveGatewayCronOriginDeliveryContext(opts, resolveCronTarget),
    runSchedulerOwned,
    ...sessionEventDeps,
    ...createGatewayCronAgentDeps({
      deps: params.deps,
      storePath,
      resolveCronAgent,
      resolveGatewayContext: scheduledGatewayContextResolver,
      resolvePluginRegistry: params.resolvePluginRegistry,
    }),
    runCommandJob: async (run) => {
      const { job, abortSignal, deliveryAttemptFence } = run;
      const result = await runCronHostCommand(run, scheduledGatewayContextResolver);
      const silent = result.replyDisposition === "silent";
      const completion = await finalizeCronCompletionAnnouncement({
        deliveryAttemptFence,
        job,
        text: silent ? "" : redactCronCommandSummaryForExternalDelivery(result.summary ?? ""),
        suppressionReason: silent ? "silent" : undefined,
        diagnostics: result.diagnostics,
        runStartedAtMs: job.state.runningAtMs,
        abortSignal,
        deps: params.deps,
        resolveCronAgent,
        logger: cronLogger,
        label: "command",
        traceResolvedFailure: true,
      });
      const suppressionReason =
        "deliverySuppressionReason" in completion
          ? completion.deliverySuppressionReason
          : undefined;
      const hasFinalOutput =
        result.status === "ok" &&
        !silent &&
        suppressionReason === undefined &&
        result.result?.outcome !== "no_change" &&
        (completion.delivered === true ||
          normalizeCronCompletionText(result.summary) !== undefined);
      return { ...result, ...completion, hasFinalOutput };
    },
    sendCronWebhook: async ({ job, event, abortSignal, onDeliveryState, assertCurrent }) => {
      return await sendGatewayCronWebhook({
        job,
        event,
        abortSignal,
        onDeliveryState,
        assertCurrent,
        webhookToken: params.cfg.cron?.webhookToken,
        ssrfPolicy: webhookSsrfPolicy,
      });
    },
    runScriptJob: async (request) => {
      const { job, abortSignal, deliveryAttemptFence } = request;
      if (!scriptRuntime || job.payload.kind !== "script") {
        return {
          status: "error",
          error: "cron script payload executor is unavailable",
          ...cronScriptFailureMetadata("payload", "runtime_unavailable"),
        };
      }
      const execution = await scriptRuntime.executePayload(request);
      if (execution.kind === "error") {
        return cronScriptFailureOutcome("payload", execution);
      }
      if (execution.nextCheck && !job.pacing) {
        return {
          status: "error",
          error: "cron script payload returned nextCheck, but this job has no pacing bounds",
          ...cronScriptFailureMetadata("payload", "invalid_input"),
        };
      }

      const preparedNotify = prepareAgentRunTerminalReply({ rawText: execution.notify });
      const notify = preparedNotify.text.trim() ? preparedNotify.text : undefined;
      const base = {
        status: "ok" as const,
        notify,
        result: execution.result,
        checks: execution.checks,
        wake: execution.wake,
        stateChanged: execution.stateChanged,
        ...(execution.stateChanged ? { state: execution.state } : {}),
        nextCheck: execution.nextCheck,
      };
      const completion = await finalizeCronCompletionAnnouncement({
        deliveryAttemptFence,
        job,
        text: job.sessionTarget === "main" ? undefined : notify,
        runSessionKey: execution.sessionKey,
        suppressionReason:
          preparedNotify.terminalReply.disposition === "silent" ? "silent" : undefined,
        runStartedAtMs: job.state.runningAtMs,
        abortSignal,
        deps: params.deps,
        resolveCronAgent,
        logger: cronLogger,
        label: "script payload",
      });
      return { ...base, ...completion };
    },
    cleanupTimedOutAgentRun: async ({ job, execution }) => {
      const cleanupEmbeddedRun = async () => {
        if (!execution?.sessionId) {
          return;
        }
        const mcpRetirement = captureSessionMcpRuntimeRetirement({
          sessionId: execution.sessionId,
          sessionKey: execution.sessionKey,
        });
        const cleanup = {
          sessionId: execution.sessionId,
          sessionKey: execution.sessionKey,
          settleMs: 15_000,
          forceClear: true,
          reason: "cron_timeout",
        };
        const result = await (execution.runId
          ? embeddedRuns.abortAndDrainEmbeddedAgentRunByRunId({
              ...cleanup,
              runId: execution.runId,
            })
          : embeddedRuns.abortAndDrainEmbeddedAgentRun(cleanup));
        if (!result) {
          cronLogger.warn(
            { jobId: job.id, sessionId: execution.sessionId, sessionKey: execution.sessionKey },
            "cron: timed-out agent run no longer registered; kept the current run",
          );
          return;
        }
        cronLogger.warn(
          {
            jobId: job.id,
            sessionId: execution.sessionId,
            sessionKey: execution.sessionKey,
            aborted: result.aborted,
            drained: result.drained,
            forceCleared: result.forceCleared,
          },
          "cron: cleaned up timed-out agent run",
        );
        await mcpRetirement
          ?.retire(() => params.scheduler.signal.throwIfAborted())
          .catch((error: unknown) => {
            cronLogger.warn(
              { jobId: job.id, sessionId: execution.sessionId },
              `cron: failed to retire MCP runtime for timed-out session: ${String(error)}`,
            );
          });
      };
      const runScopeKey = execution?.sessionKey;
      const commandStop =
        runScopeKey && parseCronRunScopeSuffix(runScopeKey).runId
          ? stopSessionExecProcesses([runScopeKey], () =>
              params.scheduler.signal.throwIfAborted(),
            ).catch((error: unknown) => {
              cronLogger.warn(
                { jobId: job.id, sessionKey: runScopeKey },
                `cron: failed to stop commands of timed-out run: ${String(error)}`,
              );
            })
          : undefined;
      try {
        await cleanupEmbeddedRun();
      } finally {
        await commandStop;
      }
    },
    onIsolatedAgentSetupTimeout: ({ job, error, timeoutMs }) => {
      cronLogger.warn(
        {
          jobId: job.id,
          jobName: job.name,
          timeoutMs,
          error,
        },
        "cron: isolated agent setup timed out before runner start; backing off job without gateway restart",
      );
    },
    sendCronFailureAlert: async (alert) =>
      await sendGatewayCronFailureAlert({
        ...alert,
        deps: params.deps,
        logger: cronServiceLogger,
        resolveCronAgent,
        webhookToken: params.cfg.cron?.webhookToken,
        ssrfPolicy: webhookSsrfPolicy,
      }),
    ...createGatewayCronFailureRepair(params.cfg, scheduledGatewayContextResolver),
    log: toPinoLikeLogger(
      getChildLogger({ module: "cron", storeKey: storePath }),
      getFileLogLevel(),
    ),
    stopSuspendedWatcher: async (job) => {
      if (cron.getJob(job.id)?.openClawIdSuspension) {
        cancelDisabledExitWatcher(job);
        if (job.schedule.kind === "stream") {
          await routeStreamWatcherMutation(job.id, "updated");
        }
      }
    },
    onDefinitionChange: publishCronInventoryChange,
    onEvent: (evt, eventContext) => {
      const jobSnapshot = evt.job ?? cron.getJob(evt.jobId);
      if (legacyMonitorJobs.has(evt.jobId)) {
        legacyProjectionRevision += 1;
        if (evt.action === "removed") {
          legacyMonitorJobs.delete(evt.jobId);
        } else if (jobSnapshot) {
          legacyMonitorJobs.set(evt.jobId, jobSnapshot);
        }
        if (evt.action === "finished") {
          emitLegacyHeartbeatCronOutcome(evt);
        }
      } else if (evt.action === "added") {
        void refreshLegacyMonitorProjection();
      }
      const scopedSessionKey =
        jobSnapshot?.owner?.sessionKey ??
        (jobSnapshot && resolveCronSessionTargetSessionKey(jobSnapshot.sessionTarget)) ??
        jobSnapshot?.sessionKey ??
        evt.sessionKey;
      const scopedAgentId = jobSnapshot?.owner?.agentId ?? jobSnapshot?.agentId;
      const ownerAgentId = normalizeOptionalString(jobSnapshot?.owner?.agentId);
      const currentDefaultAgentId = normalizeOptionalString(cron.getDefaultAgentId());
      const effectiveAgentId =
        evt.action === "finished" && evt.status === "ok"
          ? ((ownerAgentId ? normalizeAgentId(ownerAgentId) : undefined) ??
            (jobSnapshot
              ? tryResolveCronJobEffectiveAgentId(jobSnapshot, currentDefaultAgentId)
              : undefined) ??
            (currentDefaultAgentId ? normalizeAgentId(currentDefaultAgentId) : undefined))
          : undefined;
      const jobDeleted =
        eventContext?.jobDeleted === true || (evt.action === "finished" && !cron.getJob(evt.jobId));
      const payload = toCronBroadcastEvent(evt);
      const cronNotification = buildCronNotificationFacts(
        evt,
        jobDeleted,
        eventContext,
        effectiveAgentId,
      );
      params.broadcast("cron", payload, {
        dropIfSlow: true,
        ...(scopedSessionKey
          ? {
              sessionKeys: [scopedSessionKey],
              ...(scopedAgentId ? { agentId: scopedAgentId } : {}),
            }
          : {}),
        ...(cronNotification ? { cronNotification } : {}),
      });
      runCronChangedHook(toPluginCronChangedEvent(evt, jobSnapshot));
      if (evt.action === "added" || evt.action === "updated" || evt.action === "removed") {
        void reconcileExitWatchers();
        if (evt.action !== "updated") {
          void routeStreamWatcherMutation(evt.jobId, evt.action).catch((err: unknown) => {
            cronLogger.warn(
              { err: formatErrorMessage(err), jobId: evt.jobId },
              "cron-stream: route failed",
            );
          });
        }
      } else if (evt.action === "finished") {
        if (jobSnapshot?.schedule.kind === "on-exit" && jobSnapshot.enabled) {
          void reconcileExitWatchers();
        }
        if (jobSnapshot?.enabled === false) {
          void routeStreamWatcherMutation(evt.jobId, "finished").catch((err: unknown) => {
            cronLogger.warn(
              { err: formatErrorMessage(err), jobId: evt.jobId },
              "cron-stream: route failed",
            );
          });
        }
      }
      if (evt.action === "finished") {
        dispatchGatewayCronFinishedNotifications({
          evt,
          job: jobSnapshot,
          ...eventContext,
          resolveCronAgent,
          logger: cronServiceLogger,
          webhookToken: params.cfg.cron?.webhookToken,
          ssrfPolicy: webhookSsrfPolicy,
        });
      }
    },
  });

  const exitWatcherHandlers = {
    runAsOwner: (job, assertCurrent, run) =>
      withCronHostProcess({ job, assertCurrent }, scheduledGatewayContextResolver, run),
    getDefaultAgentId: () => cron.getDefaultAgentId(),
    getJob: (id) => cron.getJob(id),
    getProcessSupervisor,
    fireOnExit: async (job, exit, controls) => {
      if (
        exitWatcherHandoffReady &&
        !(await racePromiseWithAbortSignal(exitWatcherHandoffReady.result.promise, controls.signal))
      ) {
        throw new Error("cron on-exit replacement scheduler did not start");
      }
      controls.commitGuard();
      if (getGatewaySuspendAdmissionPhase() === "draining") {
        const completionToken: Parameters<CronService["updateWithPrecondition"]>[2] = (current) => {
          controls.commitGuard();
          if (!current.enabled || current.updatedAtMs !== job.updatedAtMs) {
            throw new Error("cron on-exit job changed before completion");
          }
        };
        terminalExitCompletionTokens.set(job.id, completionToken);
        controls.onTerminalWriteStarted();
        try {
          await cron.updateWithPrecondition(job.id, { enabled: false }, completionToken, {
            watchedCommandExited: true,
            commitGuard: controls.commitGuard,
          });
          controls.onReserved();
          controls.commitGuard();
          throw new Error(
            `cron on-exit run was not admitted: gateway draining\n\n${truncateUtf16WithEllipsis(formatOnExitRunSummary(exit), 2_000)}`,
          );
        } finally {
          if (terminalExitCompletionTokens.get(job.id) === completionToken) {
            terminalExitCompletionTokens.delete(job.id);
          }
          void reconcileExitWatchers();
        }
      }
      await runWithGatewayIndependentRootWorkAdmission(
        async () =>
          fireOnExitJob(job, exit, {
            run: (jobId, payload) =>
              cron.runOnExit(jobId, {
                schedule: job.schedule,
                signal: controls.signal,
                commitGuard: controls.commitGuard,
                onReserved: controls.onReserved,
                payload,
              }),
          }),
        "cron:exit-hook",
        controls.signal,
      );
    },
    updateWatcherState: async (job, patch, senderNotOwner) =>
      await runWithGatewayIndependentRootWorkAdmission(async () => {
        try {
          const status = cron.getJob(job.id)?.state.lastFailureNotificationDeliveryStatus;
          if (senderNotOwner && (patch.consecutiveErrors === 1 || status === "not-delivered")) {
            await cron.recordExternalFailure(job.id, patch.lastError ?? "", {}, undefined, {
              kind: "sender-not-owner",
            });
          }
          return await cron.updateWithPrecondition(job.id, { state: patch }, (current) => {
            if (
              !current.enabled ||
              current.schedule.kind !== "on-exit" ||
              current.updatedAtMs !== job.updatedAtMs
            ) {
              throw new Error("cron on-exit job changed before watcher-state write");
            }
          });
        } catch {
          return undefined;
        }
      }, "cron:watcher-state"),
    logger: cronServiceLogger,
  } satisfies CronExitWatcherHandlers;
  exitWatchers = createCronExitWatchers(exitWatcherHandlers, params.scheduler);
  const streamWatchers = createCronStreamWatchers({
    hostExecutionDisabled,
    resolveGatewayContext: scheduledGatewayContextResolver,
    getDefaultAgentId: () => cron.getDefaultAgentId(),
    getJob: (id) => cron.getJob(id),
    scheduler: params.scheduler,
    getProcessSupervisor,
    spawnSandboxSource: async (input) => (await getSandboxStreams()).spawn(input),
    updateState: (jobId, patch, streamScheduleKey, streamSourceIdentity) =>
      cron.updateExternalState(jobId, streamScheduleKey, streamSourceIdentity, patch),
    retireSource: async (jobId, streamScheduleKey, streamSourceIdentity) =>
      await cron.retireExternalStreamSource(jobId, streamScheduleKey, streamSourceIdentity),
    updateCounters: (jobId, counters) => cron.updateExternalCounters(jobId, counters),
    recordFailure: async (jobId, error, patch, streamScheduleKey, streamSourceIdentity) => {
      await cron.recordExternalFailure(jobId, error, patch, {
        scheduleKey: streamScheduleKey,
        identity: streamSourceIdentity,
      });
    },
    fireBatch: (job, batch, streamScheduleKey, streamSourceIdentity) =>
      runWithGatewayIndependentRootWorkAdmission(
        async () =>
          fireStreamJob(job, {
            run: async (jobId, onDisposition) => {
              const result = await cron.run(jobId, "force", {
                streamBatch: batch,
                streamScheduleKey,
                streamSourceIdentity,
                onTriggerDisposition: onDisposition,
              });
              return { ...result, enabled: cron.getJob(jobId)?.enabled };
            },
          }),
        "cron:stream-batch",
      ),
    logger: cronServiceLogger,
  });
  const cancelDisabledExitWatcher = (job: CronJob) => {
    if (job.enabled || job.schedule.kind !== "on-exit") {
      return;
    }
    exitWatcherMutationRevision += 1;
    exitWatchers?.cancel(job.id);
  };
  const addCron = cron.add.bind(cron);
  cron.add = async (input, options) => {
    const result = await addCron(input, options);
    const addedJob = "job" in result ? result.job : result;
    if (options?.enabledExplicit && !input.enabled) {
      cancelDisabledExitWatcher(addedJob);
    }
    await routeStreamWatcherMutation(addedJob.id, "added");
    const observed = withObservedCronStreamState(cron, addedJob);
    return "job" in result ? { ...result, ...observed, job: observed } : observed;
  };
  const routeLiveStreamJobLogged = async (jobId: string) => {
    try {
      await routeStreamWatcherMutation(jobId, "updated");
    } catch (error) {
      cronLogger.warn(
        { jobId, err: String(error) },
        "cron-stream: post-commit lifecycle routing failed",
      );
    }
  };
  const reauthorize = cron.reauthorizeOpenClawIdJobs.bind(cron);
  cron.reauthorizeOpenClawIdJobs = async (jobs, assertCurrent) => {
    const result = await reauthorize(jobs, assertCurrent);
    for (const { id, enabled } of result.restored) {
      if (enabled && cron.getJob(id)?.schedule.kind === "stream") {
        await routeLiveStreamJobLogged(id);
      }
    }
    return result;
  };
  const updateWithWatchers = bindCronStreamUpdate({
    cron,
    streamWatchers,
    reconcile: routeLiveStreamJobLogged,
    cancelDisabledExitWatcher: (job, precondition) => {
      if (!precondition || terminalExitCompletionTokens.get(job.id) !== precondition) {
        cancelDisabledExitWatcher(job);
      }
    },
    logger: cronLogger,
  });
  cron.update = (jobId, patch, opts) => updateWithWatchers(jobId, patch, opts);
  cron.updateWithPrecondition = (jobId, patch, precondition, opts) =>
    updateWithWatchers(jobId, patch, opts, precondition);
  cron.remove = bindCronStreamRemoval({
    cron,
    streamWatchers,
    reconcile: routeLiveStreamJobLogged,
  });
  const getCronSuspensionBlockerCount = cron.getSuspensionBlockerCount.bind(cron);
  cron.getSuspensionBlockerCount = () =>
    getCronSuspensionBlockerCount() +
    Number(startPromise !== undefined) +
    exitWatcherReconciliations +
    streamWatcherReconciliations +
    (exitWatchers?.activeJobIds().length ?? 0) +
    (streamWatchers?.activeJobIds().length ?? 0);
  let exitWatchersStopPromise: Promise<void> | undefined;
  const stopExitWatchers = () => {
    exitWatchersStopped = true;
    exitWatcherMutationRevision += 1;
    if (!exitWatchersStopPromise) {
      exitWatchersStopPromise = exitWatchers?.cancelAll() ?? Promise.resolve();
      void exitWatchersStopPromise.catch((err: unknown) => {
        cronLogger.warn(
          { err: formatErrorMessage(err) },
          "cron-exit: asynchronous teardown failed",
        );
      });
    }
  };
  let streamWatchersStopPromise: Promise<void> | undefined;
  const stopStreamWatchers = (): Promise<void> => {
    if (streamWatchersStopPromise) {
      return streamWatchersStopPromise;
    }
    const stopPromise = (async () => {
      streamWatcherMutationRevision += 1;
      streamWatchersStopped = true;
      await streamWatchers?.stopAll("shutdown");
    })();
    streamWatchersStopPromise = stopPromise;
    void stopPromise.catch(() => {
      if (streamWatchersStopPromise === stopPromise) {
        streamWatchersStopPromise = undefined;
      }
    });
    return stopPromise;
  };
  const automationSource = createSessionAutomationSource(cron, cronEnabled);
  const stopCron = cron.stop.bind(cron);
  let stopped = false;
  let started = false;
  let startPromise: Promise<void> | undefined;
  let schedulingPaused = false;
  let schedulingResume: Deferred | undefined;
  let stopLearning: (() => void) | undefined;
  const stopCronLifecycle = (handover = false) => {
    stopLearning?.();
    stopLearning = undefined;
    stopped = true;
    heartbeatSummary.clear();
    started = false;
    legacyProjectionClosed = true;
    legacyProjectionRevision += 1;
    schedulingResume?.resolve();
    schedulingResume = undefined;
    settleExitWatcherHandoff(false);
    try {
      if (handover) {
        cron.handOver();
        exitWatchersStopped = true;
        exitWatcherMutationRevision += 1;
      } else {
        stopCron();
        stopExitWatchers();
      }
      void stopStreamWatchers().catch((err: unknown) => {
        cronLogger.warn(
          { err: formatErrorMessage(err) },
          "cron-stream: asynchronous teardown failed",
        );
      });
    } finally {
      unregisterSessionAutomationSource(automationSource);
    }
  };
  cron.stop = () => stopCronLifecycle();
  cron.stopAndDrain = async () => {
    stopCronLifecycle();
    await drainGatewayCron({
      settlements: [
        cron.waitForIdle(),
        startPromise ?? Promise.resolve(),
        exitWatchersStopPromise ?? Promise.resolve(),
        stopStreamWatchers(),
      ],
      logger: cronLogger,
    });
  };
  const pauseScheduling = cron.pauseScheduling.bind(cron);
  const resumeScheduling = cron.resumeScheduling.bind(cron);
  cron.pauseScheduling = () => {
    schedulingPaused = true;
    pauseScheduling();
  };
  cron.resumeScheduling = () => {
    schedulingPaused = false;
    schedulingResume?.resolve();
    schedulingResume = undefined;
    resumeScheduling();
  };
  const startCron = cron.start.bind(cron);
  const startCronLifecycle = async () => {
    if (exitWatcherHandoffReady?.settled) {
      exitWatcherHandoffReady = { result: createDeferredCore<boolean>(), settled: false };
    }
    const handoff = exitWatcherHandoffReady;
    await Promise.all([exitWatchersStopPromise, streamWatchersStopPromise]);
    if (stopped) {
      return;
    }
    if (schedulingPaused) {
      schedulingResume ??= createDeferredCore();
      await schedulingResume.promise;
    }
    if (stopped) {
      return;
    }
    await startCron();
    if (stopped) {
      return;
    }
    try {
      await (await getSandboxStreams()).recover();
    } catch (error) {
      cronLogger.warn(
        { err: formatErrorMessage(error) },
        "cron-stream: sandbox cleanup requires attention",
      );
    }
    if (stopped) {
      return;
    }
    exitWatchersStopped = false;
    streamWatchersStopped = false;
    exitWatchersStopPromise = undefined;
    streamWatchersStopPromise = undefined;
    streamWatchers?.resume();
    await Promise.all([
      cronEnabled ? reconcileExitWatchers() : undefined,
      reconcileStreamWatchers(),
    ]);
    if (stopped) {
      return;
    }
    legacyProjectionClosed = false;
    await refreshLegacyMonitorProjection();
    if (stopped) {
      return;
    }
    registerSessionAutomationSource(automationSource);
    if (cronEnabled) {
      stopLearning = watchConversationLearning(cron, params.scheduler);
    }
    params.broadcast(
      "sessions.changed",
      { reason: "cron-bindings-loaded", ts: Date.now() },
      { dropIfSlow: true },
    );
    if (handoff) {
      settleExitWatcherHandoff(true, handoff);
    }
    started = true;
  };
  cron.start = async () => {
    if (started) {
      return;
    }
    if (startPromise) {
      return await startPromise;
    }
    stopped = false;
    startPromise = startCronLifecycle();
    try {
      await startPromise;
    } finally {
      startPromise = undefined;
    }
  };

  return {
    cron,
    readHeartbeatSummary,
    deferHookWake: (opts) => cron.deferHookWake(opts),
    storePath,
    cronEnabled,
    prepareExitWatcherHandoff: async () => ({
      current: () => exitWatchers!,
      adopt: (watchers) => {
        if (watchers !== exitWatchers) {
          settleExitWatcherHandoff(false);
          exitWatcherHandoffReady = { result: createDeferredCore<boolean>(), settled: false };
          exitWatcherMutationRevision += 1;
        }
        exitWatchers = watchers;
        return watchers.updateHandlers(exitWatcherHandlers);
      },
      stopOwner: async () => {
        stopCronLifecycle(true);
        await Promise.all([startPromise, stopStreamWatchers()]);
      },
    }),
    reconcileExitWatchers,
    reconcileStreamWatchers,
    stopStreamWatchers,
  };
}
