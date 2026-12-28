import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  captureSkillLibraryPreparation,
  prepareSkillLibrarySelection,
} from "../library/selection.js";
import { resolveSkillRuntimeConfig } from "../loading/runtime-config.js";
import { prepareWorkspaceSkills } from "../loading/workspace-skill-loader.js";
import { normalizeWorkspaceSkillRoots } from "../loading/workspace-skill-roots.js";
import {
  WORKSPACE_SKILLS_PROMPT_FORMAT_VERSION,
  type SkillEligibilityContext,
  type SkillEntry,
  type SkillSnapshot,
} from "../types.js";
import { resolveSkillSnapshotExecutionFileHost } from "./skill-snapshot-provenance.js";

export async function resolveEmbeddedRunSkillEntries(params: {
  workspaceDir: string;
  executionWorkspaceDir?: string;
  executionWorkspaceFileHost?: "gateway";
  config?: OpenClawConfig;
  agentId?: string;
  eligibility?: SkillEligibilityContext;
  skillsSnapshot?: SkillSnapshot;
  workspaceOnly?: boolean;
  selectedSkills?: Pick<SkillEntry["skill"], "name" | "filePath">[];
  skillOverrides?: SkillSnapshot["skillOverrides"];
  assertCurrent?: () => void;
}): Promise<{
  shouldLoadSkillEntries: boolean;
  skillEntries: SkillEntry[];
  loadSkillEntries: () => Promise<SkillEntry[]>;
  preserveEntryOrder: boolean;
}> {
  const shouldLoadSkillEntries =
    !params.skillsSnapshot ||
    (Boolean(params.skillsSnapshot.prompt.trim()) && !params.skillsSnapshot.resolvedSkills);
  const config = resolveSkillRuntimeConfig(params.config);
  const persistedRoots =
    params.skillsSnapshot?.promptFormatVersion === WORKSPACE_SKILLS_PROMPT_FORMAT_VERSION
      ? params.skillsSnapshot.skillRoots
      : undefined;
  const skillRoots = normalizeWorkspaceSkillRoots(
    params.workspaceOnly === true
      ? { agentWorkspaceDir: params.workspaceDir }
      : {
          agentWorkspaceDir: persistedRoots?.agentWorkspaceDir ?? params.workspaceDir,
          executionWorkspaceDir:
            persistedRoots?.executionWorkspaceDir ?? params.executionWorkspaceDir,
          executionWorkspaceFileHost:
            params.executionWorkspaceFileHost ??
            resolveSkillSnapshotExecutionFileHost(params.skillsSnapshot),
        },
  );
  let cachedSkillEntries: SkillEntry[] | undefined;
  const selectedSkills =
    params.selectedSkills &&
    new Map(params.selectedSkills.map((skill) => [skill.filePath, skill.name]));
  const loadSkillEntries = async (): Promise<SkillEntry[]> => {
    if (cachedSkillEntries) {
      return cachedSkillEntries;
    }
    params.assertCurrent?.();
    const preparation = captureSkillLibraryPreparation(
      params.workspaceOnly === true ? [] : (params.skillsSnapshot?.librarySelections ?? []),
      () => params.assertCurrent?.(),
    );
    const options = {
      config,
      agentId: params.agentId,
      executionWorkspaceDir: skillRoots.executionWorkspaceDir,
      executionWorkspaceFileHost: skillRoots.executionWorkspaceFileHost,
      ...(params.eligibility ? { eligibility: params.eligibility } : {}),
      ...(params.skillsSnapshot?.skillFilter
        ? { skillFilter: params.skillsSnapshot.skillFilter }
        : {}),
      skillOverrides: params.skillOverrides ?? params.skillsSnapshot?.skillOverrides,
      ...(params.workspaceOnly === true ? { workspaceOnly: true } : {}),
      ...(selectedSkills
        ? {
            materializedSkillNames: selectedSkills,
            // Remote reload uses this matcher to recover collision-resolved names;
            // local materialized copies retain their existing path-only selection.
            matchesSnapshotSkill: (skill: SkillEntry["skill"]) =>
              selectedSkills.has(skill.filePath) &&
              (!skill.filePath.startsWith("node://") ||
                selectedSkills.get(skill.filePath) === skill.name),
          }
        : {}),
    };
    preparation.assertCurrent();
    const workspaceEntries = await prepareWorkspaceSkills(
      skillRoots.agentWorkspaceDir,
      options,
      params.assertCurrent,
    );
    preparation.assertCurrent();
    const libraryEntries = preparation.libraryContext
      ? await prepareSkillLibrarySelection(
          preparation.librarySelections,
          { env: preparation.libraryContext.environment },
          preparation.assertCurrent,
        )
      : undefined;
    preparation.assertCurrent();
    if (cachedSkillEntries) {
      return cachedSkillEntries;
    }
    cachedSkillEntries = libraryEntries
      ? [...workspaceEntries, ...libraryEntries]
      : workspaceEntries;
    return cachedSkillEntries;
  };
  return {
    shouldLoadSkillEntries,
    skillEntries: shouldLoadSkillEntries ? await loadSkillEntries() : [],
    loadSkillEntries,
    preserveEntryOrder: skillRoots.executionWorkspaceDir !== undefined,
  };
}
