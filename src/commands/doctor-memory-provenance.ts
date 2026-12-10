import fs from "node:fs/promises";
import path from "node:path";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { DEFAULT_MEMORY_FILENAME, DEFAULT_USER_FILENAME } from "../agents/workspace.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { HealthFinding } from "../flows/health-checks.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isMemoryOriginEligibleForAutomaticInjection } from "../memory-host-sdk/host/types.js";
import {
  listWorkspaceMemoryProvenanceEnforcingAgents,
  readMemoryArtifactProvenance,
  resolveAgentMemoryProvenanceMode,
} from "../memory/memory-artifact-provenance.js";
import { classifyActiveMemoryWorkspacePaths } from "../plugins/memory-runtime.js";
import { shortenHomePath } from "../utils.js";

const MEMORY_PROVENANCE_CHECK_ID = "core/doctor/memory-provenance";
const DOCS_URL = "https://docs.openclaw.ai/concepts/memory-provenance";
const FIX_HINT =
  "Review the file. It stays excluded while its content is exactly what an untrusted write produced. Save any edit in the Control UI or an editor to restore it; saving identical content does not.";
// Matches the opaque profile ids accepted for personal USER.md bootstrap files.
const PROFILE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

async function isFile(filePath: string): Promise<boolean> {
  return fs.stat(filePath).then(
    (stat) => stat.isFile(),
    () => false,
  );
}

/** Root MEMORY.md/USER.md plus personal users/<profile>/USER.md files present in the workspace. */
async function listCuratedMemoryFiles(workspaceDir: string): Promise<string[]> {
  const profileIds = await fs.readdir(path.join(workspaceDir, "users")).catch(() => []);
  const candidates = [
    DEFAULT_MEMORY_FILENAME,
    DEFAULT_USER_FILENAME,
    ...profileIds
      .filter((id) => PROFILE_ID_PATTERN.test(id))
      .toSorted()
      .map((id) => `users/${id}/${DEFAULT_USER_FILENAME}`),
  ];
  const present = await Promise.all(
    candidates.map(async (relativePath) =>
      (await isFile(path.join(workspaceDir, relativePath))) ? relativePath : undefined,
    ),
  );
  return present.filter((relativePath) => relativePath !== undefined);
}

function finding(filePath: string, message: string, fixHint = FIX_HINT): HealthFinding {
  return {
    checkId: MEMORY_PROVENANCE_CHECK_ID,
    severity: "warning",
    // Normal Doctor output only lists fix-now warnings; this context is silently missing.
    category: "fix-now",
    docsUrl: DOCS_URL,
    message,
    path: filePath,
    fixHint,
  };
}

/** Lists curated memory files that automatic context excludes by provenance. */
export async function collectMemoryProvenanceExclusionFindings(
  cfg: OpenClawConfig,
): Promise<HealthFinding[]> {
  const agentIds = listAgentIds(cfg);
  const findings: HealthFinding[] = [];
  const seenWorkspaces = new Set<string>();
  for (const agentId of agentIds) {
    const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
    if (resolveAgentMemoryProvenanceMode(cfg, agentId) === "off") {
      const enforcing = listWorkspaceMemoryProvenanceEnforcingAgents(cfg, workspaceDir);
      findings.push(
        enforcing.length === 0
          ? finding(
              workspaceDir,
              `Agent "${agentId}": memory provenance is off, so memory written from non-owner or network-tainted turns is trusted and reaches automatic context and dreaming promotion.`,
              'Set memoryProvenance to "enforce" (or remove it) for this agent to turn provenance back on.',
            )
          : finding(
              workspaceDir,
              `Agent "${agentId}": memory provenance is off, but its workspace stays enforced because ${enforcing.map((id) => `"${id}"`).join(", ")} ${enforcing.length === 1 ? "shares it and enforces" : "share it and enforce"} provenance. Untrusted writes there stay untrusted.`,
              'Set memoryProvenance to "off" for every agent on this workspace to turn it off, or remove the setting from this agent.',
            ),
      );
    }
    if (seenWorkspaces.has(workspaceDir)) {
      continue;
    }
    seenWorkspaces.add(workspaceDir);
    const agentPrefix = agentIds.length > 1 ? `Agent "${agentId}": ` : "";
    try {
      const relativePaths = await listCuratedMemoryFiles(workspaceDir);
      if (relativePaths.length === 0) {
        continue;
      }
      // Ask the same classifier as the bootstrap gate so Doctor reports only real exclusions.
      const result = await classifyActiveMemoryWorkspacePaths({
        cfg,
        agentId,
        workspaceDir,
        relativePaths,
      });
      if (result.status !== "classified") {
        continue;
      }
      for (const { relativePath, originClass } of result.classifications) {
        if (isMemoryOriginEligibleForAutomaticInjection(originClass)) {
          continue;
        }
        const provenance = await readMemoryArtifactProvenance({ workspaceDir, relativePath });
        const lastWrite = provenance
          ? ` Last recorded tracked write: ${new Date(provenance.observedAt).toISOString()}${provenance.sessionKey ? `, session ${provenance.sessionKey}` : ""}. The record names only the latest tracked write, not necessarily the write that quarantined the file.`
          : "";
        findings.push(
          finding(
            path.join(workspaceDir, relativePath),
            `${agentPrefix}${relativePath} is excluded from automatic context: its memory provenance is ${originClass}.${lastWrite}`,
          ),
        );
      }
    } catch (error) {
      findings.push(
        finding(
          workspaceDir,
          `${agentPrefix}Memory provenance inspection failed for ${shortenHomePath(workspaceDir)}: ${formatErrorMessage(error)}`,
        ),
      );
    }
  }
  return findings;
}
