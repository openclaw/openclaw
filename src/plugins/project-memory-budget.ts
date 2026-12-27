import { resolveTimeoutMs } from "../config/timeout-defaults.js";
export const PROJECT_MEMORY_BUDGET_MS = 1_000;
export const KNOWLEDGE_INDEX_REGISTRATION_ID = "standing-memory-index";

export function formatKnowledgeHookTiming(
  registrationId: string | undefined,
  startedAt: number,
): string {
  if (
    registrationId !== KNOWLEDGE_INDEX_REGISTRATION_ID &&
    registrationId !== "claim-search" &&
    registrationId !== "recall-gate"
  ) {
    return "";
  }
  return ` (operation=${registrationId} elapsedMs=${Math.round(performance.now() - startedAt)})`;
}

export class ProjectMemoryBudget {
  private remainingMs = resolveTimeoutMs("plugins.project-memory-budget", PROJECT_MEMORY_BUDGET_MS);

  get exhausted(): boolean {
    return this.remainingMs < 1;
  }

  async run<T>(work: (remainingMs: number, startedAt: number) => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await work(Math.max(0, Math.floor(this.remainingMs)), start);
    } finally {
      this.remainingMs -= performance.now() - start;
    }
  }
}
export function projectMemoryBudgetForRun(
  run: { projectMemoryBudget?: ProjectMemoryBudget } | undefined,
): ProjectMemoryBudget {
  return run ? (run.projectMemoryBudget ??= new ProjectMemoryBudget()) : new ProjectMemoryBudget();
}
