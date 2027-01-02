import fs from "node:fs";
import path from "node:path";
import { readBestEffortConfig } from "../config/config.js";
import { findMissingSkillFiles } from "../skills/discovery/missing-files.js";
import { loadVisibleSkills } from "../skills/loading/workspace-skill-loader.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { resolveSkillsWorkspace } from "./skills-cli-gateway.js";

export async function lintAgentSkills(agentId?: string, directory?: string) {
  if (directory === "") {
    throwExpectedCliError(
      "Project directory must not be empty. Pass a directory or omit it to check the agent workspace.",
    );
  }
  if (agentId !== undefined && !agentId.trim()) {
    throwExpectedCliError("--agent must not be blank");
  }
  return withArtifactPreservingStateReads(async () => {
    const config = await readBestEffortConfig({ observe: false, pluginValidation: "core-only" });
    const workspace = await resolveSkillsWorkspace({ config, agentId, useSystemAgent: true });
    const project = path.resolve(directory ?? workspace.workspaceDir);
    if (directory && !fs.statSync(project, { throwIfNoEntry: false })?.isDirectory()) {
      throwExpectedCliError(
        `Cannot find the execution workspace directory: ${JSON.stringify(project)}`,
      );
    }
    const entries = loadVisibleSkills(workspace.workspaceDir, {
      config,
      agentId: workspace.agentId,
      executionWorkspaceDir: project,
    });
    const findings = findMissingSkillFiles(
      entries.map(({ skill }) => skill),
      [project, workspace.workspaceDir],
    );
    return { skills: entries.length, findings };
  });
}
