export const PROJECT_MEMORY_BUDGET_MS = 1_000;
export const KNOWLEDGE_INDEX_REGISTRATION_ID = "standing-memory-index";

export class ProjectMemoryBudget {
  private remainingMs = PROJECT_MEMORY_BUDGET_MS;

  get exhausted(): boolean {
    return this.remainingMs < 1;
  }

  async run<T>(work: (remainingMs: number) => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await work(Math.max(0, Math.floor(this.remainingMs)));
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
