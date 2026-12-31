import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { PreparedGatewaySessionLifecycle } from "./session-create-service.types.js";

export function buildResetWorkspaceFields(
  currentEntry: InternalSessionEntry | undefined,
  params: Pick<InternalSessionEntry, "spawnedCwd" | "sessionRoot" | "permissionMode"> & {
    clearSpawnedCwd?: boolean;
  },
  preparedLifecycle?: PreparedGatewaySessionLifecycle,
) {
  return {
    spawnedWorkspaceDir: currentEntry?.spawnedWorkspaceDir,
    spawnedCwd: params.clearSpawnedCwd
      ? undefined
      : (preparedLifecycle?.spawnedCwd ?? params.spawnedCwd ?? currentEntry?.spawnedCwd),
    sessionRoot: params.clearSpawnedCwd
      ? undefined
      : (preparedLifecycle?.sessionRoot ?? params.sessionRoot ?? currentEntry?.sessionRoot),
    permissionMode: params.clearSpawnedCwd
      ? undefined
      : (params.permissionMode ?? currentEntry?.permissionMode),
    sandboxMode: currentEntry?.sandboxMode,
    worktree: params.clearSpawnedCwd
      ? undefined
      : (preparedLifecycle?.worktree ?? currentEntry?.worktree),
    priorWorkspace: params.clearSpawnedCwd ? undefined : currentEntry?.priorWorkspace,
    pastCheckouts: params.clearSpawnedCwd ? undefined : currentEntry?.pastCheckouts,
    repositoryWorkspaceId:
      preparedLifecycle?.repositoryWorkspaceId ?? currentEntry?.repositoryWorkspaceId,
    deviceFolder: currentEntry?.deviceFolder ? { ...currentEntry.deviceFolder } : undefined,
  };
}
