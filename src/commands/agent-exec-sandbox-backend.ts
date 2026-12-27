import { runOwnedAgentCleanup } from "../agents/run-cleanup-timeout.js";
import {
  getSandboxBackendCapabilities,
  requireSandboxBackendFactory,
  withOneShotSandboxBackendFactories,
} from "../agents/sandbox/backend.js";
import { waitForLocalBackgroundWork } from "../cli/local-state-owner.js";
import { withStateDirectory } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { throwCollectedErrors } from "../infra/error-graph-internal.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { PluginHostCleanupTimeoutError } from "../plugins/host-hook-cleanup-timeout.js";
import { runPluginHostLifecycleCleanup } from "../plugins/host-hook-cleanup.js";
import { acquirePluginRegistryForInspection } from "../plugins/loader.js";
import { hasRetainedPluginRuntimeCloseError } from "../plugins/runtime-close-error.js";
import { buildPluginRuntimeLoadOptions } from "../plugins/runtime/load-context.js";
import { resolvePluginRuntimeLoadContext } from "../plugins/runtime/load-context.resolve.js";
import {
  getActiveGatewayRootWorkCount,
  waitForGatewayRootWorkIdle,
} from "../process/gateway-work-admission.js";

const log = createSubsystemLogger("agent/exec");

export async function withAgentExecSandboxBackend<T>(
  params: {
    config: OpenClawConfig;
    workspaceDir: string;
    backend: string;
    stateDir: string;
    sessionId: string;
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
    onlyPluginIds: [params.backend],
  });
  const owner = context.metadataSnapshot?.byPluginId.get(params.backend);
  if (!owner || owner.origin === "workspace") {
    throw new Error(
      `Sandbox backend "${params.backend}" requires an installed operator plugin with the exact same manifest ID.`,
    );
  }
  return withOneShotSandboxBackendFactories(async () => {
    const acquired = await acquirePluginRegistryForInspection(
      buildPluginRuntimeLoadOptions(context, {
        onlyPluginIds: [owner.id],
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
    let settled = true;
    const lifetime = new AsyncDisposableStack();
    lifetime.defer(() => (settled ? acquired.release() : undefined));
    lifetime.defer(async () => {
      const result = await runPluginHostLifecycleCleanup({
        registry: acquired.registry,
        reason: "disable",
      });
      const failures = result.failures.map((failure) => failure.error);
      settled = !failures.some((error) => error instanceof PluginHostCleanupTimeoutError);
      throwCollectedErrors(failures, "Sandbox backend cleanup failed");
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
      try {
        return await invoke();
      } finally {
        await waitForLocalBackgroundWork(params.signal).catch(params.onCleanupError);
        if (params.signal.aborted && getActiveGatewayRootWorkCount({ excludeCurrent: true }) > 0) {
          await runOwnedAgentCleanup({
            runId: params.sessionId,
            sessionId: params.sessionId,
            oneShotCliRun: true,
            settlement: "required",
            step: "sandbox background work",
            cleanup: () => waitForGatewayRootWorkIdle({}),
            log,
          }).catch((error: unknown) => {
            settled = false;
            params.onCleanupError(error);
          });
        }
      }
    } finally {
      if (settled) {
        await withStateDirectory(params.stateDir, () => lifetime.disposeAsync()).catch(
          params.onCleanupError,
        );
      }
    }
  });
}
