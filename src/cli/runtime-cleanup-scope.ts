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

export type JoinCliCommandResources = (confirm?: () => Promise<void>) => Promise<void>;

export type CliHarnessCleanup = {
  scheduler: GatewayScheduler;
  harnesses: Map<AgentHarnessImplementation, () => Promise<void>>;
  registries: Set<PluginRegistry>;
  closeSkillsWatchers: () => Promise<void>;
  closeRootPluginRegistry?: () => Promise<void>;
  harnessRegistryClaims?: Set<() => Promise<void>>;
  closePreparedModelRuntime?: () => Promise<void>;
  pluginResources?: CliPluginInvocationResources;
  releaseManagedProxy?: () => Promise<void>;
  finishCommand?: (join: JoinCliCommandResources) => Promise<void>;
  closeInvocation?: () => Promise<void>;
  retirementFailure?: Error;
};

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

export function getCliPluginInvocationResources(): CliPluginInvocationResources | undefined {
  const current = scope.getStore();
  return current && current !== "process" ? current.pluginResources : undefined;
}

// The command is itself admitted work. It must return before the CLI can join
// the plugin and broker owners that may still hold its temporary files.
export function deferCliCommandCompletion(
  finish: NonNullable<CliHarnessCleanup["finishCommand"]>,
): boolean {
  const cleanup = scope.getStore();
  if (!cleanup || cleanup === "process") {
    return false;
  }
  if (cleanup.finishCommand) {
    throw new Error("CLI command completion already registered");
  }
  cleanup.finishCommand = finish;
  return true;
}

function recordCliDisposerFailure(name: string, error: unknown): void {
  const cleanup = scope.getStore();
  if (cleanup && cleanup !== "process" && cleanup.finishCommand) {
    cleanup.retirementFailure ??= new Error(`CLI resource failed to retire: ${name}`, {
      cause: error,
    });
  }
}

export function retainCliRootPluginRegistry(close: () => Promise<void>): void {
  const current = scope.getStore();
  if (current && current !== "process") {
    current.closeRootPluginRegistry = close;
  }
}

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
    const executable = scope.getStore() === "process";
    return scope.run(undefined, () => (executable ? withGatewayStartupSignalOwner(run) : run()));
  }
  if (scope.getStore() !== "process") {
    return run();
  }
  const { GatewayScheduler } = await import("../infra/gateway-scheduler.js");
  const { prepareCliResourceCleanup, runCliDisposerAfterPending, withCliDisposerFailures } =
    await import("./runtime-cleanup.js");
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
  let retirement: Promise<void> | undefined;
  try {
    return await withCliDisposerFailures(recordCliDisposerFailure, () =>
      sdkResourceHost.run(() =>
        scope.run(cleanup, async () => {
          try {
            return await run(cleanup);
          } catch (error) {
            recordCliDisposerFailure("command", error);
            throw error;
          } finally {
            const retire = async (confirm?: () => Promise<void>) => {
              try {
                await cleanup.closeInvocation?.();
              } finally {
                if (!preparedModelCloseStarted) {
                  await runCliDisposerAfterPending(
                    "prepared-model-runtime",
                    closePreparedModelRuntime,
                  );
                }
                await runCliDisposerAfterPending("shared-state", async () => {
                  await resetGlobalSingletonLifecycleState(STATE_DATABASE_LIFECYCLE_KEY);
                  await resetGlobalSingletonLifecycleState(NATIVE_WORKER_LIFETIMES_KEY);
                  await closePostgresPool();
                });
              }
              if (cleanup.finishCommand) {
                const { waitForPendingCliDisposers } = await import("./runtime-cleanup.js");
                await waitForPendingCliDisposers();
                if (cleanup.retirementFailure) {
                  throw cleanup.retirementFailure;
                }
                await confirm?.();
              }
            };
            if (cleanup.finishCommand) {
              try {
                await cleanup.finishCommand((confirm) => (retirement ??= retire(confirm)));
              } finally {
                if (!retirement) {
                  await (retirement = retire());
                }
              }
            } else {
              await (retirement = retire());
            }
          }
        }),
      ),
    );
  } finally {
    const release = () => {
      releaseExitGate();
      finished.resolve();
    };
    // A command can report its cleanup deadline while the actual owner is still closing.
    if (retirement) {
      void retirement.then(release, release);
    } else {
      release();
    }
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
