import type { OpenClawConfig } from "../config/types.openclaw.js";

export async function* collectWorkspaceSuggestionNotes(
  workspaceDir: string,
  scope: { cfg: OpenClawConfig; agentId: string },
) {
  const { collectWorkspaceBackupTip, MEMORY_SYSTEM_PROMPT, shouldSuggestMemorySystem } =
    await import("./doctor-workspace.js");
  const backupTip = collectWorkspaceBackupTip(workspaceDir);
  if (backupTip) {
    yield backupTip;
  }
  const { usesWorkspaceMemorySystem } = await import("./doctor-memory-search.js");
  if (
    usesWorkspaceMemorySystem(scope.cfg, scope.agentId) &&
    (await shouldSuggestMemorySystem(workspaceDir))
  ) {
    yield MEMORY_SYSTEM_PROMPT;
  }
}
