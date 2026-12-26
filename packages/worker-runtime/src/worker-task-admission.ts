import {
  DEFAULT_WORKER_PENDING_BYTES,
  DEFAULT_WORKER_PENDING_TASKS,
  type WorkerComputeCapacity,
} from "./worker-task-capacity.js";
import { WorkerTaskError } from "./worker-task-error.js";

type ClassedTask = {
  inputBytes: number;
  admitted: boolean;
  options: { pointRead?: true; onRequest?: unknown; onRequestSync?: unknown };
};

export function enqueueWorkerTask<T extends Pick<ClassedTask, "options">>(queue: T[], task: T) {
  const firstBulk = task.options.pointRead
    ? queue.findIndex((queued) => !queued.options.pointRead)
    : -1;
  queue.splice(firstBulk === -1 ? queue.length : firstBulk, 0, task);
}

export class WorkerTaskAdmission {
  private taskCount = 0;
  private byteCount = 0;
  private closed = false;
  private readonly waiters = new Map<number, { promise: Promise<void>; resolve: () => void }>();
  private stopWatchingCapacity?: () => void;

  constructor(
    private readonly maxPendingTasks: number,
    private readonly maxPendingBytes: number,
    private readonly shared?: WorkerComputeCapacity,
  ) {
    for (const [name, value] of Object.entries({ maxPendingTasks, maxPendingBytes })) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new RangeError(`${name} must be a positive safe integer`);
      }
    }
  }

  get pendingTasks(): number {
    return this.taskCount;
  }

  get pendingBytes(): number {
    return this.byteCount;
  }

  admitTask(task: ClassedTask, describeTask: () => string | undefined): Error | undefined {
    const { pointRead, onRequest, onRequestSync } = task.options;
    if (pointRead) {
      return onRequest || onRequestSync
        ? new TypeError("Point reads carry their facts and cannot call back into the host")
        : undefined;
    }
    const refusal = this.admit(task.inputBytes, describeTask);
    task.admitted = refusal === undefined;
    return refusal;
  }

  admit(inputBytes: number, describeTask: () => string | undefined): WorkerTaskError | undefined {
    const detail = this.checkCapacity(inputBytes, "admit");
    if (!detail) {
      this.taskCount++;
      this.byteCount += inputBytes;
      return undefined;
    }
    const label = describeTask();
    const message = (reason: string) =>
      `worker task capacity reached [${label ? `task=${label} ` : ""}${reason}]`;
    return new WorkerTaskError(message(detail), "overloaded", {
      capacityAvailable: this.waitForCapacity(inputBytes),
      recheckCapacity: () => {
        // A wakeup is a hint. Another reader may have consumed a different budget.
        const blocked = !this.closed && this.checkCapacity(inputBytes, "recheck");
        if (!blocked) {
          return undefined;
        }
        const capacityAvailable = this.waitForCapacity(inputBytes);
        return capacityAvailable && { message: message(blocked), capacityAvailable };
      },
    });
  }

  private checkCapacity(inputBytes: number, mode: "admit" | "recheck"): string | undefined {
    if (this.taskCount >= this.maxPendingTasks) {
      return `pool pending tasks: pendingTasks=${this.taskCount} maxPendingTasks=${this.maxPendingTasks} inputBytes=${inputBytes}`;
    } else if (this.byteCount + inputBytes > this.maxPendingBytes) {
      return `pool pending bytes: pendingBytes=${this.byteCount} maxPendingBytes=${this.maxPendingBytes} inputBytes=${inputBytes}`;
    } else if (
      this.shared &&
      !(mode === "admit" ? this.shared.admit(inputBytes) : this.shared.canAdmit(inputBytes))
    ) {
      const { pendingTasks, pendingBytes } = this.shared.getSnapshot();
      return pendingTasks >= DEFAULT_WORKER_PENDING_TASKS
        ? `shared compute pending tasks: pendingTasks=${pendingTasks} maxPendingTasks=${DEFAULT_WORKER_PENDING_TASKS} inputBytes=${inputBytes}`
        : `shared compute pending bytes: pendingBytes=${pendingBytes} maxPendingBytes=${DEFAULT_WORKER_PENDING_BYTES} inputBytes=${inputBytes}`;
    }
    return undefined;
  }

  finish(inputBytes: number): void {
    this.taskCount--;
    this.byteCount -= inputBytes;
    this.shared?.finish(inputBytes);
    this.notify();
  }

  close(): void {
    this.closed = true;
    this.notify();
  }

  waitForCapacity(inputBytes: number): Promise<void> | undefined {
    if (
      inputBytes > this.maxPendingBytes ||
      (this.shared && inputBytes > DEFAULT_WORKER_PENDING_BYTES)
    ) {
      return undefined;
    }
    const existing = this.waiters.get(inputBytes);
    if (existing) {
      return existing.promise;
    }
    const available = Promise.withResolvers<void>();
    this.waiters.set(inputBytes, available);
    this.stopWatchingCapacity ??= this.shared?.subscribeAdmission(this.notify);
    this.notify();
    return available.promise;
  }

  private readonly notify = (): void => {
    for (const [inputBytes, waiter] of this.waiters) {
      if (
        this.closed ||
        (this.taskCount < this.maxPendingTasks &&
          this.byteCount + inputBytes <= this.maxPendingBytes &&
          (!this.shared || this.shared.canAdmit(inputBytes)))
      ) {
        this.waiters.delete(inputBytes);
        waiter.resolve();
      }
    }
    if (!this.waiters.size) {
      this.stopWatchingCapacity?.();
      this.stopWatchingCapacity = undefined;
    }
  };
}
