import fs from "node:fs";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { resolveSkillManifestMetadata, parseSkillFrontmatter } from "../loading/frontmatter.js";
import type { SkillTelemetrySource } from "../types.js";

const MAX_TRACKED_SKILL_USAGE_RUNS = 1024;

export type RunSkillUsage = Readonly<{
  name: string;
  source: SkillTelemetrySource;
  activation: "command" | "read";
  skillFile?: string;
  /** The skill's author declared it a step-by-step workflow (`metadata.openclaw.kind`). */
  workflow?: true;
}>;

const skillUsageByRun = new Map<string, Map<string, RunSkillUsage>>();

function isWorkflowSkillFile(skillFile: string | undefined): boolean {
  if (!skillFile) {
    return false;
  }
  try {
    const content = fs.readFileSync(skillFile, "utf8");
    return resolveSkillManifestMetadata(parseSkillFrontmatter(content))?.kind === "workflow";
  } catch {
    return false;
  }
}

/**
 * Records the skills the foreground run demonstrably invoked or read.
 * Returns the record when this run uses the skill for the first time.
 */
export function recordRunSkillUsage(
  params: Omit<RunSkillUsage, "workflow"> & { runId?: string },
): RunSkillUsage | undefined {
  const runId = params.runId;
  if (!runId) {
    return undefined;
  }
  const usage = skillUsageByRun.get(runId) ?? new Map<string, RunSkillUsage>();
  const key = `${params.source}\u0000${params.name}\u0000${params.activation}`;
  if (usage.has(key)) {
    return undefined;
  }
  const record = {
    name: params.name,
    source: params.source,
    activation: params.activation,
    ...(params.skillFile ? { skillFile: params.skillFile } : {}),
    ...(isWorkflowSkillFile(params.skillFile) ? { workflow: true as const } : {}),
  };
  usage.set(key, record);
  skillUsageByRun.set(runId, usage);
  pruneMapToMaxSize(skillUsageByRun, MAX_TRACKED_SKILL_USAGE_RUNS);
  return record;
}

/** The workflow skill an in-progress run is using, if any. */
export function readRunWorkflowSkill(runId: string): RunSkillUsage | undefined {
  return [...(skillUsageByRun.get(runId)?.values() ?? [])].find((usage) => usage.workflow);
}

/** Transfers one completed run's usage receipt to its terminal side effects. */
export function consumeRunSkillUsage(runId: string | undefined): RunSkillUsage[] {
  if (!runId) {
    return [];
  }
  const usage = skillUsageByRun.get(runId);
  skillUsageByRun.delete(runId);
  return usage ? [...usage.values()] : [];
}
