import { DEVICE_FOLDER_MANIFEST_REF } from "../../worker/device-folder.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./device-provider-identity.js";
import type { WorkerEnvironmentRecord } from "./environment-record.js";
import type { WorkerSessionPlacementRecord } from "./placement-record.js";
import type { WorkerSessionPlacementStore } from "./placement-store.js";
import { isExactAttachedEnvironment } from "./placement-target.js";
import type { WorkerWorkspacePendingResult } from "./placement-workspace-result.types.js";

export type UnsavedWorkerWorkspace = {
  directory: string;
  chat: "running" | "waiting" | "stopped";
};
type AttachedPlacement = Extract<WorkerSessionPlacementRecord, { state: "active" | "draining" }>;

const DEVICE_READ_ERROR =
  /^workspace-transfer-failed: operation=upload stage=capture: (.*) \| (EACCES|EPERM|OVERSIZED_WORKSPACE_FILE)$/u;

function describeSaveError(error: string, directory: string): string {
  const [, detail, code] = DEVICE_READ_ERROR.exec(error) ?? [];
  if (!detail || code === "OVERSIZED_WORKSPACE_FILE") {
    return detail ?? error;
  }
  const file = /, \w+ '(.+)'$/u.exec(detail)?.[1];
  if (!file) {
    return error;
  }
  const name = file.startsWith(`${directory}/`) ? file.slice(directory.length + 1) : file;
  return `OpenClaw can’t read ${name} on the device.`;
}

export function formatUnsavedWorkerWorkspace(
  error: string,
  { directory, chat }: UnsavedWorkerWorkspace,
): string {
  const cause = describeSaveError(error, directory);
  const reason = `Reason: ${cause}${/[.!?]$/u.test(cause) ? "" : "."}`;
  if (chat === "stopped") {
    return `OpenClaw couldn’t save this chat’s latest files, so they were discarded when the chat stopped. ${reason}`;
  }
  if (chat === "waiting") {
    return `This chat is waiting until its latest files are saved. ${reason} OpenClaw will try again. To stop waiting, choose “Stop session on device”. The unsaved files are then discarded. Folder on the device: ${directory}`;
  }
  return `OpenClaw couldn’t save this chat’s latest files. ${reason} Fix the cause, then send a message to save them. Until then, they stay on the device. Folder on the device: ${directory}`;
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
