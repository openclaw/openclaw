import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  canonicalizePath,
  listWorkshopChanges,
  readCronPayloadText,
  resolveAgentSandboxMode,
  resolveEffectiveAgentRuntime,
  type WorkshopChange,
} from "openclaw/plugin-sdk/skill-workshop-host-runtime";
import { readCleanupObservation } from "./cleanup-baseline.js";
import { resolveSkillWorkshopConfig } from "./config.js";
import {
  DAY_MS,
  evaluateArchivedSkillPruneDecision,
  evaluateSkillArchiveDecision,
  LABS_ARCHIVE_PRUNE_DAYS,
} from "./decay-policy.js";
import {
  archiveUnusedWorkshopSkill,
  listWorkshopArchive,
  listWorkshopSkills,
  pruneArchivedWorkshopSkill,
  readWorkshopArchivedAtMs,
  resolveEffectiveArchivedAtMs,
  settlePendingPruneTombstones,
  WorkshopWriteError,
} from "./library.js";
import { getWorkshopRuntime, readWorkshopRuntimeConfig, workshopLog } from "./runtime.js";
import { resolveWorkshopSkillsDir } from "./skills-root.js";

const CHANGE_FEED_LIMIT = 500;

export type WorkshopDecayResult = {
  archived: WorkshopChange[];
  pruned: string[];
};

function mentionsSkill(text: string, name: string): boolean {
  return new RegExp(`(?<![a-z0-9-])${name}(?![a-z0-9-])`).test(text);
}

function isSkillWorkshopDecayEnabled(config: OpenClawConfig): boolean {
  return config.agents?.defaults?.experimental?.skillWorkshopDecay === true;
}

export async function runWorkshopDecayPass(
  config: OpenClawConfig,
  agentId: string,
  nowMs = Date.now(),
): Promise<WorkshopDecayResult> {
  const liveDecayEnabled = () => isSkillWorkshopDecayEnabled(readWorkshopRuntimeConfig());
  const currentSmartDecayEnabled = () => isSkillWorkshopDecayEnabled(config) && liveDecayEnabled();
  const decayAllowed = () => {
    const live = readWorkshopRuntimeConfig();
    const mode = resolveSkillWorkshopConfig(live).autonomous.mode;
    return isSkillWorkshopDecayEnabled(live) ? mode !== "off" : mode === "auto";
  };
  const stage2Allowed = () => liveDecayEnabled() && decayAllowed();
  const assertLive = () => {
    if (!decayAllowed()) {
      throw new WorkshopWriteError("Learning is off.");
    }
  };
  const assertAcceleratedLive = () => {
    assertLive();
    if (!liveDecayEnabled()) {
      throw new WorkshopWriteError("Skill Workshop decay is off.");
    }
  };
  const assertStage2Live = () => {
    if (!stage2Allowed()) {
      throw new WorkshopWriteError("Skill Workshop decay is off.");
    }
  };
  if (!decayAllowed()) {
    return { archived: [], pruned: [] };
  }

  const runtime = getWorkshopRuntime();
  const cronText = await readCronPayloadText(config);
  const archived: WorkshopChange[] = [];

  const canEvaluateLiveSkills =
    (await resolveAgentSandboxMode(config, agentId)) === "off" &&
    (() => {
      const model = runtime.modelConfig.resolveDefaultModelForAgent({ cfg: config, agentId });
      if (!model) {
        return false;
      }
      const agentRuntime = resolveEffectiveAgentRuntime({
        cfg: config,
        provider: model.provider,
        modelId: model.model,
        agentId,
      });
      return agentRuntime === "openclaw" || agentRuntime === "codex";
    })();

  if (canEvaluateLiveSkills) {
    const skills = await listWorkshopSkills(config, agentId);
    if (skills.length > 0) {
      const root = resolveWorkshopSkillsDir(config, agentId);
      const entries = skills.map((skill) => ({
        skill,
        skillFile: canonicalizePath(path.join(root, skill.name, "SKILL.md")),
      }));
      const [{ tracked, usage }, changes] = await Promise.all([
        runtime.skills.readUsage({ skillFiles: entries.map((entry) => entry.skillFile) }),
        listWorkshopChanges(agentId, { limit: CHANGE_FEED_LIMIT }),
      ]);
      const observation = tracked ? await readCleanupObservation(agentId, nowMs) : undefined;
      if (tracked && observation !== undefined) {
        const lastChangeMs = new Map<string, number>();
        for (const change of changes) {
          if (!lastChangeMs.has(change.skillName)) {
            lastChangeMs.set(change.skillName, change.createdAtMs);
          }
        }
        for (const { skill, skillFile } of entries) {
          const stat = await fs.stat(skillFile).catch(() => undefined);
          const skillUsage = usage.get(skillFile);
          const lastActivityMs = Math.max(
            skill.updatedAtMs,
            stat ? Math.max(stat.mtimeMs, stat.ctimeMs) : nowMs,
            lastChangeMs.get(skill.name) ?? 0,
            skillUsage?.lastUsedAtMs ?? 0,
          );
          const decision = evaluateSkillArchiveDecision({
            nowMs,
            lastActivityMs,
            baselineSinceMs: observation.sinceMs,
            useCount: skillUsage?.useCount ?? 0,
            cronReferenced: mentionsSkill(cronText, skill.name),
            smartDecayEnabled: currentSmartDecayEnabled(),
            dailyObservedTurns: observation.dailyObservedTurns,
          });
          if (!decision.archive) {
            continue;
          }
          if (!decayAllowed()) {
            break;
          }
          try {
            const change = await archiveUnusedWorkshopSkill(
              {
                config,
                agentId,
                actor: "curator",
                assertLive: decision.accelerated ? assertAcceleratedLive : assertLive,
              },
              { name: skill.name, reason: decision.reason },
              decision.cutoffMs,
            );
            if (change) {
              archived.push(change);
            }
          } catch (error) {
            workshopLog().warn(
              `unused skill archive failed: skill=${skill.name} ${formatErrorMessage(error)}`,
            );
          }
        }
      }
    }
  }

  const pruned: string[] = [];
  if (stage2Allowed()) {
    await settlePendingPruneTombstones(config, agentId);
    const archivedThisPass = new Set(archived.map((change) => change.skillName));
    const pruneBeforeMs = nowMs - LABS_ARCHIVE_PRUNE_DAYS * DAY_MS;
    const [archivedSkills, archiveChanges] = await Promise.all([
      listWorkshopArchive(config, agentId),
      listWorkshopChanges(agentId, { limit: CHANGE_FEED_LIMIT }),
    ]);
    const latestChangeBySkill = new Map<string, WorkshopChange>();
    for (const change of archiveChanges) {
      if (!latestChangeBySkill.has(change.skillName)) {
        latestChangeBySkill.set(change.skillName, change);
      }
    }
    for (const entry of archivedSkills) {
      if (archivedThisPass.has(entry.name)) {
        continue;
      }
      const durableArchivedAtMs = await readWorkshopArchivedAtMs(config, agentId, entry.name);
      const latestChange = latestChangeBySkill.get(entry.name);
      const decision = evaluateArchivedSkillPruneDecision({
        nowMs,
        live: entry.live,
        archivedAtMs: resolveEffectiveArchivedAtMs(durableArchivedAtMs, latestChange),
        newestVersionCreatedAtMs: entry.versions[0]?.createdAtMs,
        cronReferenced: mentionsSkill(cronText, entry.name),
        smartDecayEnabled: true,
      });
      if (!decision.prune) {
        continue;
      }
      if (!stage2Allowed()) {
        break;
      }
      try {
        const removed = await pruneArchivedWorkshopSkill(
          { config, agentId, assertLive: assertStage2Live },
          { name: entry.name },
          pruneBeforeMs,
        );
        if (removed) {
          pruned.push(entry.name);
        }
      } catch (error) {
        workshopLog().warn(
          `archived skill prune failed: skill=${entry.name} ${formatErrorMessage(error)}`,
        );
      }
    }
  }

  return { archived, pruned };
}

export async function archiveUnusedWorkshopSkills(
  config: OpenClawConfig,
  agentId: string,
  nowMs = Date.now(),
): Promise<WorkshopChange[]> {
  return (await runWorkshopDecayPass(config, agentId, nowMs)).archived;
}
