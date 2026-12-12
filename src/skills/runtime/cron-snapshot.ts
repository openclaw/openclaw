import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import type { SkillSnapshot } from "../types.js";

const skillsSnapshotRuntimeLoader = createLazyImportLoader(
  () => import("./cron-snapshot.runtime.js"),
);

export async function resolveCronSkillsSnapshot(params: {
  workspaceDir: string;
  executionWorkspaceDir?: string;
  executionWorkspaceFileHost?: "gateway";
  config: OpenClawConfig;
  agentId: string;
  existingSnapshot?: SkillSnapshot;
  librarySelections?: SkillSnapshot["librarySelections"];
  isFastTestEnv: boolean;
  isExternalHook?: boolean;
}): Promise<SkillSnapshot> {
  if (params.isFastTestEnv) {
    // Fast unit-test mode skips filesystem scans and snapshot refresh writes.
    return params.existingSnapshot ?? { prompt: "", skills: [] };
  }

  const runtime = await skillsSnapshotRuntimeLoader.load();
  const skillFilter = runtime.resolveEffectiveAgentSkillFilter(params.config, params.agentId);
  const nodeSkills = await runtime.resolveNodeExecEligibilityAsync({
    cfg: params.config,
    agentId: params.agentId,
  });
  return (
    await runtime.resolveReusableWorkspaceSkillSnapshot({
      workspaceDir: params.workspaceDir,
      executionWorkspaceDir: params.executionWorkspaceDir,
      executionWorkspaceFileHost: params.executionWorkspaceFileHost,
      config: params.config,
      agentId: params.agentId,
      existingSnapshot: params.existingSnapshot,
      librarySelections: params.librarySelections,
      skillFilter,
      resolveEligibility: () => ({
        nodeSkills,
        remote: runtime.getRemoteSkillEligibility({
          advertiseExecNode: nodeSkills.canExec,
        }),
      }),
      watch: false,
      hydrateExisting: params.isExternalHook === true,
    })
  ).snapshot;
}
