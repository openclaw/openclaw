import type { Model } from "@openclaw/llm-core";

/** Shared checkpoint structure; each summarizer supplies its exact section instructions. */
export function buildSummaryCheckpointPrompt(sections: {
  introduction: string;
  goal: string;
  constraints: string;
  done?: string;
  inProgress: string;
  blocked: string;
  decisions: string;
  nextSteps: string;
  criticalContext?: string;
}): string {
  return [
    sections.introduction,
    "Use this EXACT format:",
    `## Goal\n${sections.goal}`,
    `## Constraints & Preferences\n${sections.constraints}`,
    `## Progress\n### Done\n${sections.done ?? "- [x] [Completed tasks/changes]"}`,
    `### In Progress\n${sections.inProgress}`,
    `### Blocked\n${sections.blocked}`,
    `## Key Decisions\n${sections.decisions}`,
    `## Next Steps\n${sections.nextSteps}`,
    ...(sections.criticalContext === undefined
      ? []
      : [`## Critical Context\n${sections.criticalContext}`]),
    "Keep each section concise. Preserve exact file paths, function names, and error messages.",
  ].join("\n\n");
}

/** Output ceiling for a compaction summary request: most of the reserve, within the model's limit. */
export function compactionSummaryMaxTokens(model: Model, reserveTokens: number): number {
  return Math.min(
    Math.floor(0.8 * reserveTokens),
    model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
  );
}
