import { resolveAgentEntry } from "../../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { projectSkillSnapshot } from "../runtime/refresh.js";
import { resolveSkillKey } from "../skill-key.js";
import type { SkillEligibilityContext, SkillEntry, SkillSnapshot } from "../types.js";
import { WORKSPACE_SKILLS_PROMPT_FORMAT_VERSION } from "../types.js";
import { hasUnavailableSkillSecretOwners, isSkillSecretOwnerUnavailable } from "./config.js";
import { compactSkillsPromptForContext } from "./skill-contract.js";
import { mapSkillsPromptCatalog } from "./skill-prompt-catalog.js";
import { resolveWorkspaceSkillPromptEntries } from "./workspace-skill-loader.js";

const skillsLogger = createSubsystemLogger("skills");

type WorkspaceSkillBuildOptions = NonNullable<
  Parameters<typeof resolveWorkspaceSkillPromptEntries>[1]
> & {
  preserveEntryOrder?: boolean;
};

export async function buildSkillSnapshot(
  workspaceDir: string,
  opts?: WorkspaceSkillBuildOptions & { snapshotVersion?: number },
): Promise<SkillSnapshot> {
  const { eligible, skillFilter } = await resolveWorkspaceSkillPromptEntries(workspaceDir, opts);
  const agent =
    opts?.config && opts.agentId ? resolveAgentEntry(opts.config, opts.agentId) : undefined;
  const snapshot = await projectSkillSnapshot({
    workspaceDir,
    eligible,
    skillFilter,
    // Eligibility is already selected. Rendering needs no channel, provider, or plugin config.
    config: opts?.config
      ? {
          skills: { limits: opts.config.skills?.limits },
          ...(agent
            ? {
                agents: {
                  entries: {
                    [agent.id]: { agentDir: agent.agentDir, skillsLimits: agent.skillsLimits },
                  },
                },
              }
            : {}),
        }
      : undefined,
    agentId: opts?.agentId,
    skillOverrides: opts?.skillOverrides,
    eligibility: opts?.eligibility
      ? {
          nodeSkills: opts.eligibility.nodeSkills,
          remote: opts.eligibility.remote ? { note: opts.eligibility.remote.note } : undefined,
        }
      : undefined,
    preserveEntryOrder: opts?.preserveEntryOrder,
    snapshotVersion: opts?.snapshotVersion,
  });
  opts?.assertCurrent?.();
  return snapshot;
}

type ResolveSkillsPromptParams = {
  contextTokenBudget?: number;
  skillsSnapshot?: SkillSnapshot;
  entries?: SkillEntry[];
  config?: OpenClawConfig;
  workspaceDir: string;
  agentId?: string;
  eligibility?: SkillEligibilityContext;
  loadEntries?: () => SkillEntry[] | Promise<SkillEntry[]>;
  preserveEntryOrder?: boolean;
  assertCurrent?: () => void;
};

async function buildSkillsPromptFromEntries(
  params: ResolveSkillsPromptParams,
  entries: SkillEntry[] | undefined,
): Promise<string> {
  if (!entries || entries.length === 0) {
    return "";
  }
  const { prompt } = await buildSkillSnapshot(params.workspaceDir, {
    ...params,
    entries,
  });
  return prompt.trim() ? prompt : "";
}

async function rebuildAfterUnsafeSnapshot(
  params: ResolveSkillsPromptParams,
  reason: "unsupported-prompt-format" | "legacy-skill-identity" | "invalid-catalog-structure",
): Promise<string> {
  skillsLogger.warn(
    "Cached skills prompt could not be safely filtered; rebuilding from current skill entries.",
    { reason },
  );
  const sourceEntries = params.entries ?? (await params.loadEntries?.());
  const entries = sourceEntries?.filter(
    (entry) => !isSkillSecretOwnerUnavailable(resolveSkillKey(entry)),
  );
  return buildSkillsPromptFromEntries(params, entries);
}

async function resolveSkillsPromptCatalog(params: ResolveSkillsPromptParams): Promise<string> {
  const snapshotPrompt = params.skillsSnapshot?.prompt?.trim();
  if (params.skillsSnapshot && !snapshotPrompt) {
    return "";
  }
  const snapshotHasLegacySkillIdentity = params.skillsSnapshot?.skills.some(
    (skill) => !skill.skillKey,
  );
  if (snapshotPrompt) {
    const snapshotHasUnavailableSkill =
      params.skillsSnapshot?.skills.some((skill) =>
        isSkillSecretOwnerUnavailable(skill.skillKey ?? skill.name),
      ) ||
      (snapshotHasLegacySkillIdentity && hasUnavailableSkillSecretOwners());
    if (
      snapshotHasUnavailableSkill &&
      params.skillsSnapshot?.promptFormatVersion !== WORKSPACE_SKILLS_PROMPT_FORMAT_VERSION
    ) {
      return rebuildAfterUnsafeSnapshot(params, "unsupported-prompt-format");
    }
    if (snapshotHasLegacySkillIdentity && hasUnavailableSkillSecretOwners()) {
      return rebuildAfterUnsafeSnapshot(params, "legacy-skill-identity");
    }
    const unavailableNames = new Set(
      params.skillsSnapshot?.skills
        .filter(
          (skill) => skill.skillKey !== undefined && isSkillSecretOwnerUnavailable(skill.skillKey),
        )
        .map((skill) => skill.name),
    );
    if (unavailableNames.size === 0) {
      return snapshotPrompt;
    }
    const filtered = mapSkillsPromptCatalog(snapshotPrompt, (name) =>
      unavailableNames.has(name) ? null : undefined,
    );
    return filtered?.trim() ?? rebuildAfterUnsafeSnapshot(params, "invalid-catalog-structure");
  }
  return buildSkillsPromptFromEntries(params, params.entries);
}

export async function resolveSkillsPrompt(params: ResolveSkillsPromptParams): Promise<string> {
  return compactSkillsPromptForContext(
    await resolveSkillsPromptCatalog(params),
    params.contextTokenBudget,
  );
}
