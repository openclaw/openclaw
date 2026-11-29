/** Local Skill discovery evidence. This is deliberately not publication authority. */
import fs from "node:fs";
import path from "node:path";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { mergeSkillRecords, type SkillCollision } from "./skill-precedence.js";
import { resolveSkillDiscoveryLimits } from "./skill-root-discovery.js";
import {
  loadWorkspaceSkillSourceEntries,
  type SkillRootReadObservation,
} from "./skill-root-loader.js";
import {
  resolveWorkspaceSkillSourcePlan,
  type WorkspaceSkillSourcePlanOptions,
} from "./workspace-skill-sources.js";

type Selection = {
  name: string;
  source: string;
  filePath: string;
  /** Hash of the UTF-8 instruction text admitted by the loader, not a fresh file read. */
  loadedContentHash: string | null;
};

function selection(entry: {
  skill: { name: string; source: string; filePath: string; contentHash?: string };
}): Selection {
  return {
    name: entry.skill.name,
    source: entry.skill.source,
    filePath: entry.skill.filePath,
    loadedContentHash: entry.skill.contentHash ?? null,
  };
}

/**
 * Observe the same local root reads used by the loader, including rejected
 * candidates and the exact winner of local name precedence. No second read is
 * used to invent a selected identity. Remote workspace, Library, node and
 * execution tiers are outside this receipt and must be attested separately.
 */
export function captureLocalSkillDiscoveryReceipt(
  workspaceDir: string,
  opts: WorkspaceSkillSourcePlanOptions & { config?: OpenClawConfig } = {},
) {
  const plan = resolveWorkspaceSkillSourcePlan(workspaceDir, opts);
  const roots: Array<{
    dir: string;
    source: string;
    tier: string;
    order: number;
    present: boolean;
    entries: Selection[];
    diagnostics: SkillRootReadObservation["diagnostics"];
  }> = [];
  const entries = loadWorkspaceSkillSourceEntries(plan, opts.config, undefined, (observation) => {
    const { root, diagnostics } = observation;
    roots.push({
      dir: path.resolve(root.dir),
      source: root.source,
      tier: root.tier,
      order: roots.length,
      present: fs.existsSync(root.dir),
      entries: observation.entries.map(selection),
      diagnostics,
    });
  });
  const collisions: SkillCollision[] = [];
  const winners = mergeSkillRecords(entries, JSON.stringify(plan), collisions);
  const limits = resolveSkillDiscoveryLimits(opts.config);
  const rootManifestSha256 = `sha256:${sha256Hex(
    JSON.stringify({
      roots: plan.roots,
      pluginSkillsDir: plan.pluginSkillsDir,
      pluginSkillRoots: plan.pluginSkillRoots,
      allowSymlinkTargets: plan.allowSymlinkTargets,
      limits,
    }),
  )}`;
  return {
    schemaVersion: 1,
    kind: "local_skill_discovery_diagnostic" as const,
    workspaceDir: path.resolve(workspaceDir),
    rootManifestSha256,
    limits,
    roots,
    selectedLocalSources: winners.map(selection),
    collisions: collisions.map(({ winner, loser }) => ({
      name: winner.name,
      winnerPath: winner.filePath,
      loserPath: loser.filePath,
    })),
    // A local read cannot prove remote discovery, all-writer generation, or
    // that files/config were unchanged across the scan (including A -> B -> A).
    sourceScopeComplete: false,
    generationFenced: false,
    publicationAuthorized: false,
    limitations: [
      "Local source observation is not the running Gateway's config generation.",
      "Remote workspace, Library, node, execution, and generated plugin diagnostics are not attested.",
      "No monotonic revision spans all Skill, plugin, and config writers.",
    ],
  };
}
