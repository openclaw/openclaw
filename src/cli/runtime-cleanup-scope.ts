import { AsyncLocalStorage } from "node:async_hooks";
import "../plugins/plugin-source-capture-context.js";
import { isMainThread } from "node:worker_threads";
import type { AgentHarnessImplementation } from "../agents/harness/types.js";
import { PREPARED_MODEL_RUNTIME_LIFETIMES_KEY } from "../agents/prepared-model-runtime.types.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { closePostgresPool } from "../infra/postgres-sync/pool-state.js";
import { NATIVE_WORKER_LIFETIMES_KEY } from "../infra/worker-native-lifecycle.types.js";
import { prepareFileLogWriter } from "../logging/logger-file-transport.js";
import { createLegacyPluginSdkReplyDispatch } from "../plugins/legacy-sdk-reply-dispatch.js";
import { LegacyPluginSdkResourceHost } from "../plugins/legacy-sdk-resource-host.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  resetGlobalSingletonLifecycleState,
  resolveGlobalSingleton,
} from "../shared/global-singleton.js";
import { SKILLS_DISCOVERY_KEY } from "../skills/types.js";
import { STATE_DATABASE_LIFECYCLE_KEY } from "../state/openclaw-state-db-contract.js";
import { CliPluginInvocationResources } from "./plugin-invocation-resources.js";
import {
  installCliSignalExitHandlers,
  registerSignalExitGate,
  withGatewayStartupSignalOwner,
} from "./signal-exit-barrier.js";

export type CliHarnessCleanup = {
  scheduler: GatewayScheduler;
  harnesses: Map<AgentHarnessImplementation, () => Promise<void>>;
  registries: Set<PluginRegistry>;
  /** Captured before dispatch so source replacement cannot invalidate cleanup. */
  closeSkillsWatchers: () => Promise<void>;
  closeRootPluginRegistry?: () => Promise<void>;
  harnessRegistryClaims?: Set<() => Promise<void>>;
  closePreparedModelRuntime?: () => Promise<void>;
  pluginResources?: CliPluginInvocationResources;
  /** Executable routing stays available until admitted command work has settled. */
  releaseManagedProxy?: () => Promise<void>;
};

// Entry modules must stay runtime-free. Only executable bootstraps grant this scope;
// exported/programmatic CLI calls and Gateway boot retain their existing lifecycle.
const scope = resolveGlobalSingleton<AsyncLocalStorage<"process" | CliHarnessCleanup | undefined>>(
  Symbol.for("openclaw.cliRuntimeCleanup"),
  () => new AsyncLocalStorage(),
);

export function withCliProcessScope<T>(run: () => T): T {
  return scope.run("process", run);
}

export function hasCliProcessScope(): boolean {
  return scope.getStore() !== undefined;
}

/** Caller-owned programs and Gateway boot have no executable resource owner. */
export function getCliPluginInvocationResources(): CliPluginInvocationResources | undefined {
  const current = scope.getStore();
  return current && current !== "process" ? current.pluginResources : undefined;
}

export function retainCliRootPluginRegistry(close: () => Promise<void>): void {
  const current = scope.getStore();
  if (current && current !== "process") {
    // Each publication replaces the previous root; registry shutdown joins its retirement too.
    current.closeRootPluginRegistry = close;
  }
}

/** Finalizers own their Windows descendants until executable process exit. */
export async function retainCliProcessJobUntilExit(): Promise<void> {
  if (process.platform !== "win32" || !hasCliProcessScope()) {
    return;
  }
  const { retainWindowsProcessJobUntilExit } =
    await import("../process/supervisor/service-child-windows-job-native.js");
  retainWindowsProcessJobUntilExit();
}

export async function withCliCommandCleanup<T>(
  gatewayRun: boolean,
  run: (cleanup?: CliHarnessCleanup) => T | Promise<T>,
): Promise<T> {
  if (gatewayRun) {
    // Gateway owns its process lifetime; borrowed calls must not inherit CLI ownership.
    // The executable still needs a stop owner until its run loop installs one.
    const executable = scope.getStore() === "process";
    return scope.run(undefined, () => (executable ? withGatewayStartupSignalOwner(run) : run()));
  }
  if (scope.getStore() !== "process") {
    return run();
  }
  const { GatewayScheduler } = await import("../infra/gateway-scheduler.js");
  // Registered owner callbacks survive package replacement without loading dormant runtimes.
  const { prepareCliResourceCleanup, runCliDisposerAfterPending } =
    await import("./runtime-cleanup.js");
  // The first file log can be the interruption diagnostic. Bind its writer,
  // not its worker pool, while the executable still has its original files.
  await Promise.all([prepareCliResourceCleanup(), isMainThread && prepareFileLogWriter()]);
  const pluginResources = new CliPluginInvocationResources();
  const releaseSignals = installCliSignalExitHandlers();
  pluginResources.adopt({ release: async () => releaseSignals() });
  const sdkResourceHost = new LegacyPluginSdkResourceHost(createLegacyPluginSdkReplyDispatch());
  const scheduler = new GatewayScheduler();
  sdkResourceHost.bindScheduler(scheduler);
  pluginResources.adopt({ release: () => sdkResourceHost.close() });
  pluginResources.adopt({ release: () => scheduler.stop() });
  let preparedModelCloseStarted = false;
  const closePreparedModelRuntime = async () => {
    preparedModelCloseStarted = true;
    await resetGlobalSingletonLifecycleState(PREPARED_MODEL_RUNTIME_LIFETIMES_KEY);
  };
  const cleanup: CliHarnessCleanup = {
    scheduler,
    harnesses: new Map(),
    registries: new Set(),
    harnessRegistryClaims: new Set(),
    closePreparedModelRuntime,
    closeSkillsWatchers: () => resetGlobalSingletonLifecycleState(SKILLS_DISCOVERY_KEY),
    pluginResources,
  };
  const finished = createDeferredCore();
  const releaseExitGate = registerSignalExitGate(finished.promise, (signal, reason) => {
    const cause = signal ?? reason;
    pluginResources.beginClose(
      new DOMException(`CLI stopping${cause ? ` (${cause})` : ""}`, "AbortError"),
    );
    void scheduler.stop();
  });
  try {
    return await sdkResourceHost.run(() =>
      scope.run(cleanup, async () => {
        try {
          return await run(cleanup);
        } finally {
          // Model generations can hold native workers. Let them settle before shared-state cleanup.
          if (!preparedModelCloseStarted) {
            await runCliDisposerAfterPending("prepared-model-runtime", closePreparedModelRuntime);
          }
          await runCliDisposerAfterPending("shared-state", async () => {
            await resetGlobalSingletonLifecycleState(STATE_DATABASE_LIFECYCLE_KEY);
            await resetGlobalSingletonLifecycleState(NATIVE_WORKER_LIFETIMES_KEY);
            await closePostgresPool();
          });
        }
      }),
    );
  } finally {
    releaseExitGate();
    finished.resolve();
  }
}

export function retainCliRegistryHarnesses(
  registry: PluginRegistry,
  dispose: (harness: AgentHarnessImplementation) => Promise<void>,
  retain: () => (() => void | Promise<void>) | undefined,
): void {
  const current = scope.getStore();
  if (!current || current === "process") {
    return;
  }
  for (const { harness } of registry.agentHarnesses) {
    if (!current.registries.has(registry)) {
      // Retain physical custody for terminal teardown, not ordinary invocation authority.
      const release = retain();
      if (release) {
        const claims = current.harnessRegistryClaims;
        const releaseClaim = async () => {
          if (!claims || claims.delete(releaseClaim)) {
            await release();
          }
        };
        claims?.add(releaseClaim);
        current.pluginResources?.adopt({ release: releaseClaim });
      }
    }
    current.registries.add(registry);
    if (!current.harnesses.has(harness)) {
      // Preserve request facts as well as the exact registry binding after helpers unwind.
      current.harnesses.set(
        harness,
        AsyncLocalStorage.bind(() =>
          current.pluginResources
            ? current.pluginResources.runCleanup(() => dispose(harness))
            : dispose(harness),
        ),
      );
    }
  }
}
