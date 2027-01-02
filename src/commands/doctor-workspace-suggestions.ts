import type { OpenClawConfig } from "../config/types.openclaw.js";

export async function* collectWorkspaceSuggestionNotes(
  workspaceDir: string,
  scope: { cfg: OpenClawConfig; agentId: string; env?: NodeJS.ProcessEnv },
) {
  const { collectWorkspaceBackupTip, MEMORY_SYSTEM_PROMPT, shouldSuggestMemorySystem } =
    await import("./doctor-workspace.js");
  const backupTip = collectWorkspaceBackupTip(workspaceDir);
  if (backupTip) {
    yield backupTip;
  }
  if (await shouldSuggestMemorySystem(workspaceDir)) {
    const { usesWorkspaceMemorySystem } = await import("./doctor-memory-search.js");
    if (usesWorkspaceMemorySystem(scope.cfg, scope.agentId, workspaceDir, scope.env)) {
      yield MEMORY_SYSTEM_PROMPT;
    }
  }
}
