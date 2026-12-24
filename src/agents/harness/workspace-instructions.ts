import path from "node:path";
import type { EmbeddedContextFile } from "../embedded-agent-helpers/context-file.js";
import { SHARED_AGENTS_CONTEXT_INSTRUCTIONS } from "../system-prompt-context-files.js";

export function buildAgentWorkspaceInstructionSnapshot(
  contextFiles: readonly EmbeddedContextFile[],
  workspaceDir: string,
): { files: EmbeddedContextFile[]; instructions: string } {
  return renderAgentWorkspaceInstructionSnapshot(
    selectAgentWorkspaceInstructionFiles(contextFiles, workspaceDir),
  );
}

export function renderAgentWorkspaceInstructionSnapshot(
  selectedFiles: readonly EmbeddedContextFile[],
): { files: EmbeddedContextFile[]; instructions: string } {
  const files = selectedFiles.filter(
    (file) =>
      !file.content.trimStart().startsWith("[MISSING] Expected at:") &&
      file.content.trim().length > 0,
  );
  if (files.length === 0) {
    return { files, instructions: "" };
  }
  const lines = [
    "## OpenClaw Agent Workspace Instructions",
    "",
    "OpenClaw loaded this bounded snapshot from the configured agent workspace.",
    ...(files.some((file) => file.sharedAgents) ? [SHARED_AGENTS_CONTEXT_INSTRUCTIONS] : []),
    "",
  ];
  for (const file of files) {
    lines.push(`### ${file.path}`, "", file.content, "");
  }
  return { files, instructions: lines.join("\n").trim() };
}

export function selectAgentWorkspaceInstructionFiles<
  T extends { path: string; sharedAgents?: true },
>(files: readonly T[], workspaceDir: string): T[] {
  const instructionsPath = path.join(path.resolve(workspaceDir), "AGENTS.md");
  return files.filter((file) => file.sharedAgents || path.resolve(file.path) === instructionsPath);
}
