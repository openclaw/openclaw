import {
  getSandboxBackendCapabilities,
  requireSandboxBackendFactory,
  withOneShotSandboxBackendFactories,
} from "../agents/sandbox/backend.js";
import { waitForLocalBackgroundWork } from "../cli/local-state-owner.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { throwCollectedErrors } from "../infra/error-graph-internal.js";
import { runPluginHostLifecycleCleanup } from "../plugins/host-hook-cleanup.js";
import { createInstalledPluginIndexScopeLookup } from "../plugins/installed-plugin-index-scope-lookup.js";
import { acquirePluginRegistryForInspection } from "../plugins/loader.js";
import { hasRetainedPluginRuntimeCloseError } from "../plugins/runtime-close-error.js";
import { buildPluginRuntimeLoadOptions } from "../plugins/runtime/load-context.js";
import { resolvePluginRuntimeLoadContext } from "../plugins/runtime/load-context.resolve.js";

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
  const context = resolvePluginRuntimeLoadContext({
    config: params.config,
    workspaceDir: params.workspaceDir,
  });
  const metadata = context.metadataSnapshot;
  const pluginId = metadata
    ? createInstalledPluginIndexScopeLookup(metadata.index).normalizePluginId(params.backend)
    : params.backend;
  const owner = metadata?.byPluginId.get(pluginId);
  if (!owner || owner.origin === "workspace") {
    throw new Error(
      `Sandbox backend "${params.backend}" requires an installed operator plugin with the same ID.`,
    );
  }
  return withOneShotSandboxBackendFactories(async () => {
    const acquired = await acquirePluginRegistryForInspection(
      buildPluginRuntimeLoadOptions(context, {
        onlyPluginIds: [pluginId],
        runtimeSideEffects: true,
        preferBuiltPluginArtifacts: true,
        throwOnLoadError: true,
      }),
    ).catch((error: unknown) => {
      if (hasRetainedPluginRuntimeCloseError(error)) {
        params.onCleanupError(error);
      }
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
      requireSandboxBackendFactory(params.backend);
      if (
        params.temporaryState &&
        getSandboxBackendCapabilities(params.backend)?.runtimeLifetime !== "command"
      ) {
        throw new Error(
          `Sandbox backend "${params.backend}" requires persistent runtime state. Pass --state-dir with an existing directory.`,
        );
      }
      lifetime.defer(() => waitForLocalBackgroundWork(params.signal));
      return await invoke();
    } finally {
      await lifetime.disposeAsync().catch(params.onCleanupError);
    }
  });
}
