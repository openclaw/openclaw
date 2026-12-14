import { pruneMapToMaxSize } from "../../infra/map-size.js";
import type { SkillTelemetrySource } from "../types.js";

const MAX_TRACKED_SKILL_USAGE_RUNS = 1024;

export type RunSkillUsage = Readonly<{
  name: string;
  source: SkillTelemetrySource;
  activation: "command" | "read";
  skillFile?: string;
  workflow?: true;
}>;

const skillUsageByRun = new Map<string, Map<string, RunSkillUsage>>();

export function recordRunSkillUsage(
  params: RunSkillUsage & { runId?: string },
): RunSkillUsage | undefined {
  const { runId, ...record } = params;
  if (!runId) {
    return undefined;
  }
  const usage = skillUsageByRun.get(runId) ?? new Map<string, RunSkillUsage>();
  const key = `${params.source}\u0000${params.name}\u0000${params.activation}`;
  const previous = usage.get(key);
  usage.set(key, record);
  skillUsageByRun.set(runId, usage);
  pruneMapToMaxSize(skillUsageByRun, MAX_TRACKED_SKILL_USAGE_RUNS);
  return previous?.workflow ? undefined : record;
}

export function readRunWorkflowSkill(runId: string): RunSkillUsage | undefined {
  return [...(skillUsageByRun.get(runId)?.values() ?? [])].find((usage) => usage.workflow);
}

export function consumeRunSkillUsage(runId: string | undefined): RunSkillUsage[] {
  if (!runId) {
    return [];
  }
  const usage = skillUsageByRun.get(runId);
  skillUsageByRun.delete(runId);
  return usage ? [...usage.values()] : [];
}
