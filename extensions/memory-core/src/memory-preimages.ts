import {
  readMemoryCoreWorkspaceEntries,
  DREAMING_MEMORY_BACKUP_NAMESPACE,
} from "./memory-state.js";
type ConsolidationBackup = { createdAt: string; content: string; contentHash: string };

export function readMemoryPreimages(workspaceDir: string) {
  return readMemoryCoreWorkspaceEntries<ConsolidationBackup>({
    namespace: DREAMING_MEMORY_BACKUP_NAMESPACE,
    workspaceDir,
  });
}
