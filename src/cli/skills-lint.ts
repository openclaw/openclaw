import fs from "node:fs";
import path from "node:path";
import { findFenceSpanAt, parseFenceSpans } from "../../packages/markdown-core/src/fences.js";
import { readBestEffortConfig } from "../config/config.js";
import { normalizeOpenClawVersionBase } from "../config/version.js";
import { findMissingSkillFiles } from "../skills/discovery/missing-files.js";
import { loadVisibleSkills } from "../skills/loading/workspace-skill-loader.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { VERSION } from "../version.js";
import { resolveSkillsWorkspace } from "./skills-cli-gateway.js";

export async function lintAgentSkills(agentId?: string, directory?: string) {
  return withArtifactPreservingStateReads(async () => {
    const config = await readBestEffortConfig({ observe: false, pluginValidation: "core-only" });
    const workspace = await resolveSkillsWorkspace({ config, agentId, useSystemAgent: true });
    const project = path.resolve(directory ?? workspace.workspaceDir);
    if (directory && !fs.statSync(project, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Cannot find the execution workspace directory: ${project}`);
    }
    const entries = loadVisibleSkills(workspace.workspaceDir, {
      config,
      agentId: workspace.agentId,
      executionWorkspaceDir: project,
    });
    const current = normalizeOpenClawVersionBase(VERSION);
    const versionHints: {
      skill: string;
      file: string;
      line: number;
      stated: string;
      current: string;
    }[] = [];
    const findings = findMissingSkillFiles(
      entries.map(({ skill }) => skill),
      [project, workspace.workspaceDir],
      "lint",
      (skill, content) => {
        if (!current || current === "0.0.0") {
          return;
        }
        const claims =
          /\b(?:installed|running) OpenClaw v?(20\d{2}\.\d{1,2}\.\d{1,2})\b(?!\.\d)/giu;
        let fences: ReturnType<typeof parseFenceSpans> | undefined;
        for (const match of content.matchAll(claims)) {
          const stated = normalizeOpenClawVersionBase(match[1]);
          if (!stated || stated === current) {
            continue;
          }
          fences ??= parseFenceSpans(content);
          if (!findFenceSpanAt(fences, match.index)) {
            const line = content.slice(0, match.index).split(/\r\n?|\n/u).length;
            versionHints.push({ skill: skill.name, file: skill.filePath, line, stated, current });
            break;
          }
        }
      },
    );
    return { skills: entries.length, findings, ...(versionHints.length ? { versionHints } : {}) };
  });
}
