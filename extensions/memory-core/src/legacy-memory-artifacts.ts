import {
  DREAMING_MEMORY_BACKUP_NAMESPACE,
  readMemoryCoreWorkspaceEntries,
} from "./memory-core-state.js";

// Forget can still find prior promotion preimages and diary entries without running Dreaming.
export const DREAMS_FILENAMES = ["DREAMS.md", "dreams.md"] as const;

type ConsolidationBackup = {
  createdAt: string;
  content: string;
  contentHash: string;
};

export function readMemoryPreimages(workspaceDir: string) {
  return readMemoryCoreWorkspaceEntries<ConsolidationBackup>({
    namespace: DREAMING_MEMORY_BACKUP_NAMESPACE,
    workspaceDir,
  });
}
