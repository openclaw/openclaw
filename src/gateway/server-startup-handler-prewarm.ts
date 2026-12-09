import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { createHostIoPressureProbe } from "../infra/host-io-pressure.js";
import { isMemoryPressureHigh } from "../infra/host-memory.js";
import { getActiveGatewayRootWorkCount } from "../process/gateway-work-admission.js";
import { scheduleGatewayIdleTask, type GatewayIdleTaskHandle } from "./server-idle-task.js";
import type { GatewayStartupTrace } from "./server-startup-trace.js";

const GATEWAY_HANDLER_PREWARM_RETRY_DELAY_MS = 250;

type GatewayHandlerPrewarmItem = {
  name: string;
  requiresControlUi?: boolean;
  notBeforeMs?: number;
  waitForIdle?: boolean;
  load: (isCancelled: () => boolean) => Promise<unknown>;
};

function gatewayPrewarmItems(getConfig: () => OpenClawConfig): GatewayHandlerPrewarmItem[] {
  const items: GatewayHandlerPrewarmItem[] = [
    {
      name: "session-history-worker",
      requiresControlUi: true,
      // Browser loading must not defer preparation of the worker its first history read needs.
      waitForIdle: false,
      load: async (isCancelled) => {
        const { prewarmGatewaySessionHistory } = await import("./server-history-prewarm.js");
        if (!isCancelled()) {
          await prewarmGatewaySessionHistory(getConfig(), { isCancelled });
        }
      },
    },
    ...["chat.history", "chat.send", "sessions.list"].map((method): GatewayHandlerPrewarmItem => ({
      name: method,
      requiresControlUi: true,
      load: async (isCancelled) => {
        const [{ coreGatewayHandlers }, { prepareGatewayRequestHandler }] = await Promise.all([
          import("./server-methods/core-handlers.js"),
          import("./server-methods/lazy-core-handlers.js"),
        ]);
        if (!isCancelled()) {
          const handler = coreGatewayHandlers[method];
          if (!handler) {
            throw new Error(`Gateway prewarm handler not found: ${method}`);
          }
          await prepareGatewayRequestHandler(handler);
        }
      },
    })),
    { name: "agent-events", load: () => import("./server-chat.js") },
    { name: "session-key", load: () => import("./server-session-key.js") },
    {
      name: "reply-runtime",
      load: async (isCancelled) => {
        const { loadGetReplyFromConfigRuntime } =
          await import("../auto-reply/reply/dispatch-from-config.runtime-loaders.js");
        const { prewarmConfigDrivenReplyRuntime } = await loadGetReplyFromConfigRuntime();
        if (!isCancelled()) {
          await prewarmConfigDrivenReplyRuntime();
        }
      },
    },
    {
      name: "coding-tools",
      load: async (isCancelled) => {
        const { prewarmCodingToolAssembly } = await import("../agents/agent-tools.preparation.js");
        if (!isCancelled()) {
          await prewarmCodingToolAssembly();
        }
      },
    },
    {
      name: "session-diff-worker",
      load: async (isCancelled) => {
        const [
          { listAgentIds, resolveAgentWorkspaceDir, tryResolveDefaultAgentId },
          { runGitReadOperation },
        ] = await Promise.all([
          import("../agents/agent-scope.js"),
          import("../infra/git-read-cache.js"),
        ]);
        const cfg = getConfig();
        const agentId = tryResolveDefaultAgentId(cfg) ?? listAgentIds(cfg)[0];
        if (agentId && !isCancelled()) {
          await runGitReadOperation({
            type: "checkout.baseline",
            input: { cwd: resolveAgentWorkspaceDir(cfg, agentId) },
          });
        }
      },
    },
    {
      name: "context-window-cache",
      notBeforeMs: 5_000,
      load: async (isCancelled) => {
        const { prewarmContextWindowCacheAfterReady } = await import("../agents/context.js");
        if (!isCancelled()) {
          await prewarmContextWindowCacheAfterReady({ config: getConfig(), isCancelled });
        }
      },
    },
    {
      name: "memory-search",
      load: async (isCancelled) => {
        const { getMemoryCapabilityRegistration } = await import("../plugins/memory-state.js");
        if (isCancelled() || getMemoryCapabilityRegistration()?.pluginId !== "memory-core") {
          return;
        }
        const { loadBundledPluginPublicArtifactModuleSync } =
          await import("../plugins/public-surface-loader.js");
        if (isCancelled()) {
          return;
        }
        const { prewarmMemorySearchWorker } = loadBundledPluginPublicArtifactModuleSync<{
          prewarmMemorySearchWorker: (config: OpenClawConfig) => Promise<void>;
        }>({ dirName: "memory-core", artifactBasename: "prewarm-api.js" });
        await prewarmMemorySearchWorker(getConfig());
      },
    },
    {
      name: "plugins",
      requiresControlUi: true,
      load: async (isCancelled) => {
        const { listManagedPlugins } = await import("../plugins/management-service.js");
        if (!isCancelled()) {
          await listManagedPlugins({ config: getConfig() });
        }
      },
    },
  ];
  // Headless clients retain the request-time loaders without paying for browser preparation.
  return getConfig().gateway?.controlUi?.enabled === false
    ? items.filter((item) => !item.requiresControlUi)
    : items;
}

export function scheduleGatewayHandlerPrewarm(params: {
  scheduler: GatewayScheduler;
  getConfig: () => OpenClawConfig;
  startupTrace?: Pick<GatewayStartupTrace, "measure">;
  log: { warn: (msg: string) => void };
  waitForPostReadyWork?: () => Promise<void>;
}): GatewayIdleTaskHandle {
  let stopped = false;
  // A delayed warmup can outlive its initial headroom. Leave the remaining handlers cold.
  const shouldStop = () => stopped || isMemoryPressureHigh();
  const startedAt = params.scheduler.now();
  // Warm code and local facts without executing requests or acquiring live provider catalogs.
  const items = gatewayPrewarmItems(params.getConfig);
  let nextIndex = 0;
  let currentItemName = "unknown";
  let idleTask: GatewayIdleTaskHandle | undefined;

  const scheduleNext = () => {
    if (stopped || nextIndex >= items.length) {
      return;
    }
    void (async () => {
      await params.waitForPostReadyWork?.();
      if (shouldStop()) {
        return;
      }
      const item = items[nextIndex++];
      if (!item) {
        return;
      }
      currentItemName = item.name;
      const isBusy = () =>
        item.waitForIdle !== false && getActiveGatewayRootWorkCount({ excludeCurrent: true }) > 0;
      const load = () => item.load(() => shouldStop() || isBusy());
      idleTask = scheduleGatewayIdleTask({
        id: "startup:handler-prewarm",
        scheduler: params.scheduler,
        delayMs: Math.max(0, (item.notBeforeMs ?? 0) - (params.scheduler.now() - startedAt)),
        retryDelayMs: GATEWAY_HANDLER_PREWARM_RETRY_DELAY_MS,
        isClosing: shouldStop,
        isBusy,
        run: async () => {
          try {
            await (params.startupTrace
              ? params.startupTrace.measure(`post-ready.gateway-data.${item.name}`, load)
              : load());
          } finally {
            // Keep the outgoing join published until its lease and warning handler settle.
            void Promise.resolve(idleTask?.stop()).then(scheduleNext, scheduleNext);
          }
        },
        log: params.log,
        // Prewarm only improves latency; readiness and request-time loaders remain authoritative.
        errorMessage: `post-ready gateway data prewarm failed for ${item.name}`,
      });
    })().catch((err: unknown) => {
      params.log.warn(
        `post-ready gateway data prewarm failed for ${currentItemName}: ${String(err)}`,
      );
      scheduleNext();
    });
  };

  // One cache fill per event-loop turn lets immediate client work run between steps.
  scheduleNext();

  return {
    name: "handler-prewarm",
    stop: () => {
      stopped = true;
      return idleTask?.stop();
    },
  };
}

export function scheduleGatewayPrewarm(
  params: Parameters<typeof scheduleGatewayHandlerPrewarm>[0],
): GatewayIdleTaskHandle[] {
  // Leave scarce memory to requests; every warmup has a request-time loader.
  if (isMemoryPressureHigh()) {
    return [];
  }
  const hasIoPressure = createHostIoPressureProbe();
  const shouldDeferTemplates = () =>
    isMemoryPressureHigh() || getActiveGatewayRootWorkCount({ excludeCurrent: true }) > 0;
  return [
    scheduleGatewayHandlerPrewarm(params),
    scheduleGatewayIdleTask({
      id: "startup:dependency-template-prewarm",
      scheduler: params.scheduler,
      delayMs: 0,
      retryDelayMs: 60_000,
      repeatDelayMs: 60_000,
      isClosing: () => false,
      isBusy: shouldDeferTemplates,
      waitForReady: params.waitForPostReadyWork,
      run: async (signal) => {
        const { prewarmLocalWorkspaceTemplates } =
          await import("./worker-environments/local-workspace-prewarm.js");
        signal.throwIfAborted();
        await prewarmLocalWorkspaceTemplates({
          getConfig: params.getConfig,
          signal,
          shouldDefer: async () => shouldDeferTemplates() || (await hasIoPressure()),
        });
      },
      log: params.log,
      errorMessage: "post-ready sandbox dependency prewarm failed",
    }),
  ];
}
