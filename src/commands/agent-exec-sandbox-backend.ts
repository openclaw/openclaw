import {
  requireSandboxBackendFactory,
  withOneShotSandboxBackendFactories,
} from "../agents/sandbox/backend.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { throwCollectedErrors } from "../infra/error-graph-internal.js";
import { runPluginHostLifecycleCleanup } from "../plugins/host-hook-cleanup.js";
import { acquirePluginRegistryForInspection } from "../plugins/loader.js";
import { buildPluginRuntimeLoadOptions } from "../plugins/runtime/load-context.js";
import { resolvePluginRuntimeLoadContext } from "../plugins/runtime/load-context.resolve.js";

export async function withAgentExecSandboxBackend<T>(
  params: { config: OpenClawConfig; workspaceDir: string; backend: string },
  invoke: () => Promise<T>,
): Promise<T> {
  const id = params.backend.toLowerCase();
  const context = resolvePluginRuntimeLoadContext({ ...params, onlyPluginIds: [id] });
  const owner = context.manifestRegistry?.plugins.find((plugin) => plugin.id === id);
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
    );
    await using lifetime = new AsyncDisposableStack();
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
    requireSandboxBackendFactory(id);
    return await invoke();
  });
}
