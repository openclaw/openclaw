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
import { readCleanupBaselineMs } from "./cleanup-baseline.js";
import { resolveSkillWorkshopConfig } from "./config.js";
import { archiveUnusedWorkshopSkill, listWorkshopSkills, WorkshopWriteError } from "./library.js";
import { getWorkshopRuntime, readWorkshopRuntimeConfig, workshopLog } from "./runtime.js";
import { resolveWorkshopSkillsDir } from "./skills-root.js";

const UNUSED_ARCHIVE_MS = 30 * 24 * 60 * 60_000;
const UNUSED_ARCHIVE_REASON = "unused for 30 days";
const CHANGE_FEED_LIMIT = 500;

function mentionsSkill(text: string, name: string): boolean {
  return new RegExp(`(?<![a-z0-9-])${name}(?![a-z0-9-])`).test(text);
}

export async function archiveUnusedWorkshopSkills(
  config: OpenClawConfig,
  agentId: string,
  nowMs = Date.now(),
): Promise<WorkshopChange[]> {
  const runtime = getWorkshopRuntime();
  if ((await resolveAgentSandboxMode(config, agentId)) !== "off") {
    return [];
  }
  const model = runtime.modelConfig.resolveDefaultModelForAgent({ cfg: config, agentId });
  if (!model) {
    return [];
  }
  const agentRuntime = resolveEffectiveAgentRuntime({
    cfg: config,
    provider: model.provider,
    modelId: model.model,
    agentId,
  });
  if (agentRuntime !== "openclaw" && agentRuntime !== "codex") {
    return [];
  }
  const skills = await listWorkshopSkills(config, agentId);
  if (skills.length === 0) {
    return [];
  }
  const root = resolveWorkshopSkillsDir(config, agentId);
  const entries = skills.map((skill) => ({
    skill,
    skillFile: canonicalizePath(path.join(root, skill.name, "SKILL.md")),
  }));
  const [{ tracked, usage }, changes, cronText] = await Promise.all([
    runtime.skills.readUsage({ skillFiles: entries.map((entry) => entry.skillFile) }),
    listWorkshopChanges(agentId, { limit: CHANGE_FEED_LIMIT }),
    readCronPayloadText(config),
  ]);
  if (!tracked) {
    return [];
  }
  const cutoffMs = nowMs - UNUSED_ARCHIVE_MS;
  const baselineMs = await readCleanupBaselineMs(agentId, nowMs);
  if (baselineMs === undefined || baselineMs > cutoffMs) {
    return [];
  }
  const lastChangeMs = new Map<string, number>();
  for (const change of changes) {
    if (!lastChangeMs.has(change.skillName)) {
      lastChangeMs.set(change.skillName, change.createdAtMs);
    }
  }
  const archived: WorkshopChange[] = [];
  const learningOn = () =>
    resolveSkillWorkshopConfig(readWorkshopRuntimeConfig()).autonomous.mode === "auto";
  const assertLive = () => {
    if (!learningOn()) {
      throw new WorkshopWriteError("Learning is off.");
    }
  };
  for (const { skill, skillFile } of entries) {
    const stat = await fs.stat(skillFile).catch(() => undefined);
    const lastActivityMs = Math.max(
      skill.updatedAtMs,
      stat ? Math.max(stat.mtimeMs, stat.ctimeMs) : nowMs,
      lastChangeMs.get(skill.name) ?? 0,
      usage.get(skillFile)?.lastUsedAtMs ?? 0,
    );
    if (lastActivityMs > cutoffMs || mentionsSkill(cronText, skill.name)) {
      continue;
    }
    if (!learningOn()) {
      break;
    }
    try {
      const change = await archiveUnusedWorkshopSkill(
        { config, agentId, actor: "curator", assertLive },
        { name: skill.name, reason: UNUSED_ARCHIVE_REASON },
        cutoffMs,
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
  return archived;
}
