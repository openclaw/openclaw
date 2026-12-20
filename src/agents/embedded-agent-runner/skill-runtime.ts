import path from "node:path";
import { settleCurrentReadPreparations } from "../../shared/current-read-authority.js";
import { prepareSkillLibrarySelection } from "../../skills/library/selection.js";
import {
  buildSkillSnapshot,
  resolveSkillsPrompt,
} from "../../skills/loading/workspace-skill-prompt.js";
import {
  applySkillEnvOverrides,
  applySkillEnvOverridesFromSnapshot,
} from "../../skills/runtime/env-overrides.js";
import { prepareSkillReadResources } from "../../skills/runtime/skill-read-index.js";
import { hasAgentRosterProperty, resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import { prepareInstalledSkillCatalog } from "../installed-skill-runtime.js";
import type { SandboxContext } from "../sandbox/types.js";
import {
  resolveSessionSkillResourceCatalog,
  resolveSessionSkillResourceSnapshot,
} from "../session-placement-skill-resources.js";
import { isToolExecutionAllowed } from "../tool-policy-shared.js";
import type { EmbeddedRunAttemptParams } from "./run/types.js";
import { prepareRuntimeSkillEntries } from "./skills-prompt.js";

export async function prepareEmbeddedSkills(params: {
  applySkillEnvironment?: boolean;
  assertCurrent?: () => void;
  attempt: Pick<
    EmbeddedRunAttemptParams,
    | "config"
    | "bootstrapWorkspaceDir"
    | "skillsSnapshot"
    | "contextTokenBudget"
    | "toolExecutionAllow"
    | "operation"
    | "sessionPersistence"
    | "disableTools"
    | "modelRun"
    | "promptMode"
  >;
  effectiveWorkspace: string;
  sandbox: SandboxContext | null | undefined;
  sessionAgentId: string;
  includeCodeModeSkills: boolean;
}) {
  const executionAllow = params.attempt.toolExecutionAllow;
  if (
    params.attempt.operation === "settled-tool-finalization" ||
    (params.attempt.sessionPersistence === "detached" &&
      params.attempt.disableTools === true &&
      (params.attempt.modelRun === true || params.attempt.promptMode === "none")) ||
    (executionAllow && !isToolExecutionAllowed(executionAllow, "read"))
  ) {
    return {
      restoreSkillEnv: () => {},
      skillUsagePaths: undefined,
      skillsPrompt: "",
      skillsSnapshotForRun: undefined,
      skillReadResources: undefined,
      codeModeSkills: [],
      installedSkills: [],
    };
  }
  const {
    skillsEligibility,
    skillUsagePaths,
    skillsPromptWorkspaceDir,
    skillsSnapshot: preparedSnapshot,
    skillsWorkspaceDir,
    shouldLoadSkillEntries,
    skillEntries,
    loadSkillEntries,
    preserveEntryOrder,
    mapEntries,
  } = await prepareRuntimeSkillEntries({
    sandbox: params.sandbox,
    skillsAnchorWorkspace:
      params.attempt.config && hasAgentRosterProperty(params.attempt.config)
        ? resolveAgentWorkspaceDir(params.attempt.config, params.sessionAgentId)
        : (params.attempt.bootstrapWorkspaceDir ?? params.effectiveWorkspace),
    skillsSnapshot: params.attempt.skillsSnapshot,
    assertCurrent: params.assertCurrent,
    config: params.attempt.config,
    agentId: params.sessionAgentId,
    executionWorkspaceDir: params.effectiveWorkspace,
  });
  let restoreSkillEnv = () => {};
  try {
    const promptSkillEntries = mapEntries(shouldLoadSkillEntries ? skillEntries : undefined);
    const skillsSnapshot =
      preparedSnapshot ??
      (await buildSkillSnapshot(skillsPromptWorkspaceDir, {
        entries: promptSkillEntries ?? [],
        config: params.attempt.config,
        agentId: params.sessionAgentId,
        eligibility: skillsEligibility,
        preserveEntryOrder,
        assertCurrent: params.assertCurrent,
      }));
    const [skillsPrompt, libraryEntries] = await settleCurrentReadPreparations([
      resolveSkillsPrompt({
        assertCurrent: params.assertCurrent,
        contextTokenBudget: params.attempt.contextTokenBudget,
        skillsSnapshot,
        entries: promptSkillEntries,
        loadEntries: async () => mapEntries(await loadSkillEntries()) ?? [],
        config: params.attempt.config,
        workspaceDir: skillsPromptWorkspaceDir,
        agentId: params.sessionAgentId,
        eligibility: skillsEligibility,
        preserveEntryOrder,
      }),
      params.sandbox?.enabled
        ? []
        : prepareSkillLibrarySelection(
            skillsSnapshot.librarySelections ?? [],
            {},
            params.assertCurrent ?? (() => {}),
          ),
    ] as const);
    params.assertCurrent?.();
    restoreSkillEnv =
      params.applySkillEnvironment === false
        ? () => {}
        : preparedSnapshot
          ? applySkillEnvOverridesFromSnapshot({
              snapshot: preparedSnapshot,
              config: params.attempt.config,
            })
          : applySkillEnvOverrides({
              skills: skillEntries,
              config: params.attempt.config,
            });
    const installedSkills = prepareInstalledSkillCatalog({
      snapshot: skillsSnapshot,
      workspaceDir: skillsWorkspaceDir,
      sandbox: params.sandbox,
      assertCurrent: params.assertCurrent,
    });
    const codeModeSkills = params.includeCodeModeSkills ? installedSkills : [];
    const skillReadResources = params.sandbox?.enabled
      ? undefined
      : prepareSkillReadResources(skillsSnapshot, libraryEntries);
    return {
      restoreSkillEnv,
      skillReadResources,
      skillUsagePaths,
      skillsPrompt,
      skillsSnapshotForRun: skillsSnapshot,
      codeModeSkills,
      installedSkills,
    };
  } catch (error) {
    restoreSkillEnv();
    throw error;
  }
}

export async function preparePluginHarnessSkills(
  params: Pick<
    Parameters<typeof prepareEmbeddedSkills>[0],
    "assertCurrent" | "attempt" | "effectiveWorkspace" | "sandbox" | "sessionAgentId"
  >,
) {
  const sandbox = params.sandbox;
  let skillsSnapshot = resolveSessionSkillResourceSnapshot(params.attempt.skillsSnapshot);
  const delivered = resolveSessionSkillResourceCatalog(sandbox?.readOnlyResourceMounts);
  let skillReferencePaths = delivered?.mounts.map((mount) => ({
    skillFile: path.join(mount.hostPath, "SKILL.md"),
    readPath: path.posix.join(mount.containerPath, "SKILL.md"),
  }));
  if (sandbox?.enabled && !delivered && skillsSnapshot) {
    const prepared = await prepareEmbeddedSkills({
      ...params,
      applySkillEnvironment: false,
      includeCodeModeSkills: false,
      attempt: { ...params.attempt, skillsSnapshot },
    });
    skillsSnapshot = {
      ...(prepared.skillsSnapshotForRun ?? skillsSnapshot),
      prompt: prepared.skillsPrompt,
    };
    skillReferencePaths = prepared.skillUsagePaths;
  }
  return { skillsSnapshot, skillReferencePaths };
}
