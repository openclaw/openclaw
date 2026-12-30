import type { WorkerPoolMemoryBudget } from "./worker-task-host.js";

type QueuedTask = {
  options: { pointRead?: boolean };
  hostWaitMs: number;
  hostWaitStartedAt?: number;
  memoryWaitStartedAt?: number;
};

export function createWorkerTaskPoolMemory(
  maxWorkers: number,
  resolve: () => WorkerPoolMemoryBudget | undefined,
) {
  let budget: WorkerPoolMemoryBudget | undefined;
  let growth = 0;
  const bulkLimit = (ceiling: number) =>
    budget ? Math.min(ceiling, budget.floor + growth) : ceiling;
  return {
    sync(slots: number, closed: boolean): void {
      if (budget && !budget.isCurrent()) {
        budget = undefined;
        growth = 0;
      }
      if (!closed) {
        budget ??= resolve();
      }
      const held = budget ? Math.max(0, slots - budget.floor) : 0;
      if (budget && growth > held) {
        budget.releaseGrowth(growth - held);
        growth = held;
      }
    },
    workerLimit(task: QueuedTask, activeTasks: number, extraWorkers: number): number {
      const pointRead = task.options.pointRead === true;
      const ceiling = maxWorkers + extraWorkers;
      if (
        budget &&
        !pointRead &&
        activeTasks >= bulkLimit(ceiling) &&
        bulkLimit(ceiling) < ceiling
      ) {
        if (budget.admitGrowth()) {
          growth++;
        } else if (task.memoryWaitStartedAt === undefined) {
          task.memoryWaitStartedAt = performance.now();
          budget.waitStarted();
        }
      }
      return bulkLimit(ceiling) + Number(pointRead);
    },
    dispatched(task: QueuedTask, slots: number): void {
      finishWorkerTaskWaits(task, budget);
      if (budget && slots > budget.floor + growth) {
        budget.reservePointReadFloor();
      }
    },
    get budget() {
      return budget;
    },
  };
}

export function finishWorkerTaskWaits(task: QueuedTask, budget?: WorkerPoolMemoryBudget): void {
  const now = performance.now();
  if (task.hostWaitStartedAt !== undefined) {
    task.hostWaitMs += now - task.hostWaitStartedAt;
    task.hostWaitStartedAt = undefined;
  }
  if (task.memoryWaitStartedAt !== undefined) {
    budget?.waitFinished(now - task.memoryWaitStartedAt);
    task.memoryWaitStartedAt = undefined;
  }
}
