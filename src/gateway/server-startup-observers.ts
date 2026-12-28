import { setImmediate as nextTurn } from "node:timers/promises";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { runWithMainThreadTaskStep } from "../infra/main-thread-stall.js";
import type { PluginHookGatewayCronService } from "../plugins/hook-gateway.types.js";
import type { createHookRunner } from "../plugins/hooks.js";
import type { PluginRegistry } from "../plugins/registry.js";
import {
  getGatewayRestartDrainSignal,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { sweepSessionStateWatchNotices } from "../sessions/session-state-events.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { measureStartup, type GatewayStartupTrace } from "./server-startup-trace.js";

type SubagentRegistryActivation = (resolveGatewayContext: GatewayContextResolver) => Promise<void>;

export async function runGatewayStartupObservers(params: {
  registry: PluginRegistry;
  resolveGatewayContext: GatewayContextResolver;
  loadSubagentRegistryActivation: () =>
    | SubagentRegistryActivation
    | Promise<SubagentRegistryActivation>;
  signal: AbortSignal;
  port: number;
  config: OpenClawConfig;
  workspaceDir: string;
  getCron: () => PluginHookGatewayCronService | undefined;
  trackDeferredSweep?: (run: () => Promise<void>) => Promise<void>;
  isClosing?: () => boolean;
  unlockStartupMethods?: () => void | Promise<void>;
  startupTrace?: GatewayStartupTrace;
  log: { warn: (message: string) => void };
  logHooks: {
    info: (message: string) => void;
    warn: (message: string) => void;
    error: (message: string) => void;
  };
  createHookRunner: (
    ...args: Parameters<typeof createHookRunner>
  ) => ReturnType<typeof createHookRunner> | Promise<ReturnType<typeof createHookRunner>>;
  refreshLatestUpdateRestartSentinel: () => Promise<unknown>;
  startDurableProcesses?: () => Promise<void>;
}): Promise<void> {
  if (params.signal.aborted || params.isClosing?.()) {
    return;
  }
  await nextTurn();
  if (params.signal.aborted || params.isClosing?.()) {
    return;
  }
  await runWithGatewayIndependentRootWorkAdmission(
    async () => {
      const context = params.resolveGatewayContext();
      if (!context || params.signal.aborted || params.isClosing?.()) {
        return;
      }
      if (params.startDurableProcesses) {
        await measureStartup(
          params.startupTrace,
          "post-attach.durable-processes",
          params.startDurableProcesses,
        );
      }
      await measureStartup(params.startupTrace, "post-attach.agent-deletions", async () => {
        const { resumeAgentDeletions } = await import("./server-agent-deletion-recovery.js");
        await resumeAgentDeletions(context, params.signal);
      });
      const activateSubagentRegistry = await params.loadSubagentRegistryActivation();
      if (params.signal.aborted || params.isClosing?.()) {
        return;
      }
      await measureStartup(params.startupTrace, "post-attach.subagent-registry", () =>
        activateSubagentRegistry(params.resolveGatewayContext),
      );
      if (params.signal.aborted || params.isClosing?.()) {
        return;
      }
      const { resumeMarkedSessions } = await import("./session-restart-resume.js");
      // Unlock fires from inside restart recovery; the span ends there, not when recovery ends.
      const discovered = createDeferredCore();
      const discovery = measureStartup(
        params.startupTrace,
        "post-attach.restart-discovery",
        () => discovered.promise,
      ).catch(() => {}); // The recovery call below reports the failure.
      const unlock = async () => {
        discovered.resolve();
        await discovery;
        if (!params.signal.aborted && !params.isClosing?.()) {
          await params.unlockStartupMethods?.();
        }
      };
      try {
        await runWithMainThreadTaskStep("startup:session-resume", () =>
          resumeMarkedSessions({
            context,
            signal: params.signal,
            log: params.log,
            onPrepared: unlock,
          }),
        );
      } catch (error) {
        // No effect once discovery has finished; later recovery failures keep its span.
        discovered.reject(error);
        params.signal.throwIfAborted();
        params.log.warn(`Restart resume discovery failed: ${String(error)}`);
        await unlock();
      } finally {
        discovered.resolve();
      }
    },
    "startup:session-resume",
    params.signal,
  );
  if (params.signal.aborted || params.isClosing?.()) {
    return;
  }
  const sentinelRefresh = runWithGatewayIndependentRootWorkAdmission(
    async () => {
      await measureStartup(params.startupTrace, "post-attach.update-sentinel", async () => {
        if (!params.isClosing?.()) {
          await params.refreshLatestUpdateRestartSentinel();
        }
      });
    },
    "startup:update-sentinel",
    params.signal,
  ).catch((err: unknown) => {
    params.log.warn(`restart sentinel refresh failed: ${String(err)}`);
  });
  try {
    await sweepSessionStateWatchNotices({
      signal: params.signal,
      trackDeferredSweep: params.trackDeferredSweep,
    });
    if (params.signal.aborted || params.isClosing?.()) {
      return;
    }
    const hookRunner = await params.createHookRunner(params.registry, { logger: params.logHooks });
    if (params.isClosing?.() || !hookRunner.hasHooks("gateway_start")) {
      return;
    }
    const { withPluginHttpRouteRegistry } = await import("../plugins/http-registry.js");
    if (params.isClosing?.()) {
      return;
    }
    await runWithGatewayIndependentRootWorkAdmission(
      async () => {
        if (params.isClosing?.()) {
          return;
        }
        await withPluginHttpRouteRegistry(params.registry, () =>
          hookRunner.runGatewayStart(
            { port: params.port },
            {
              port: params.port,
              config: params.config,
              workspaceDir: params.workspaceDir,
              abortSignal: AbortSignal.any([params.signal, getGatewayRestartDrainSignal()]),
              getCron: params.getCron,
            },
          ),
        );
      },
      "hooks:gateway-start",
      params.signal,
    ).catch((err: unknown) => {
      params.log.warn(`gateway_start hook failed: ${String(err)}`);
    });
  } finally {
    await sentinelRefresh;
  }
}
