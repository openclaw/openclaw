import path from "node:path";
import { settleCurrentReadPreparations } from "../../shared/current-read-authority.js";
import { prepareSkillLibrarySelection } from "../../skills/library/selection.js";
import {
  buildSkillSnapshot,
  resolveSkillsPrompt,
} from "../../skills/loading/workspace-skill-prompt.js";
import {
  resolveSkillEnv,
  resolveSkillEnvFromSnapshot,
  type SkillEnv,
} from "../../skills/runtime/env-overrides.js";
import { prepareSkillReadResources } from "../../skills/runtime/skill-read-index.js";
import { hasAgentRosterProperty, resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import { bindDeferredSkillCatalog } from "../deferred-skill-catalog.js";
import { prepareInstalledSkillCatalog } from "../installed-skill-runtime.js";
import { getSandboxStart } from "../sandbox/starting-context.js";
import type { SandboxContext } from "../sandbox/types.js";
import { resolveSessionSkillResourceSnapshot } from "../session-placement-skill-resources.js";
import { canReadInstalledSkills } from "../tool-policy-shared.js";
import type { EmbeddedRunAttemptParams } from "./run/types.js";
import { prepareRuntimeSkillEntries } from "./skills-prompt.js";

type EmbeddedSkillParams = {
  resolveSkillEnvironment?: boolean;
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
};

async function prepareEmbeddedSkillSnapshot(params: EmbeddedSkillParams) {
  const prepared = await prepareRuntimeSkillEntries({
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
  const {
    mapEntries,
    shouldLoadSkillEntries,
    skillEntries,
    skillsSnapshot: preparedSnapshot,
    skillsPromptWorkspaceDir,
    skillsEligibility,
    skillOverrides,
    preserveEntryOrder,
  } = prepared;
  const promptSkillEntries = mapEntries(shouldLoadSkillEntries ? skillEntries : undefined);
  const skillsSnapshot =
    preparedSnapshot ??
    (await buildSkillSnapshot(skillsPromptWorkspaceDir, {
      entries: promptSkillEntries ?? [],
      config: params.attempt.config,
      agentId: params.sessionAgentId,
      eligibility: skillsEligibility,
      skillOverrides,
      preserveEntryOrder,
      assertCurrent: params.assertCurrent,
    }));
  return { ...prepared, promptSkillEntries, preparedSnapshot, skillsSnapshot };
}

export async function prepareEmbeddedSkills(params: EmbeddedSkillParams) {
  if (
    params.attempt.operation === "settled-tool-finalization" ||
    (params.attempt.sessionPersistence === "detached" &&
      params.attempt.disableTools === true &&
      (params.attempt.modelRun === true || params.attempt.promptMode === "none")) ||
    !canReadInstalledSkills(params.attempt.toolExecutionAllow)
  ) {
    return {
      skillEnv: undefined,
      skillUsagePaths: undefined,
      skillsPrompt: "",
      skillsSnapshotForRun: undefined,
      skillReadResources: undefined,
      codeModeSkills: [],
      installedSkills: [],
    };
  }
  const starting = params.sandbox?.startingSkills;
  const {
    skillsEligibility,
    skillsPending,
    skillUsagePaths,
    skillOverrides,
    skillsPromptWorkspaceDir,
    preparedSnapshot,
    skillsWorkspaceDir,
    skillEntries,
    loadSkillEntries,
    preserveEntryOrder,
    mapEntries,
    promptSkillEntries,
    skillsSnapshot,
  } = await prepareEmbeddedSkillSnapshot(params);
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
      skillOverrides,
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
  const skillEnv: SkillEnv | undefined =
    params.resolveSkillEnvironment === false
      ? undefined
      : preparedSnapshot
        ? resolveSkillEnvFromSnapshot({
            snapshot: preparedSnapshot,
            config: params.attempt.config,
          })
        : resolveSkillEnv({ skills: skillEntries, config: params.attempt.config });
  const installedSkills = prepareInstalledSkillCatalog({
    snapshot: skillsSnapshot,
    workspaceDir: skillsWorkspaceDir,
    sandbox: params.sandbox,
    assertCurrent: params.assertCurrent,
  });
  if (starting?.length && params.sandbox?.backend) {
    const start = getSandboxStart(params.sandbox.backend);
    if (start) {
      bindDeferredSkillCatalog({
        skills: installedSkills,
        starting,
        start,
        assertCurrent: params.assertCurrent,
        load: async () => {
          const ready = await prepareEmbeddedSkillSnapshot(params);
          return prepareInstalledSkillCatalog({
            snapshot: ready.skillsSnapshot,
            skillUsagePaths: ready.skillUsagePaths,
            workspaceDir: ready.skillsWorkspaceDir,
            sandbox: params.sandbox,
            assertCurrent: params.assertCurrent,
          });
        },
      });
    }
  }
  const codeModeSkills = params.includeCodeModeSkills ? installedSkills : [];
  const skillReadResources = params.sandbox?.enabled
    ? undefined
    : prepareSkillReadResources(skillsSnapshot, libraryEntries);
  return {
    skillEnv,
    skillReadResources,
    skillUsagePaths,
    skillsPrompt: [skillsPrompt, skillsPending].filter(Boolean).join("\n\n"),
    skillsSnapshotForRun: skillsSnapshot,
    codeModeSkills,
    installedSkills,
  };
}

export async function preparePluginHarnessSkills(
  params: Pick<
    Parameters<typeof prepareEmbeddedSkills>[0],
    "assertCurrent" | "attempt" | "effectiveWorkspace" | "sandbox" | "sessionAgentId"
  >,
) {
  const sandbox = params.sandbox;
  let skillsSnapshot = resolveSessionSkillResourceSnapshot(params.attempt.skillsSnapshot);
  let skillReferencePaths = sandbox?.readOnlyResourceMounts?.map((mount) => ({
    skillFile: path.join(mount.hostPath, "SKILL.md"),
    readPath: path.posix.join(mount.containerPath, "SKILL.md"),
  }));
  if (
    sandbox?.enabled &&
    (sandbox.skillsSelectionBound || !sandbox.readOnlyResourceMounts?.length) &&
    skillsSnapshot
  ) {
    const prepared = await prepareEmbeddedSkills({
      ...params,
      resolveSkillEnvironment: false,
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
