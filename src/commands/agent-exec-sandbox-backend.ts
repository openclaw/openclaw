import { AsyncLocalStorage } from "node:async_hooks";
import { runOwnedAgentCleanup } from "../agents/run-cleanup-timeout.js";
import {
  createOneShotSandboxBackendFactories,
  getSandboxBackendCapabilities,
  requireSandboxBackendFactory,
} from "../agents/sandbox/backend.js";
import type { LocalWorkRetirement } from "../cli/local-state-owner.js";
import { retainOneShotProcessWork } from "../cli/one-shot-exit.js";
import { withStateDirectory } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { maybeThrowOnPluginLoadError } from "../plugins/loader-shared.js";
import { acquirePluginRegistryForInspection } from "../plugins/loader.js";
import { hasRetainedPluginRuntimeCloseError } from "../plugins/runtime-close-error.js";
import { buildPluginRuntimeLoadOptions } from "../plugins/runtime/load-context.js";
import { resolvePluginRuntimeLoadContext } from "../plugins/runtime/load-context.resolve.js";
import {
  getActiveGatewayRootWorkCount,
  waitForGatewayRootWorkIdle,
} from "../process/gateway-work-admission.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";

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
    setRetirement: (retire: LocalWorkRetirement) => void;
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
  const factories = createOneShotSandboxBackendFactories();
  const work = new AsyncWorkScope();
  const runWithBackend = async () => {
    const acquired = await work
      .run(() =>
        acquirePluginRegistryForInspection(
          buildPluginRuntimeLoadOptions(context, {
            onlyPluginIds: [owner.id],
            runtimeSideEffects: true,
            preferBuiltPluginArtifacts: true,
          }),
        ),
      )
      .catch((error: unknown) => {
        factories.clear();
        if (hasRetainedPluginRuntimeCloseError(error)) {
          params.onCleanupError(error);
        }
        throw error;
      });
    params.setRetirement(
      AsyncLocalStorage.bind(async (disposeMcp: () => Promise<void>) => {
        const settle = (step: string, cleanup: () => Promise<void>) =>
          work.run(() =>
            runOwnedAgentCleanup({
              runId: params.sessionId,
              sessionId: params.sessionId,
              oneShotCliRun: true,
              settlement: "required",
              step,
              cleanup,
              log,
            }),
          );
        try {
          if (getActiveGatewayRootWorkCount({ excludeCurrent: true }) > 0) {
            await settle("sandbox background work", () => waitForGatewayRootWorkIdle({}));
          }
          await settle("sandbox session MCP retirement", disposeMcp);
          await settle("sandbox plugin retirement", () =>
            acquired.release().finally(factories.clear),
          );
        } catch (error) {
          factories.clear();
          params.onCleanupError(error);
          if (work.hasPendingWork) {
            retainOneShotProcessWork(() => work.hasPendingWork);
          }
        }
      }),
    );
    maybeThrowOnPluginLoadError(acquired.registry, true);
    params.signal.throwIfAborted();
    requireSandboxBackendFactory(params.backend);
    if (
      params.temporaryState &&
      getSandboxBackendCapabilities(params.backend)?.runtimeLifetime !== "command"
    ) {
      throw new Error(
        `Sandbox backend "${params.backend}" does not declare support for temporary runs. ` +
          `Update the installed "${owner.id}" plugin to a version supporting per-command runtimes. ` +
          `For a backend with persistent resources, run agent exec directly with --state-dir and an existing directory.`,
      );
    }
    return invoke();
  };
  return withStateDirectory(params.stateDir, () => factories.run(runWithBackend));
}
