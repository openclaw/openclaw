export const PROJECT_MEMORY_BUDGET_MS = 1_000;
export const KNOWLEDGE_INDEX_RESERVE_MS = 100;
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
  private remainingMs = PROJECT_MEMORY_BUDGET_MS;

  private availableMs(registrationId?: string): number {
    const reserved =
      registrationId === KNOWLEDGE_INDEX_REGISTRATION_ID ? 0 : KNOWLEDGE_INDEX_RESERVE_MS;
    return Math.max(0, Math.floor(this.remainingMs - reserved));
  }

  exhausted(registrationId?: string): boolean {
    return this.availableMs(registrationId) < 1;
  }

  async run<T>(
    work: (availableMs: number, startedAt: number) => Promise<T>,
    registrationId?: string,
  ): Promise<T> {
    const start = performance.now();
    try {
      return await work(this.availableMs(registrationId), start);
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
