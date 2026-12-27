import { isPreparedModelRuntimePluginLifecycleFailure } from "../agents/prepared-model-runtime-admission-errors.js";
import { isPluginReloadingError } from "../plugins/plugin-replacement-retry.js";
import {
  capturePluginRegistryLifecycleEpoch,
  isPluginRegistryActivated,
} from "../plugins/registry-lifecycle.js";
import {
  ExpiredPluginRegistryScopeError,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import type { PluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.types.js";
import { runOutsidePluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";

const retiredGrantScopes = new WeakSet<PluginRuntimeGatewayRequestScope>();

function isReplacedGeneration(registry: PluginRuntimeGatewayRequestScope["pluginRegistry"]) {
  return (
    registry !== undefined &&
    isPluginRegistryActivated(registry) &&
    capturePluginRegistryLifecycleEpoch(registry) === undefined
  );
}

export function runInMcpGrantRequestScope<T>(
  scope: PluginRuntimeGatewayRequestScope,
  run: () => T,
): T {
  return withPluginRuntimeGatewayRequestScope(
    scope,
    retiredGrantScopes.has(scope) || isReplacedGeneration(scope.pluginRegistry)
      ? () => runOutsidePluginRuntimeGenerationScope(run)
      : run,
  );
}

export async function resolveInMcpGrantRequestScope<T>(
  scope: PluginRuntimeGatewayRequestScope,
  resolve: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  try {
    return await runInMcpGrantRequestScope(scope, resolve);
  } catch (error) {
    if (
      retiredGrantScopes.has(scope) ||
      !(
        isPreparedModelRuntimePluginLifecycleFailure(error) ||
        error instanceof ExpiredPluginRegistryScopeError
      )
    ) {
      throw error;
    }
    signal.throwIfAborted();
    if (isPluginReloadingError(error)) {
      await error.replacement;
      signal.throwIfAborted();
    }
    retiredGrantScopes.add(scope);
    return await runInMcpGrantRequestScope(scope, resolve);
  }
}
