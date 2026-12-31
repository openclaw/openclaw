import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SkillStatusEntry, SkillStatusReport } from "../skills/discovery/status.js";

export function collectUnavailableAgentSkills(report: SkillStatusReport): SkillStatusEntry[] {
  return report.skills.filter(
    (skill) =>
      !skill.eligible &&
      !skill.disabled &&
      !skill.blockedByAllowlist &&
      !skill.blockedByAgentFilter &&
      !skill.platformIncompatible,
  );
}

export function formatMissingSkillSummary(skill: SkillStatusEntry): string {
  const groups = [
    ["bins", skill.missing.bins],
    ["any bins", skill.missing.anyBins],
    ["env", skill.missing.env],
    ["config", skill.missing.config],
    ["os", skill.missing.os],
  ] as const;
  return (
    groups
      .filter(([, values]) => values.length > 0)
      .map(([label, values]) => `${label}: ${values.join(", ")}`)
      .join("; ") || "unknown requirement"
  );
}

export function disableUnavailableSkillsInConfig(
  config: OpenClawConfig,
  skills: readonly SkillStatusEntry[],
): OpenClawConfig {
  if (skills.length === 0) {
    return config;
  }
  const entries = { ...config.skills?.entries };
  for (const skill of skills) {
    entries[skill.skillKey] = {
      ...entries[skill.skillKey],
      enabled: false,
    };
  }
  return {
    ...config,
    skills: {
      ...config.skills,
      entries,
    },
  };
}
