import type { Model } from "@openclaw/llm-core";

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

const LARGE_CONTEXT_WINDOW_TOKENS = 200_000;
const REASONING_SUMMARY_MAX_TOKENS = 24_000;

export function compactionSummaryMaxTokens(
  model: Model,
  reserveTokens: number,
  contextWindow = 0,
): number {
  const reserved = Math.floor(0.8 * reserveTokens);
  return Math.min(
    model.reasoning && contextWindow >= LARGE_CONTEXT_WINDOW_TOKENS
      ? Math.max(reserved, REASONING_SUMMARY_MAX_TOKENS)
      : reserved,
    model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
  );
}
