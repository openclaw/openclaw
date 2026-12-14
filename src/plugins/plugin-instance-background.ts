import { createSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker-context.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { getBoundLegacyPluginSdkResourceHost } from "./legacy-sdk-resource-host.js";
import { PluginInstanceUnavailableError } from "./plugin-instance-error.js";
import {
  assertPluginInspectionAdmission,
  pluginInstanceInvocation,
} from "./plugin-instance-invocation.js";
import type { PluginInstanceHandle } from "./plugin-instance-scope.js";
import { getPluginRegistryRuntime } from "./registry-runtime-binding.js";
import {
  getGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "./runtime/gateway-request-scope.js";

export function createPluginBackgroundRunner(
  instance: PluginInstanceHandle,
  isCleanup: (token: object) => boolean,
  onDispose: (cleanup: () => void) => void,
): <T>(run: () => T) => T {
  const spawnBroker = getSpawnBroker();
  const readOnlyWorkers = createSqliteReadOnlyWorkerScope();
  instance.onModuleDispose(() => readOnlyWorkers.close());
  const authority = instance.owner?.record.generationOverlap
    ? instance.retainOwnerWork()
    : undefined;
  if (authority) {
    onDispose(authority.release);
  }
  const resourceHost = withPluginRuntimeGatewayContextResolver(
    undefined,
    getBoundLegacyPluginSdkResourceHost,
    { inheritRequestScope: false },
  );
  return (run) => {
    const current = pluginInstanceInvocation.getStore();
    assertPluginInspectionAdmission(current);
    const cleanup =
      current?.instance === instance && isCleanup(current.token)
        ? { instance, token: current.token }
        : undefined;
    const registry = instance.owner?.registry;
    const runtime = registry && getPluginRegistryRuntime(registry);
    const resolver = runtime && getGatewayContextResolver(runtime);
    return runInDetachedAsyncContext(() =>
      runWithSpawnBroker(spawnBroker, () =>
        readOnlyWorkers.run(() =>
          withPluginRuntimeGatewayContextResolver(resolver, () => {
            const invoke = () => {
              if (cleanup) {
                return pluginInstanceInvocation.run(cleanup, () => instance.run(run));
              }
              if (authority) {
                if (instance.owner?.revoked || instance.lifecycle.signal.aborted) {
                  throw new PluginInstanceUnavailableError(instance.pluginId);
                }
                return authority.run(run);
              }
              return instance.runInRegistry(registry, run, { joinDisposal: false });
            };
            return !resolver && resourceHost ? resourceHost.run(invoke) : invoke();
          }),
        ),
      ),
    );
  };
}

export function createResumeSignal() {
  const listeners = new Set<() => void>();
  return Object.assign(
    (wake: () => void) => {
      listeners.add(wake);
      return () => {
        listeners.delete(wake);
      };
    },
    {
      notify: () => {
        for (const wake of listeners) {
          wake();
        }
      },
    },
  );
}
