import type { Server as HttpServer } from "node:http";
import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import type { WebSocketServer } from "ws";
import { disposeAcpSessionManager } from "../acp/control-plane/manager.js";
import { disposeAllSessionMcpRuntimes } from "../agents/agent-bundle-mcp-tools.js";
import { disposeAllCliLiveSessions } from "../agents/cli-runner/cli-live-session-registry.js";
import { disposeRegisteredAgentHarnesses } from "../agents/harness/registry.js";
import { closePreparedModelRuntimeSnapshots } from "../agents/prepared-model-runtime.lifecycle.js";
import { fenceSessionSuspensionWritesForGatewayShutdown } from "../agents/session-suspension.js";
import { closeSwarmScheduler } from "../agents/subagents/swarm/swarm-scheduler.js";
import { type ChannelId, listChannelPlugins } from "../channels/plugins/index.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import { closeSessionTranscriptReconcileWorkerPool } from "../config/sessions/session-transcript-reconcile-pool.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { createInternalHookEvent, triggerInternalHook } from "../hooks/internal-hooks.js";
import { formatErrorMessage, hasErrnoCode } from "../infra/errors.js";
import { heartbeatNotifications } from "../infra/heartbeat-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { GatewayPluginMetadataOwner } from "../plugins/plugin-metadata-lifecycle.js";
import { hasRetainedPluginRuntimeCloseError } from "../plugins/runtime-close-error.js";
import type { createPluginRegistryOwner } from "../plugins/runtime.js";
import { getCanonicalGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import type { PluginServiceStop, PluginServicesHandle } from "../plugins/services.js";
import { runWithGatewayShutdownCleanupAdmission } from "../process/gateway-work-admission.js";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "../process/supervisor/cancellation-policy.js";
import { shutdownProcessSupervisor } from "../process/supervisor/index.js";
import { finalizeActiveDebugProxyCaptures } from "../proxy-capture/runtime-cleanup.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { settlesWithin } from "../shared/settle-within.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { clearArtifactDownloads } from "./artifact-download-grants.js";
import {
  collectGatewayProcessMemoryUsageMb,
  measureGatewayCloseStep,
  recordGatewayRestartTrace,
} from "./restart-trace.js";
import type { ChatRunState } from "./server-chat-state.js";
import { WEBSOCKET_CLOSE_GRACE_MS } from "./server-constants.js";
import type { GatewayMaintenanceHandles } from "./server-maintenance-lifecycle.js";
import {
  waitForMediaCleanupDrainsToSettle,
  type MediaCleanupStopResult,
} from "./server-media-cleanup-lifecycle.js";
import { clearSessionTypingState } from "./server-methods/session-typing-state.js";
import type { GatewayCloseOptions } from "./server-public.js";
import { prepareGatewayRunShutdown, type GatewayRunShutdownParams } from "./server-run-shutdown.js";
import {
  createGatewayCloseSteps,
  recordGatewayShutdownWarning as recordShutdownWarning,
  resolveGatewayShutdownNotice,
  GatewayShutdownCleanupRetainedError,
  isGatewayCleanupRetainedError,
} from "./server-shutdown.js";

const shutdownLog = createSubsystemLogger("gateway/shutdown");
const GATEWAY_SHUTDOWN_HOOK_TIMEOUT_MS = 1_000;
const GATEWAY_PRE_RESTART_HOOK_TIMEOUT_MS = 1_000;
const WEBSOCKET_CLOSE_FORCE_CONTINUE_MS = 250;
const getHttpCloseGraceMs = () => resolveTimeoutMs("gateway.server-close.http-close-grace", 1_000);
const getHttpCloseForceWaitMs = () =>
  resolveTimeoutMs("gateway.server-close.http-close-force-wait", 5_000);
const getRuntimeCloseGraceMs = () =>
  resolveTimeoutMs("gateway.server-close.runtime-close-grace", 5_000);
const PERSISTENCE_CLOSE_GRACE_MS = 3_000;
const getRegistryCloseGraceMs = () => resolveTimeoutMs("gateway.registry-close-grace", 10_000);
type ShutdownResult = {
  durationMs: number;
  warnings: string[];
};

export async function runGatewayClosePrelude(params: {
  stopDiagnostics?: () => void;
  skillsChangeUnsub?: () => void | Promise<void>;
  disposeNodeReapproval: () => void;
  stopChannelHealthMonitor?: () => Promise<void>;
  stopReadinessEventLoopHealth?: () => void;
  closeMcpServer?: () => Promise<void>;
}): Promise<void> {
  params.stopDiagnostics?.();
  await measureGatewayCloseStep("restart.close.skills-watcher", () => params.skillsChangeUnsub?.());
  params.disposeNodeReapproval();
  await measureGatewayCloseStep("restart.close.channel-health-monitor", () =>
    params.stopChannelHealthMonitor?.(),
  );
  params.stopReadinessEventLoopHealth?.();
  await measureGatewayCloseStep("restart.close.mcp-server", () =>
    params.closeMcpServer?.().catch(() => {}),
  );
}

async function waitForHttpClose(params: {
  closePromise: Promise<void>;
  timeoutMs: number;
  label: string;
  warnings: string[];
}): Promise<boolean> {
  return await settlesWithin(params.closePromise, params.timeoutMs).catch((err: unknown) => {
    const detail = err instanceof Error ? err.message : String(err);
    shutdownLog.warn(`${params.label}: ${detail}`);
    recordShutdownWarning(params.warnings, params.label);
    return true;
  });
}

async function closeHttpListener(params: {
  server: HttpServer;
  label: string;
  warnings: string[];
}): Promise<void> {
  const { server, label, warnings } = params;
  server.closeIdleConnections?.();
  const closePromise = new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (!err || hasErrnoCode(err, "ERR_SERVER_NOT_RUNNING")) {
        resolve();
        return;
      }
      reject(err);
    });
  });
  void closePromise.catch(() => undefined);
  const closedWithinGrace = await waitForHttpClose({
    closePromise,
    timeoutMs: getHttpCloseGraceMs(),
    label,
    warnings,
  });
  if (closedWithinGrace) {
    return;
  }
  shutdownLog.warn(
    `${label} close exceeded ${getHttpCloseGraceMs()}ms; forcing connection shutdown and waiting for close`,
  );
  recordShutdownWarning(warnings, label);
  server.closeAllConnections?.();
  const closedAfterForce = await waitForHttpClose({
    closePromise,
    timeoutMs: getHttpCloseForceWaitMs(),
    label,
    warnings,
  });
  if (!closedAfterForce) {
    throw new GatewayShutdownCleanupRetainedError(
      [],
      `${label} close still pending after forced connection shutdown (${getHttpCloseForceWaitMs()}ms)`,
    );
  }
}

export type GatewayCloseParams = {
  retainSharedState?: boolean;
  resolveGatewayContext: GatewayRunShutdownParams["resolveGatewayContext"];
  closePluginRegistry: ReturnType<typeof createPluginRegistryOwner>["close"];
  pluginMetadata: Pick<GatewayPluginMetadataOwner, "beginClose" | "close">;
  bonjourStop: (() => Promise<void>) | null;
  tailscaleCleanup: (() => Promise<void>) | null;
  clearSecretsRuntimeSnapshot?: (() => void) | null;
  channelIds?: readonly ChannelId[];
  stopChannel: (name: ChannelId, accountId?: string) => Promise<void>;
  pluginServices: PluginServicesHandle | null;
  disposeAllBundleLspRuntimes: () => Promise<void>;
  drainWorktreeRunEnd: () => Promise<void>;
  drainRetainedOpenAiEmbeddingProviders: () => Promise<void>;
  stopGmailWatcher: () => Promise<void>;
  closeProviderTransportDispatcherPool: () => Promise<void>;
  cron: { stop: () => void; stopAndDrain?: () => Promise<void> };
  stopCronMaintenance?: () => Promise<void>;
  stopScheduledServices: () => Promise<void>;
  maintenance: GatewayMaintenanceHandles | null;
  stopMediaCleanup: () => Promise<MediaCleanupStopResult>;
  agentUnsub: (() => Promise<void> | void) | null;
  transcriptUnsub: (() => void) | null;
  lifecycleUnsub: (() => void) | null;
  clients: Set<{
    connectionKind?: "gateway" | "worker";
    socket: { close: (code: number, reason: string) => void };
  }>;
  finishRequestEntries?: () => Promise<void>;
  drainSdkWork?: () => Promise<void>;
  stopScheduler: () => Promise<void>;
  closeSdkResources?: () => Promise<void>;
  wss?: WebSocketServer;
  httpServer?: HttpServer;
  httpServers?: HttpServer[];
  drainActiveSessionsForShutdown?: (params: {
    reason: "shutdown" | "restart";
    totalTimeoutMs?: number;
  }) => Promise<{ emittedSessionIds: string[]; timedOut: boolean }>;
  chatRunState: ChatRunState;
};

export type GatewayClosePrepareParams = GatewayRunShutdownParams & {
  disposeAllCodeModeRuns: () => Promise<void> | void;
  preparePluginRegistryClose: ReturnType<typeof createPluginRegistryOwner>["prepareClose"];
  updateCheckStop?: (() => Promise<void> | void) | null;
  configReloader: { stop: () => Promise<void> };
};

export async function prepareGatewayClose(
  params: GatewayClosePrepareParams,
  opts?: GatewayCloseOptions,
) {
  const start = Date.now();
  const warnings: string[] = [];
  const notice = resolveGatewayShutdownNotice(opts);
  const { reason } = notice;
  const restartExpectedMs = notice.restartExpectedMs ?? null;
  const restart = restartExpectedMs !== null;
  const cleanupWork = new AsyncWorkScope();
  const exitAfterClose = opts?.exitAfterClose === true;
  const { shutdownStep, retainedErrors } = createGatewayCloseSteps(
    reason,
    warnings,
    cleanupWork,
    exitAfterClose,
  );
  fenceSessionSuspensionWritesForGatewayShutdown();

  const triggerLifecycleHook = async (action: "shutdown" | "pre-restart", timeoutMs: number) => {
    const hookName = `gateway:${action}` as const;
    try {
      const event = createInternalHookEvent("gateway", action, hookName, {
        reason,
        restartExpectedMs,
      });
      const hookPromise = cleanupWork.track(() =>
        measureGatewayCloseStep(`gateway-${action}-hook`, () => triggerInternalHook(event)),
      );
      void hookPromise.catch(() => undefined);
      if (!exitAfterClose) {
        await hookPromise;
      } else if (!(await settlesWithin(hookPromise, timeoutMs))) {
        shutdownLog.warn(`${hookName} hook timed out after ${timeoutMs}ms; continuing shutdown`);
        recordShutdownWarning(warnings, hookName);
      }
    } catch (error) {
      shutdownLog.warn(`${hookName}: ${formatErrorMessage(error)}`);
      recordShutdownWarning(warnings, hookName);
    }
  };

  const prepareRuns = async () => {
    const admissions = await prepareGatewayRunShutdown({ ...params, warnings });
    void shutdownStep(
      "session-admissions",
      () => admissions.released,
      admissions.inspectPending,
      admissions.inspectDetails,
    );
    return admissions.failure;
  };

  try {
    const failure = await prepareRuns();
    await shutdownStep("update-check", () => params.updateCheckStop?.());
    await shutdownStep("config-reloader", () => params.configReloader.stop());
    await triggerLifecycleHook(
      "shutdown",
      resolveTimeoutMs(
        "gateway.server-close.gateway-shutdown-hook",
        GATEWAY_SHUTDOWN_HOOK_TIMEOUT_MS,
      ),
    );
    if (restart) {
      await triggerLifecycleHook(
        "pre-restart",
        resolveTimeoutMs(
          "gateway.server-close.gateway-pre-restart-hook",
          GATEWAY_PRE_RESTART_HOOK_TIMEOUT_MS,
        ),
      );
    }
    await shutdownStep("code-mode-runs", () => params.disposeAllCodeModeRuns());
    await shutdownStep("acp-session-manager", () => disposeAcpSessionManager("gateway-shutdown"));
    const memoryPreparation = cleanupWork.track(() =>
      measureGatewayCloseStep(
        "restart.close.memory-preparation",
        params.preparePluginRegistryClose,
      ),
    );
    void memoryPreparation.catch((error: unknown) => {
      shutdownLog.warn(`memory preparation failed during shutdown: ${formatErrorMessage(error)}`);
      recordShutdownWarning(warnings, "memory-managers");
    });
    return {
      start,
      notice,
      restart,
      warnings,
      cleanupWork,
      retainedErrors,
      failure,
      exitAfterClose,
    };
  } catch (error) {
    if (!isGatewayCleanupRetainedError(error)) {
      if (exitAfterClose) {
        await settlesWithin(cleanupWork.drain(), getRuntimeCloseGraceMs());
      } else {
        await cleanupWork.drain();
      }
    }
    throw error;
  }
}

export function completeGatewayClose(
  params: GatewayCloseParams,
  preparation: Awaited<ReturnType<typeof prepareGatewayClose>>,
): Promise<ShutdownResult> {
  return preparation.cleanupWork.run(async () => {
    const result = await closeGatewayResources(params, preparation).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const drain = preparation.cleanupWork.drain();
    if (!result.ok) {
      throw result.error;
    }
    if (!preparation.exitAfterClose) {
      await drain;
    } else if (!(await settlesWithin(drain, getRuntimeCloseGraceMs()))) {
      throw new GatewayShutdownCleanupRetainedError([]);
    }
    return result.value;
  });
}

async function closeGatewayResources(
  params: GatewayCloseParams,
  preparation: Awaited<ReturnType<typeof prepareGatewayClose>>,
): Promise<ShutdownResult> {
  await measureGatewayCloseStep("restart.close.metadata-begin", () =>
    params.pluginMetadata.beginClose(),
  );
  const { start, notice, restart, warnings, cleanupWork } = preparation;
  const { reason } = notice;
  const restartExpectedMs = notice.restartExpectedMs ?? null;
  let mediaCleanupStopResult: MediaCleanupStopResult | undefined;
  const resourceCleanupErrors: unknown[] = [];
  const recordResourceCleanupFailure = (error: unknown) => {
    if (hasRetainedPluginRuntimeCloseError(error)) {
      throw error;
    }
    resourceCleanupErrors.push(error);
  };
  let closeFailure: { error: unknown } | undefined;
  const { measureCloseStep, shutdownStep, retainedErrors } = createGatewayCloseSteps(
    reason,
    warnings,
    cleanupWork,
    preparation.exitAfterClose,
  );
  let stopExporters: PluginServiceStop | undefined;
  const stopPluginServices = async (stop: PluginServiceStop) => {
    const result = await runWithGatewayShutdownCleanupAdmission(stop);
    if (result?.errors.length) {
      recordShutdownWarning(warnings, "plugin-services");
    }
  };
  const closeAgentAndExporters = () => {
    const finish = stopExporters;
    stopExporters = undefined;
    return shutdownStep("agent-unsub", async () => {
      try {
        await params.agentUnsub?.();
      } finally {
        if (finish) {
          await stopPluginServices(finish).catch((error: unknown) => {
            recordShutdownWarning(warnings, "plugin-services");
            resourceCleanupErrors.push(error);
          });
        }
      }
    });
  };
  const disposeRuntime = async (
    label:
      | "plugin-services"
      | "cli-live-sessions"
      | "agent-harnesses"
      | "bundle-mcp"
      | "bundle-lsp"
      | "embedding-providers",
    dispose: () => Promise<void>,
  ) => {
    const disposePromise = cleanupWork
      .track(() => measureGatewayCloseStep(label, () => Promise.resolve().then(dispose)))
      .catch((err: unknown) => {
        shutdownLog.warn(`${label} runtime disposal failed during shutdown: ${String(err)}`);
        recordShutdownWarning(warnings, label);
        resourceCleanupErrors.push(err);
      });
    if (!preparation.exitAfterClose) {
      await disposePromise;
    } else if (!(await settlesWithin(disposePromise, getRuntimeCloseGraceMs()))) {
      shutdownLog.warn(
        `${label} runtime disposal exceeded ${getRuntimeCloseGraceMs()}ms; continuing shutdown`,
      );
      recordShutdownWarning(warnings, label);
    }
  };
  try {
    if (params.drainActiveSessionsForShutdown) {
      await shutdownStep("session-end-drain", async () => {
        const drainReason: "shutdown" | "restart" = restart ? "restart" : "shutdown";
        const totalTimeoutMs = resolveTimeoutMs(
          "gateway.active-sessions-shutdown-drain.total",
          resolveTimeoutMs("gateway.active-sessions-shutdown-drain", 2_000),
        );
        const result = await params.drainActiveSessionsForShutdown!({
          reason: drainReason,
          totalTimeoutMs,
        });
        if (result.timedOut) {
          shutdownLog.warn(
            `session-end-drain timed out after ${totalTimeoutMs}ms after ${result.emittedSessionIds.length} sessions; continuing shutdown`,
          );
          recordShutdownWarning(warnings, "session-end-drain");
        }
      });
    }
    if (params.bonjourStop) {
      await shutdownStep("bonjour", () => params.bonjourStop!());
    }
    const services = params.pluginServices;
    if (services) {
      await disposeRuntime("plugin-services", () =>
        stopPluginServices(() =>
          services.stop(
            params.agentUnsub
              ? {
                  deferDiagnosticsExporters: (finish) => {
                    stopExporters = finish;
                  },
                }
              : undefined,
          ),
        ),
      );
    }
    await measureGatewayCloseStep("restart.close.channels", async () => {
      const channelIds = params.channelIds ?? listChannelPlugins().map((plugin) => plugin.id);
      for (const channelId of channelIds) {
        await shutdownStep(`channel/${channelId}`, () => params.stopChannel(channelId));
      }
    });
    await disposeRuntime("cli-live-sessions", disposeAllCliLiveSessions);
    await disposeRuntime("agent-harnesses", disposeRegisteredAgentHarnesses);
    await shutdownStep("ai-session-resources", () => cleanupSessionResources());
    await measureGatewayCloseStep("restart.close.bundle-runtimes", async () => {
      await Promise.all([
        disposeRuntime("bundle-mcp", disposeAllSessionMcpRuntimes),
        disposeRuntime("bundle-lsp", params.disposeAllBundleLspRuntimes),
      ]);
    });
    await shutdownStep("artifact-downloads", clearArtifactDownloads);
    await shutdownStep("periodic-maintenance", () => params.maintenance?.stopPeriodicTasks());
    await shutdownStep("skill-usage", () => params.maintenance?.skillUsageCleanup());
    try {
      mediaCleanupStopResult = await measureCloseStep("media-cleanup", () =>
        params.stopMediaCleanup(),
      );
    } catch (err) {
      shutdownLog.warn(`media-cleanup: ${err instanceof Error ? err.message : String(err)}`);
      recordShutdownWarning(warnings, "media-cleanup");
    }
    if (mediaCleanupStopResult !== "drained") {
      recordShutdownWarning(warnings, "media-cleanup");
    }
    await shutdownStep("gmail-watcher", () => params.stopGmailWatcher());
    await shutdownStep("scheduled-services", params.stopScheduledServices);
    await shutdownStep("cron", () =>
      params.cron.stopAndDrain ? params.cron.stopAndDrain() : params.cron.stop(),
    );
    await shutdownStep("cron-maintenance", () => params.stopCronMaintenance?.());
    if (params.agentUnsub) {
      await closeAgentAndExporters();
    }
    heartbeatNotifications.onEvent = () => {};
    if (params.transcriptUnsub) {
      await shutdownStep("transcript-unsub", () => params.transcriptUnsub!());
    }
    if (params.lifecycleUnsub) {
      await shutdownStep("lifecycle-unsub", () => params.lifecycleUnsub!());
    }
    params.chatRunState.clear();
    let clientCloseFailures = 0;
    for (const c of params.clients) {
      try {
        c.socket.close(
          1012,
          c.connectionKind === "worker" ? "gateway-shutdown" : "service restart",
        );
      } catch {
        clientCloseFailures++;
      }
    }
    if (clientCloseFailures > 0) {
      shutdownLog.warn(`failed to close ${clientCloseFailures} WebSocket client(s)`);
      recordShutdownWarning(warnings, "ws-clients");
    }
    params.clients.clear();
    if (params.wss) {
      const closeGraceMs = resolveTimeoutMs(
        "gateway.websocket-close-grace",
        WEBSOCKET_CLOSE_GRACE_MS,
      );
      const forceWindowMs = resolveTimeoutMs(
        "gateway.websocket-close-force",
        WEBSOCKET_CLOSE_FORCE_CONTINUE_MS,
      );
      await measureCloseStep(
        "websocket-server",
        async () => {
          const wsClients = params.wss?.clients ?? new Set();
          const closePromise = new Promise<void>((resolve) => {
            params.wss?.close(() => resolve());
          });
          const closedWithinGrace = await settlesWithin(closePromise, closeGraceMs);
          if (!closedWithinGrace) {
            shutdownLog.warn(
              `websocket server close exceeded ${closeGraceMs}ms; forcing shutdown continuation with ${wsClients.size} tracked client(s)`,
            );
            recordShutdownWarning(warnings, "websocket-server");
            for (const client of wsClients) {
              try {
                client.terminate();
              } catch {}
            }
            if (!(await settlesWithin(closePromise, forceWindowMs))) {
              shutdownLog.warn(
                `websocket server close still pending after ${forceWindowMs}ms force window; continuing shutdown`,
              );
            }
          }
        },
        closeGraceMs + forceWindowMs + 250,
      );
    }
    await measureCloseStep("request-entries", () => params.finishRequestEntries?.());
    clearSessionTypingState();
    const transportServers =
      params.httpServers && params.httpServers.length > 0
        ? params.httpServers
        : params.httpServer
          ? [params.httpServer]
          : [];
    try {
      if (transportServers.length > 0) {
        await measureCloseStep(
          "http-server",
          async () => {
            const results = await Promise.allSettled(
              transportServers.map((server, index) =>
                closeHttpListener({
                  server,
                  label: transportServers.length > 1 ? `http-server[${index}]` : "http-server",
                  warnings,
                }),
              ),
            );
            const failure = results.find(
              (result): result is PromiseRejectedResult => result.status === "rejected",
            );
            if (failure) {
              throw failure.reason;
            }
          },
          getHttpCloseGraceMs() + getHttpCloseForceWaitMs() + 250,
        );
      }
    } finally {
      if (params.tailscaleCleanup) {
        await shutdownStep("tailscale", () => params.tailscaleCleanup!());
      }
    }
    await disposeRuntime("embedding-providers", params.drainRetainedOpenAiEmbeddingProviders);
  } catch (error) {
    closeFailure = { error };
    if (stopExporters) {
      await closeAgentAndExporters();
    }
  }
  try {
    await measureGatewayCloseStep("restart.close.cleanup-work", () =>
      cleanupWork.runWhenIdle(() => {}),
    );
    if (resourceCleanupErrors.length) {
      throw resourceCleanupErrors[0];
    }
    if (preparation.retainedErrors.length || retainedErrors.length) {
      throw new GatewayShutdownCleanupRetainedError([
        ...preparation.retainedErrors,
        ...retainedErrors,
      ]);
    }
    if (closeFailure) {
      throw closeFailure.error;
    }
    await measureCloseStep("worktree-run-end", params.drainWorktreeRunEnd);
    await shutdownStep(
      "provider-transport-dispatchers",
      params.closeProviderTransportDispatcherPool,
    );
    await measureCloseStep("request-entries", () => params.finishRequestEntries?.());
    await measureCloseStep("media-cleanup-drains", waitForMediaCleanupDrainsToSettle);
    await measureCloseStep("sdk-work", () => params.drainSdkWork?.());
    const swarmOwner = getCanonicalGatewayContextResolver(params.resolveGatewayContext);
    if (swarmOwner) {
      await measureCloseStep("swarm-scheduler", () =>
        closeSwarmScheduler(swarmOwner).catch(recordResourceCleanupFailure),
      );
    }
    await measureCloseStep("scheduler", () => params.stopScheduler());
    const registryClose = await measureCloseStep(
      "plugin-registry",
      () =>
        params.closePluginRegistry(async (retireRegistry) => {
          await measureCloseStep("sdk-resources", () =>
            params.closeSdkResources?.().catch(recordResourceCleanupFailure),
          );
          return measureCloseStep(
            "plugin-metadata",
            () =>
              params.pluginMetadata.close(async (retire) => {
                await measureCloseStep("shared-swarm-scheduler", () =>
                  closeSwarmScheduler().catch(recordResourceCleanupFailure),
                );
                await measureCloseStep("prepared-models", closePreparedModelRuntimeSnapshots);
                await measureCloseStep(
                  "transcript-workers",
                  closeSessionTranscriptReconcileWorkerPool,
                );
                await measureCloseStep("metadata-retirement", retire);
                await measureCloseStep("retirement-cleanup", () =>
                  cleanupWork.runWhenIdle(() => {}),
                );
                await measureCloseStep("incognito-sessions", () =>
                  memorySessionActorOwners.reset(),
                );
                const supervisorFailure = await measureCloseStep(
                  "process-supervisor",
                  () => shutdownProcessSupervisor().catch((error: unknown) => ({ error })),
                  resolveTimeoutMs("process.graceful-cancel", GRACEFUL_CANCEL_TIMEOUT_MS) + 1_000,
                );
                await measureCloseStep("agent-databases", closeOpenClawAgentDatabasesAsync);
                if (supervisorFailure) {
                  throw supervisorFailure.error;
                }
                await measureCloseStep("debug-proxy", () =>
                  finalizeActiveDebugProxyCaptures().catch(recordResourceCleanupFailure),
                );
                try {
                  await measureCloseStep(
                    "global-singletons",
                    () =>
                      drainGlobalSingletonLifecycleState(restart ? "restart" : "close", {
                        retainSharedState: params.retainSharedState,
                        measureReset: (name, reset) =>
                          measureGatewayCloseStep(`restart.close.global-singleton.${name}`, reset),
                      }),
                    resolveTimeoutMs("gateway.persistence-close-grace", PERSISTENCE_CLOSE_GRACE_MS),
                  );
                } finally {
                  try {
                    params.clearSecretsRuntimeSnapshot?.();
                  } catch {}
                }
              }, retireRegistry),
            getRegistryCloseGraceMs(),
          );
        }),
      getRegistryCloseGraceMs(),
    );
    for (const error of registryClose.memoryErrors) {
      shutdownLog.warn(`memory-managers: ${formatErrorMessage(error)}`);
      recordShutdownWarning(warnings, "memory-managers");
    }
    for (const { pluginId, hookId, error } of registryClose.pluginFailures) {
      recordShutdownWarning(warnings, `plugin/${pluginId}`);
      const message = `Plugin ${pluginId} cleanup failed (${hookId}): ${formatErrorMessage(error)}`;
      shutdownLog.warn(message);
      if (hookId === "session-store") {
        resourceCleanupErrors.push(new Error(message, { cause: error }));
      }
    }
  } catch (error) {
    if (!resourceCleanupErrors.includes(error)) {
      resourceCleanupErrors.push(error);
    }
  }
  if (closeFailure && !resourceCleanupErrors.includes(closeFailure.error)) {
    resourceCleanupErrors.unshift(closeFailure.error);
  }
  if (preparation.failure) {
    resourceCleanupErrors.push(preparation.failure.error);
  }
  resourceCleanupErrors.push(...preparation.retainedErrors, ...retainedErrors);
  const durationMs = Date.now() - start;
  if (resourceCleanupErrors.length > 0 || closeFailure) {
    shutdownLog.warn(
      `shutdown failed in ${durationMs}ms: ${resourceCleanupErrors.map(formatErrorMessage).join("; ")}${warnings.length ? `; warnings: ${warnings.join(", ")}` : ""}`,
    );
  } else if (warnings.length > 0) {
    shutdownLog.warn(`shutdown completed in ${durationMs}ms with warnings: ${warnings.join(", ")}`);
  } else {
    shutdownLog.info(`shutdown completed cleanly in ${durationMs}ms`);
  }

  recordGatewayRestartTrace("restart.close.total", durationMs, [
    ["reason", reason],
    ["restartExpectedMs", restartExpectedMs ?? "none"],
    ...collectGatewayProcessMemoryUsageMb(),
  ]);
  if (resourceCleanupErrors.length === 1) {
    throw resourceCleanupErrors[0];
  }
  if (resourceCleanupErrors.length > 1) {
    if (resourceCleanupErrors.every(isGatewayCleanupRetainedError)) {
      throw new GatewayShutdownCleanupRetainedError(resourceCleanupErrors);
    }
    throw new AggregateError(resourceCleanupErrors, "Gateway resource cleanup failed", {
      cause: resourceCleanupErrors[0],
    });
  }
  return { durationMs, warnings };
}
