import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { listAgentIds } from "../agents/agent-scope-config.js";
import { getRuntimeConfig } from "../config/io.js";
import { withPostgresStartup } from "../infra/database-engine/writer-operation.js";
import { formatErrorMessage } from "../infra/errors.js";
import { getResourceProfile } from "../infra/gateway-resource-profile.js";
import { retireQuestionChannelGateway } from "../infra/question-channel-runtime.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import { bindLegacyPluginSdkResourceHost } from "../plugins/legacy-sdk-resource-host.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../process/gateway-work-admission.js";
import { getAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import { closeGatewayDeviceRevocation } from "./device-revocation.js";
import { shouldUseGatewayOwnerProfile } from "./gateway-owner-profile.js";
import { isNamedOperatorRoleEnforcementEnabled } from "./operator-role-enforcement.js";
import { createGatewayChatMetadataLifecycle } from "./server-chat-metadata-lifecycle.js";
import type { startGatewayCoreRuntime } from "./server-core-runtime.js";
import { registerGatewayLifecycleRuntime } from "./server-lifecycle-runtime-context.js";
import { attachInitialGatewayLifetimeSidecars } from "./server-lifetime-sidecars.js";
import { readPreparedServerMethodModelCatalogs } from "./server-methods/optional-model-catalog.js";
import type { GatewayHostLifecycle } from "./server-public.js";
import type { SessionRowProjection } from "./session-row-projection.js";

const projectionWork = channel("openclaw.session.projection");

type GatewayCoreRuntime = Awaited<ReturnType<typeof startGatewayCoreRuntime>>;
type GatewayLogger = ReturnType<typeof createSubsystemLogger>;

export async function prepareGatewayKernelRequestRuntime(params: {
  coreRuntime: GatewayCoreRuntime;
  log: GatewayLogger;
  logHealth: GatewayLogger;
  hostLifecycle?: GatewayHostLifecycle;
  waitForPostReadyWork?: () => Promise<void>;
}) {
  const { coreRuntime: runtime, log, logHealth } = params;
  const {
    minimalTestGateway,
    runtimeState,
    bindApprovalPublicationContext,
    startupTrace,
    workerPlacementRuntime,
    githubPublicationRuntime,
    pluginGatewayContext,
    getAttachedGatewayMethodRegistry,
    gatewayInstanceRuntimeRef,
    startupState,
    shutdownRuntime,
  } = runtime;
  const [chatMetadataLifecycle, configRevisionProjector] = await Promise.all([
    startupTrace.measure("gateway.chat-metadata-lifecycle", () =>
      createGatewayChatMetadataLifecycle({
        getConfig: getRuntimeConfig,
        log,
        getPluginMetadataSnapshot: runtime.getPluginMetadataSnapshot,
      }),
    ),
    startupTrace.measure("gateway.config-revision-key", async () => {
      const { loadGatewayConfigRevisionProjector } = await import("./config-revision-token.js");
      return loadGatewayConfigRevisionProjector({ env: process.env });
    }),
  ]);
  const gatewayRequestContext = await startupTrace.measure("gateway.request-context", async () => {
    const { createGatewayRequestContext } = await import("./server-request-context.js");
    return createGatewayRequestContext({
      runtime,
      configRevisionProjector,
      chatMetadataLifecycle,
      log,
      logHealth,
    });
  });
  gatewayRequestContext.restartResumeWindows = runtime.opts.restartResumeWindows;
  const orchestrator = runtime.opts.dangerouslyAllowWorkerMessagesAsUser;
  if (orchestrator !== undefined) {
    const { bindAgentLifecycleMatcher, captureAgentLifecycleBinding } =
      await import("../agents/agent-lifecycle-binding.js");
    const binding = await captureAgentLifecycleBinding(getRuntimeConfig, orchestrator);
    if (
      !binding ||
      binding.agentId !== orchestrator ||
      (binding.provenance && binding.provenance.createdVia !== "operator")
    ) {
      throw new Error(
        "Choose an existing agent for --dangerously-allow-worker-messages-as-user. Agents recorded as created by another agent or a template are ineligible.",
      );
    }
    log.warn(
      `Dangerous permission enabled: ${orchestrator} can send messages as you to any chat you can write to.`,
    );
    gatewayRequestContext.startupRequiredAgentId = orchestrator;
    const matches = bindAgentLifecycleMatcher(binding);
    gatewayRequestContext.isSessionOrchestrator = (agentId) =>
      agentId === orchestrator && matches(getRuntimeConfig());
  }
  gatewayRequestContext.restartLoopBreakerTripped =
    runtime.opts.channelAutostartSuppression?.reason === "crash-loop-breaker";
  let projectionReady: Promise<SessionRowProjection> | undefined;
  let requestRuntimeReady: Promise<void> | undefined;
  const projectionLifetime: { closing: boolean; detach?: () => void } = { closing: false };
  runtime.registerGatewayLifetimeSidecars({
    name: "request-runtime",
    stop: async () => {
      projectionLifetime.closing = true;
      retireQuestionChannelGateway(runtime.connectionWork.signal);
      closeGatewayDeviceRevocation(gatewayRequestContext);
      await gatewayRequestContext.scopeUpgradeCoordinator?.close();
      const projection = await projectionReady?.catch(() => undefined);
      await shutdownRuntime.flushPendingSessionsChangedEvents(gatewayRequestContext);
      if (projection) {
        await shutdownRuntime.drainSessionEventPublications(projection);
      }
      projectionLifetime.detach?.();
      projection?.dispose();
    },
  });
  const initializeRequestRuntime = AsyncLocalStorage.bind(async () => {
    runtime.connectionWork.signal.throwIfAborted();
    let projectionStart: number | undefined;
    projectionReady = runtime.opts.updateCanary
      ? undefined
      : startupTrace.measure("sessions.projection", async () => {
          const { createSessionRowProjection } = await startupTrace.measure(
            "sessions.projection-import",
            () => import("./session-row-projection.js"),
          );
          if (projectionWork.hasSubscribers) {
            projectionStart = performance.now();
          }
          return withPostgresStartup(() =>
            createSessionRowProjection({
              cfg: getRuntimeConfig(),
              getConfig: getRuntimeConfig,
              getPolicyConfig: gatewayRequestContext.getCommittedRuntimeConfig ?? getRuntimeConfig,
              getModelCatalog: () =>
                readPreparedServerMethodModelCatalogs(
                  gatewayRequestContext,
                  listAgentIds(getRuntimeConfig()),
                ),
              context: gatewayRequestContext,
              placementFactsReader: runtime.workerEnvironmentStartup?.placementStore,
            }),
          );
        });
    const projection = await projectionReady;
    if (projectionLifetime.closing) {
      throw new Error("Gateway closed during session projection startup");
    }
    if (projection) {
      projectionLifetime.detach = runtime.attachSessionRowProjection(projection);
      if (
        shouldUseGatewayOwnerProfile({
          role: "operator",
          authMethod: runtime.getResolvedAuth().mode,
          rolesConfigured: isNamedOperatorRoleEnforcementEnabled(getRuntimeConfig()),
        })
      ) {
        try {
          await startupTrace.measure("gateway.owner-profile", async () => {
            const [{ ensureCanonicalGatewayOwnerProfile }, { resolveHostAccountName }] =
              await Promise.all([
                import("../state/user-profile-writes.js"),
                import("../infra/host-account-name.js"),
              ]);
            await ensureCanonicalGatewayOwnerProfile(resolveHostAccountName);
          });
        } catch (error) {
          log.warn(`Gateway owner profile preparation failed: ${formatErrorMessage(error)}`);
        }
      }
      const waitStart = projectionStart === undefined ? undefined : performance.now();
      await startupTrace.measure("sessions.materialize", () => projection.ensureMaterialized());
      if (projectionStart !== undefined && waitStart !== undefined) {
        const end = performance.now();
        projectionWork.publish({
          projectionWallMs: end - projectionStart,
          materializeBarrierMs: end - waitStart,
        });
      }
      if (projectionLifetime.closing) {
        throw new Error("Gateway closed during session projection startup");
      }
      const controlUiEnabled =
        runtime.opts.controlUiEnabled ?? getRuntimeConfig().gateway?.controlUi?.enabled ?? true;
      if (controlUiEnabled) {
        void runtime.connectionWork
          .track(async () => {
            if (getResourceProfile() === "lean" && params.waitForPostReadyWork) {
              await params.waitForPostReadyWork();
            }
            if (runtime.lifecycle.closePreludeStarted || runtime.connectionWork.signal.aborted) {
              return;
            }
            return runWithGatewayIndependentRootWorkAdmission(
              async () => {
                const { listProjectedSessions } = await import("./session-utils-list.js");
                runtime.connectionWork.signal.throwIfAborted();
                await startupTrace.measure("sessions.first-page", () =>
                  listProjectedSessions({
                    projection,
                    opts: { limit: 100, archived: false, rowMode: "sidebar" },
                    acceptsSerializedJson: true,
                  }),
                );
              },
              "startup:session-row-prewarm",
              runtime.connectionWork.signal,
            );
          })
          .catch((error: unknown) => {
            if (!runtime.connectionWork.signal.aborted) {
              log.warn(`Session first-page preparation failed: ${formatErrorMessage(error)}`);
            }
          });
      }
    }
    if (!runtime.opts.updateCanary) {
      const admissions = getAgentDatabaseStartupAdmission()?.pendingAdmissions;
      const lean = getResourceProfile() === "lean" ? params.waitForPostReadyWork?.() : undefined;
      await startupTrace.measure("gateway.lifetime-sidecars", () =>
        attachInitialGatewayLifetimeSidecars({
          scheduler: runtime.scheduler,
          chatMetadataLifecycle,
          gatewayRequestContext,
          flushPendingSessionsChangedEvents: shutdownRuntime.flushPendingSessionsChangedEvents,
          minimalTestGateway,
          canStartUsageBackfill:
            admissions || lean
              ? Promise.all([admissions, lean]).then(() => !runtime.lifecycle.closePreludeStarted)
              : undefined,
          logWarning: (message) => log.warn(message),
          ...(!workerPlacementRuntime && githubPublicationRuntime
            ? { reconcileGitHubPublications: githubPublicationRuntime.reconcilePublications }
            : {}),
          publishSidecars: runtimeState.gatewayLifetimeSidecars.publish,
        }),
      );
    }
  });
  const ensureRequestRuntimeReady = () => (requestRuntimeReady ??= initializeRequestRuntime());
  gatewayRequestContext.requestEntryLifetime = runtime.requestEntryLifetime;
  bindApprovalPublicationContext(gatewayRequestContext);
  pluginGatewayContext.current = gatewayRequestContext;
  gatewayRequestContext.dispatchHookAgentTurn = async (pluginId, hookParams) => {
    const transport = runtime.transportBridge.current();
    if (!transport) {
      throw new Error("Gateway listener must start before plugin hook dispatch");
    }
    return await transport.dispatchHookAgentTurn(pluginId, hookParams);
  };
  const { createGatewayInstanceRuntime } = await startupTrace.measure(
    "gateway.instance-runtime-import",
    () => import("./server-instance-runtime.js"),
  );
  const instanceRuntime = createGatewayInstanceRuntime({
    getContext: () => gatewayRequestContext,
    getMethodRegistry: () => getAttachedGatewayMethodRegistry(),
    isDispatchAvailable: () => startupState.dispatchReady,
    logError: (message) => log.error(message),
  });
  const releaseLifecycleRuntime = registerGatewayLifecycleRuntime(instanceRuntime.lifecycle);
  const gatewayInstanceRuntime = {
    ...instanceRuntime,
    close: () => {
      instanceRuntime.close();
      releaseLifecycleRuntime();
    },
  };
  gatewayInstanceRuntimeRef.current = gatewayInstanceRuntime;
  gatewayRequestContext.resolveGatewayContext = () =>
    gatewayInstanceRuntime.isAvailable() ? gatewayRequestContext : undefined;
  bindLegacyPluginSdkResourceHost(
    gatewayRequestContext.resolveGatewayContext,
    runtime.sdkResourceHost,
  );
  bindGatewayContextResolver(
    gatewayRequestContext.resolveGatewayContext,
    runtime.resolvePluginGatewayContext,
  );
  const hostLifecycle = params.hostLifecycle;
  if (hostLifecycle) {
    gatewayRequestContext.hostLifecycle = {
      externalRestart: hostLifecycle.externalRestart,
      getShutdownBudget: () => hostLifecycle.getShutdownBudget?.(),
      request: (action, assertCaller) =>
        hostLifecycle.request(action, () => {
          if (
            runtime.requestEntryLifetime.signal.aborted ||
            !gatewayInstanceRuntime.isAvailable()
          ) {
            throw new Error(
              "Gateway lifecycle is unavailable for this closed instance. Reconnect and retry.",
            );
          }
          assertCaller();
        }),
    };
  }
  gatewayRequestContext.approvalEvents = gatewayInstanceRuntime.approvalEvents;
  gatewayRequestContext.lifecycleRuntime = gatewayInstanceRuntime.lifecycle;
  bindGatewayContextResolver(
    gatewayInstanceRuntime.lifecycle,
    gatewayRequestContext.resolveGatewayContext,
  );
  gatewayRequestContext.createAgentTurnFacade = gatewayInstanceRuntime.createAgentTurnFacade;
  return {
    ...runtime,
    chatMetadataLifecycle,
    gatewayRequestContext,
    gatewayInstanceRuntime,
    ensureRequestRuntimeReady,
  };
}

export type GatewayKernelRuntime = Awaited<ReturnType<typeof prepareGatewayKernelRequestRuntime>>;
