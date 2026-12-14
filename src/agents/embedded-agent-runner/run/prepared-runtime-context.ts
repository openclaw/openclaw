import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import { isCurrentPluginMetadataSnapshotRuntimeGeneration } from "../../../plugins/current-plugin-metadata-snapshot.js";
import { loadPluginMetadataSnapshot } from "../../../plugins/plugin-metadata-snapshot.js";
import type { PluginMetadataSnapshot } from "../../../plugins/plugin-metadata-snapshot.types.js";
import { copyPreparedModelRuntimeAuthBindings } from "../../prepared-model-runtime-auth.js";
import { getPreparedModelRuntimeBorrowedSnapshot } from "../../prepared-model-runtime-generation-scope.js";
import { capturePreparedModelRuntimeCatalog } from "../../prepared-model-runtime.capture.js";
import {
  preparedModelRuntimeConfigsMatch,
  type PreparedModelRuntimeSnapshot,
} from "../../prepared-model-runtime.js";
import { prepareAgentPromptProjects } from "../../prompt-projects.js";
import {
  resolveCanonicalRunRuntimeWorkspace,
  resolveRootedRunRuntimeWorkspace,
  resolveRunWorkspaceDir,
  type ResolveRunWorkspaceResult,
} from "../../workspace-run.js";
import type { RunEmbeddedAgentParamsWithSessionFile } from "./internal-params.js";

type PreparedRuntimeWorkspaceParams = Parameters<typeof resolveRootedRunRuntimeWorkspace>[0] & {
  isCanonicalWorkspace: boolean;
};

export function resolveSharedPluginRuntimeWorkspace(
  params: PreparedRuntimeWorkspaceParams,
  pluginMetadataSnapshot: () => PluginMetadataSnapshot,
): ResolveRunWorkspaceResult | undefined {
  const rooted = resolveRootedRunRuntimeWorkspace(params);
  if (rooted || params.isCanonicalWorkspace) {
    return rooted;
  }
  return isCurrentPluginMetadataSnapshotRuntimeGeneration(pluginMetadataSnapshot())
    ? resolveCanonicalRunRuntimeWorkspace(params)
    : undefined;
}

export function resolvePreparedRuntimeWorkspaces(params: RunEmbeddedAgentParamsWithSessionFile) {
  const requestedWorkspaceResolution = resolveRunWorkspaceDir(params);
  const workspaceParams = {
    ...params,
    workspaceDir: requestedWorkspaceResolution.workspaceDir,
    isCanonicalWorkspace: requestedWorkspaceResolution.isCanonicalWorkspace,
  };
  const borrowed = params.pluginGeneration
    ? getPreparedModelRuntimeBorrowedSnapshot(params.pluginGeneration)
    : undefined;
  const borrowedWorkspace =
    params.preparedModelRuntimeMode !== "isolated-read-only" &&
    borrowed?.workspaceDir &&
    params.config !== undefined &&
    preparedModelRuntimeConfigsMatch(borrowed.config, params.config) &&
    borrowed.agentId === requestedWorkspaceResolution.agentId &&
    borrowed.agentDir === params.agentDir
      ? resolveRunWorkspaceDir({ ...params, workspaceDir: borrowed.workspaceDir })
      : undefined;
  const sharedRuntimeWorkspace =
    borrowedWorkspace ??
    (params.pluginGeneration
      ? resolveRootedRunRuntimeWorkspace(workspaceParams)
      : resolveSharedPluginRuntimeWorkspace(workspaceParams, () =>
          loadPluginMetadataSnapshot({
            config: params.config ?? {},
            workspaceDir: requestedWorkspaceResolution.workspaceDir,
            env: process.env,
          }),
        ));
  return {
    requestedWorkspaceResolution,
    runtimeWorkspaceResolution: sharedRuntimeWorkspace ?? requestedWorkspaceResolution,
    preserveExecutionWorkspace: sharedRuntimeWorkspace !== undefined,
  };
}

export async function initializeReadOnlyRunModelCatalog(
  run: RunEmbeddedAgentParamsWithSessionFile,
  snapshot: PreparedModelRuntimeSnapshot,
  model: { provider: string; modelId: string },
  signal: AbortSignal,
): Promise<PreparedModelRuntimeSnapshot> {
  if (
    run.preparedModelRuntimeMode !== "isolated-read-only" ||
    !run.refreshModelCatalog ||
    !snapshot.loadFullModelCatalog ||
    snapshot.findConfiguredRuntimeModel(model.provider, model.modelId)
  ) {
    return snapshot;
  }
  await racePromiseWithAbortSignal(
    snapshot.loadFullModelCatalog({ providerIds: [model.provider], refresh: true, wait: true }),
    signal,
  );
  signal.throwIfAborted();
  return capturePreparedModelRuntimeCatalog(snapshot, snapshot);
}

export async function prepareRunModelRuntimeProjects(
  run: RunEmbeddedAgentParamsWithSessionFile,
  snapshot: PreparedModelRuntimeSnapshot,
) {
  const projects = await prepareAgentPromptProjects(run);
  const prepared = Object.freeze({ ...snapshot, ...projects });
  copyPreparedModelRuntimeAuthBindings(snapshot, prepared);
  return prepared;
}

export function bindRunToPreparedModelRuntime(params: {
  runParams: RunEmbeddedAgentParamsWithSessionFile;
  requestedWorkspaceResolution: ResolveRunWorkspaceResult;
  preserveExecutionWorkspace?: boolean;
  preparedModelRuntime: PreparedModelRuntimeSnapshot;
}): {
  runParams: RunEmbeddedAgentParamsWithSessionFile;
  workspaceResolution: ResolveRunWorkspaceResult;
} {
  const preparedAgentId =
    params.preparedModelRuntime.agentId ?? params.requestedWorkspaceResolution.agentId;
  const workspaceResolution = {
    ...params.requestedWorkspaceResolution,
    agentId: preparedAgentId,
    workspaceDir: params.preserveExecutionWorkspace
      ? params.requestedWorkspaceResolution.workspaceDir
      : (params.preparedModelRuntime.workspaceDir ??
        params.requestedWorkspaceResolution.workspaceDir),
  };
  return {
    runParams: {
      ...params.runParams,
      agentId: preparedAgentId,
      agentDir: params.preparedModelRuntime.agentDir,
      config: params.preparedModelRuntime.config,
      workspaceDir: workspaceResolution.workspaceDir,
    },
    workspaceResolution,
  };
}
