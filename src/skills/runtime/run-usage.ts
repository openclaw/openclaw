import { pruneMapToMaxSize } from "../../infra/map-size.js";
import type { SkillTelemetrySource } from "../types.js";

const MAX_TRACKED_SKILL_USAGE_RUNS = 1024;

export type RunSkillUsage = Readonly<{
  name: string;
  source: SkillTelemetrySource;
  activation: "command" | "read";
  skillFile?: string;
}>;

type RunSkills = { usage: Map<string, RunSkillUsage>; workflow: boolean };
const skillUsageByRun = new Map<string, RunSkills>();

function runSkillUsageKey(usage: Pick<RunSkillUsage, "source" | "name" | "activation">): string {
  return `${usage.source}\u0000${usage.name}\u0000${usage.activation}`;
}

export function hasRunSkillUsage(
  params: Pick<RunSkillUsage, "source" | "name" | "activation"> & { runId?: string },
): boolean {
  return params.runId
    ? skillUsageByRun.get(params.runId)?.usage.has(runSkillUsageKey(params)) === true
    : false;
}

export function recordRunSkillUsage(
  params: RunSkillUsage & { runId?: string; workflow?: boolean },
): void {
  const runId = params.runId;
  if (!runId) {
    return;
  }
  const previous = skillUsageByRun.get(runId);
  const usage = previous?.usage ?? new Map<string, RunSkillUsage>();
  const record = {
    name: params.name,
    source: params.source,
    activation: params.activation,
    ...(params.skillFile ? { skillFile: params.skillFile } : {}),
  };
  usage.set(runSkillUsageKey(record), record);
  skillUsageByRun.set(runId, { usage, workflow: params.workflow ?? previous?.workflow ?? false });
  pruneMapToMaxSize(skillUsageByRun, MAX_TRACKED_SKILL_USAGE_RUNS);
}

export function hasRunWorkflowSkill(runId: string): boolean {
  return skillUsageByRun.get(runId)?.workflow === true;
}

export function consumeRunSkillUsage(runId: string | undefined): RunSkillUsage[] {
  if (!runId) {
    return [];
  }
  const usage = skillUsageByRun.get(runId)?.usage;
  skillUsageByRun.delete(runId);
  return usage ? [...usage.values()] : [];
}
