import {
  getSandboxBackendCapabilities,
  requireSandboxBackendFactory,
  withOneShotSandboxBackendFactories,
} from "../agents/sandbox/backend.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { throwCollectedErrors } from "../infra/error-graph-internal.js";
import { runPluginHostLifecycleCleanup } from "../plugins/host-hook-cleanup.js";
import { acquirePluginRegistryForInspection } from "../plugins/loader.js";
import { hasRetainedPluginRuntimeCloseError } from "../plugins/runtime-close-error.js";
import { buildPluginRuntimeLoadOptions } from "../plugins/runtime/load-context.js";
import { resolvePluginRuntimeLoadContext } from "../plugins/runtime/load-context.resolve.js";
import { waitForGatewayRootWorkIdle } from "../process/gateway-work-admission.js";

export async function withAgentExecSandboxBackend<T>(
  params: {
    config: OpenClawConfig;
    workspaceDir: string;
    backend: string;
    temporaryState: boolean;
    signal: AbortSignal;
    onCleanupError: (error: unknown) => void;
  },
  invoke: () => Promise<T>,
): Promise<T> {
  params.signal.throwIfAborted();
  const id = params.backend.toLowerCase();
  const context = resolvePluginRuntimeLoadContext({
    config: params.config,
    workspaceDir: params.workspaceDir,
    onlyPluginIds: [id],
  });
  const owner = context.metadataSnapshot?.byPluginId.get(id);
  if (!owner || owner.origin === "workspace") {
    throw new Error(`Sandbox backend "${id}" requires its installed operator plugin.`);
  }
  return withOneShotSandboxBackendFactories(async () => {
    const acquired = await acquirePluginRegistryForInspection(
      buildPluginRuntimeLoadOptions(context, {
        onlyPluginIds: [id],
        runtimeSideEffects: true,
        preferBuiltPluginArtifacts: true,
        throwOnLoadError: true,
      }),
    ).catch((error: unknown) => {
      if (hasRetainedPluginRuntimeCloseError(error)) params.onCleanupError(error);
      throw error;
    });
    const lifetime = new AsyncDisposableStack();
    lifetime.defer(acquired.release);
    lifetime.defer(async () => {
      const result = await runPluginHostLifecycleCleanup({
        registry: acquired.registry,
        reason: "disable",
      });
      throwCollectedErrors(
        result.failures.map((failure) => failure.error),
        "Sandbox backend cleanup failed",
      );
    });
    try {
      params.signal.throwIfAborted();
      requireSandboxBackendFactory(id);
      if (
        params.temporaryState &&
        getSandboxBackendCapabilities(id)?.runtimeLifetime !== "command"
      ) {
        throw new Error(
          `Sandbox backend "${id}" requires persistent runtime state. Pass --state-dir with an existing directory.`,
        );
      }
      lifetime.defer(() => waitForGatewayRootWorkIdle({ signal: params.signal }));
      return await invoke();
    } finally {
      await lifetime.disposeAsync().catch(params.onCleanupError);
    }
  });
}
