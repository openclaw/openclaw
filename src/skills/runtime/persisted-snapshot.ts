import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SkillSnapshot } from "../types.js";
import { getRemoteSkillEligibility } from "./remote.js";
import { resolveReusableWorkspaceSkillSnapshot } from "./session-snapshot.js";
import { resolveSkillSnapshotExecutionFileHost } from "./skill-snapshot-provenance.js";

/**
 * Persistence intentionally drops runtime catalogs. Restore them from the stored snapshot's
 * own roots, filter and eligibility; snapshots that still carry them are returned unchanged.
 */
export async function hydratePersistedSkillsSnapshot(params: {
  snapshot: SkillSnapshot | undefined;
  /** Agent workspace for a snapshot stored without its skill roots. */
  workspaceDir: string;
  config: OpenClawConfig;
  agentId: string;
  assertCurrent?: () => void;
}): Promise<SkillSnapshot | undefined> {
  const persistedSnapshot = params.snapshot;
  if (
    !persistedSnapshot ||
    persistedSnapshot.resolvedSkills !== undefined ||
    !(
      persistedSnapshot.prompt.trim() ||
      persistedSnapshot.discoverySkills?.length ||
      persistedSnapshot.librarySelections?.length
    )
  ) {
    return persistedSnapshot;
  }
  const skillRoots = persistedSnapshot.skillRoots;
  const { snapshot } = await resolveReusableWorkspaceSkillSnapshot({
    workspaceDir: skillRoots?.agentWorkspaceDir ?? params.workspaceDir,
    executionWorkspaceDir: skillRoots?.executionWorkspaceDir,
    executionWorkspaceFileHost: resolveSkillSnapshotExecutionFileHost(persistedSnapshot),
    config: params.config,
    agentId: params.agentId,
    existingSnapshot: persistedSnapshot,
    skillFilter: persistedSnapshot.skillFilter,
    skillOverrides: persistedSnapshot.skillOverrides,
    resolveEligibility: () => ({
      nodeSkills: persistedSnapshot.nodeSkillsEligibility,
      remote: getRemoteSkillEligibility({
        advertiseExecNode: persistedSnapshot.nodeSkillsEligibility?.canExec === true,
      }),
    }),
    watch: false,
    assertCurrent: params.assertCurrent,
  });
  return snapshot;
}
