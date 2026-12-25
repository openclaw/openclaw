import { IDLE_GC_MS } from "../../agents/worktrees/retention.js";
import { DEVICE_FOLDER_MANIFEST_REF } from "../../worker/device-folder.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./device-provider-identity.js";
import type { WorkerEnvironmentRecord } from "./environment-record.js";
import type { WorkerSessionPlacementRecord } from "./placement-record.js";
import type { WorkerSessionPlacementStore } from "./placement-store.js";
import { isExactAttachedEnvironment, isWorkerEnvironmentAttachedTo } from "./placement-target.js";
import type { WorkerWorkspacePendingResult } from "./placement-workspace-result.types.js";

const UNSAVED_WORKSPACE_RETENTION_DAYS = IDLE_GC_MS / (24 * 60 * 60 * 1_000);
const UNSAVED_WORKSPACE_PREFIX = "Kept unsaved files of a stopped chat";

export type UnsavedWorkerWorkspace = { directory: string; stopped: boolean };
type AttachedPlacement = Extract<WorkerSessionPlacementRecord, { state: "active" | "draining" }>;

export function formatUnsavedWorkerWorkspace(
  error: string,
  { directory, stopped }: UnsavedWorkerWorkspace,
): string {
  const until = stopped ? `for ${UNSAVED_WORKSPACE_RETENTION_DAYS} days` : "until a save works";
  return `OpenClaw couldn’t save this chat’s latest files. They stay on the device in ${directory} ${until}. Reason: ${error}`;
}

export function describeKeptUnsavedWorkspace(directory: string): string {
  return `${UNSAVED_WORKSPACE_PREFIX} for ${UNSAVED_WORKSPACE_RETENTION_DAYS} days in ${directory}`;
}

function hasKeptUnsavedWorkspace(record: WorkerEnvironmentRecord | undefined): boolean {
  return Boolean(
    record?.state === "attached" &&
    record.destroyRequestedAtMs !== null &&
    record.lastError?.startsWith(UNSAVED_WORKSPACE_PREFIX),
  );
}

export function isUnsavedWorkspaceRetentionOpen(
  record: WorkerEnvironmentRecord,
  nowMs: number,
): boolean {
  return (
    hasKeptUnsavedWorkspace(record) &&
    record.destroyRequestedAtMs !== null &&
    nowMs - record.destroyRequestedAtMs < IDLE_GC_MS
  );
}

export function isPairedDeviceEnvironment(
  environment: WorkerEnvironmentRecord | undefined,
): environment is WorkerEnvironmentRecord {
  return Boolean(
    environment?.providerId === DEVICE_WORKER_PROVIDER_ID &&
    environment.nodeDeviceId &&
    environment.sharedHost !== false,
  );
}

export function holdsUnsavedDeviceWorkspace(
  environment: WorkerEnvironmentRecord | undefined,
  placement: AttachedPlacement,
  pending?: WorkerWorkspacePendingResult,
): boolean {
  return (
    placement.workspaceBaseManifestRef !== DEVICE_FOLDER_MANIFEST_REF &&
    (!pending ||
      (pending.workspaceAcceptedAtMs === null &&
        pending.stagedResultRef === null &&
        !pending.repositoryDiskAuthority)) &&
    isPairedDeviceEnvironment(environment) &&
    isExactAttachedEnvironment(environment, placement)
  );
}

export async function hasAppliedWorkspaceSave(
  placements: Pick<WorkerSessionPlacementStore, "loadWorkspaceReconciliation">,
  pending: WorkerWorkspacePendingResult,
): Promise<boolean> {
  return Boolean((await placements.loadWorkspaceReconciliation(pending))?.appliedManifestRef);
}

export function isKeptPlacementWorkspace(
  environment: WorkerEnvironmentRecord | undefined,
  placement: Pick<WorkerSessionPlacementRecord, "sessionId" | "activeOwnerEpoch">,
): boolean {
  return (
    hasKeptUnsavedWorkspace(environment) && isWorkerEnvironmentAttachedTo(environment, placement)
  );
}
