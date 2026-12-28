import { WorkerTaskPoolCore, type WorkerRetirementReason } from "@openclaw/worker-runtime";
import { createWorkerTaskHost } from "./worker-task-host.js";
import type {
  WorkerTaskInput,
  WorkerTaskOptions,
  WorkerTaskPoolOptions,
  WorkerTaskPoolOwnerOptions,
  OwnedWorkerTaskOptions,
} from "./worker-task-pool.types.js";

export { isWorkerTaskError, WorkerTaskError } from "@openclaw/worker-runtime";
export type { WorkerTaskResponse } from "./worker-task-pool.types.js";

export class WorkerTaskPool<Input, Output> {
  private readonly core: WorkerTaskPoolCore<Input, Output>;

  constructor(options: WorkerTaskPoolOptions<Output>) {
    this.core = new WorkerTaskPoolCore<Input, Output>(
      options,
      createWorkerTaskHost(undefined, options.workerClass),
      {
        close: (error) => this.close(error),
        getSnapshot: () => this.getSnapshot(),
      },
    );
  }

  run(input: WorkerTaskInput<Input>, options: WorkerTaskOptions<Input>): Promise<Output> {
    return this.core.run(input, options);
  }

  get isClosed(): boolean {
    return this.core.isClosed;
  }

  getSnapshot() {
    return this.core.getSnapshot();
  }

  getAdmissionSnapshot() {
    return this.core.getAdmissionSnapshot();
  }

  retryFailedRetirements(): Promise<void> {
    return this.core.retryFailedRetirements();
  }

  rotate(): Promise<void> {
    return this.core.rotate();
  }

  close(error?: Error, reason?: WorkerRetirementReason): Promise<void> {
    return this.core.close(error, reason);
  }
}

export function createOwnedWorkerTaskPool<Input, Output>(
  options: WorkerTaskPoolOptions<Output>,
  ownerOptions?: WorkerTaskPoolOwnerOptions,
) {
  const core = new WorkerTaskPoolCore<Input, Output>(
    options,
    createWorkerTaskHost(ownerOptions, options.workerClass),
    undefined,
    ownerOptions,
  );
  return {
    prewarm: (affinityKey: string) => core.prewarm(affinityKey),
    run: (
      input: WorkerTaskInput<Input>,
      taskOptions: WorkerTaskOptions<Input> &
        Pick<OwnedWorkerTaskOptions<Input>, "diagnosticOperation">,
    ) => core.run(input, taskOptions),
    rotate: () => core.rotate(),
    runTask: (input: WorkerTaskInput<Input>, taskOptions: OwnedWorkerTaskOptions<Input>) =>
      core.runTask(input, taskOptions),
    startTask: (input: WorkerTaskInput<Input>, taskOptions: OwnedWorkerTaskOptions<Input>) =>
      core.startTask(input, taskOptions),
    closeResources: (key?: string) => core.startCloseResources(key).result,
    startCloseResources: (key?: string) => core.startCloseResources(key),
    startRotate: () => core.startRotate(),
    get isClosed() {
      return core.isClosed;
    },
    getSnapshot: () => core.getSnapshot(),
    close: (error?: Error) => core.close(error),
  };
}
