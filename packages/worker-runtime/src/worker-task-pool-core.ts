import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { availableParallelism } from "node:os";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createRetainedOperation, type RetainedOperation } from "./retained-operation.js";
import type { WorkerLifecycle } from "./worker-lifecycle.js";
import { enqueueWorkerTask, WorkerTaskAdmission } from "./worker-task-admission.js";
import {
  DEFAULT_WORKER_PENDING_BYTES,
  DEFAULT_WORKER_PENDING_TASKS,
  type WorkerComputeCapacity,
} from "./worker-task-capacity.js";
import { captureWorkerTaskContext } from "./worker-task-context.js";
import {
  WorkerTaskError,
  WorkerTaskQueueAbortError,
  workerTaskRetirementError,
  workerTaskTimeoutError,
  workerTaskUnavailableError,
} from "./worker-task-error.js";
import {
  serviceNativeWorkerPass,
  type WorkerTaskHost,
  type WorkerRetirementReason,
} from "./worker-task-host.js";
import { createWorkerNativeSectionState } from "./worker-task-native-sections.js";
import { createWorkerTaskPoolBootstrap } from "./worker-task-pool-bootstrap.js";
import {
  createWorkerTaskCompletion,
  joinWorkerTaskPreparationCleanups,
  type WorkerTaskCompletion,
} from "./worker-task-pool-completion.js";
import { createWorkerTaskPoolMemory, finishWorkerTaskWaits } from "./worker-task-pool-memory.js";
import {
  armWorkerTaskTimeout,
  closeOwnedWorkerTask,
  createWorkerHostExchange,
  dispatchOwnedWorkerRequest,
  joinOwnedWorkerTask,
  prepareWorkerTaskInput,
  expireWorkerTasks,
  retainWorkerTask,
  type OwnedWorkerTaskSettlement,
} from "./worker-task-pool-owned.js";
import { startCloseWorkerPoolResources } from "./worker-task-pool-resources.js";
import { createWorkerTaskPoolRetirement } from "./worker-task-pool-retirement.js";
import { createWorkerTaskPoolStall } from "./worker-task-pool-stall.js";
import { createWorkerTaskPoolWorker, sendWorkerTaskInput } from "./worker-task-pool-worker.js";
import type {
  OwnedWorkerTask,
  OwnedWorkerTaskOptions,
  WorkerTaskResponse,
  RetainedWorkerTask,
  WorkerTaskPoolDispatch,
  Slot,
  Task,
  WorkerTaskInput,
  WorkerTaskOptions,
  WorkerTaskPoolOptions,
  WorkerTaskPoolOwnerOptions,
} from "./worker-task-pool.types.js";

const runInWorkerPoolContext = AsyncLocalStorage.snapshot();
const memoryPressure = channel("openclaw.memory.critical");

type WorkerReply<Output> = { status: "ok"; value: Output } | { status: "failed"; error: string };
export class WorkerTaskPoolCore<Input, Output> {
  private readonly slots = new Set<Slot<Input, Output>>();
  private readonly ownedTasks = new Set<Task<Input, Output>>();
  private readonly resourceClosures = new WeakMap<WorkerLifecycle, { pending: number }>();
  private readonly ownedSettlement: OwnedWorkerTaskSettlement<Input, Output> = {
    cancel: (task) => this.cancel(task, new WorkerTaskError("worker task closed", "unavailable")),
    detach: (task) => {
      if (task.slot?.task === task) {
        task.slot.task = undefined;
        this.activeTasks--;
      }
    },
    retire: (slot) => this.retirement.startRetire(slot),
    release: (task, slot) => {
      if (!this.ownedTasks.delete(task)) {
        return;
      }
      this.releaseAdmission(task);
      task.runInContext = runInWorkerPoolContext;
      this.dispatch();
      if (slot && !task.owner?.retire && !slot.task && !slot.retiring) {
        this.idle(slot);
      }
    },
  };
  private readonly completion: WorkerTaskCompletion<Input, Output> = {
    preparationCleanups: new Map(),
    releaseAdmission: (task) => this.releaseAdmission(task),
    releaseCompute: (permit) => this.computeCapacity!.release(permit),
    diagnostics: () => ({
      worker: this.options.workerUrl.pathname.split("/").at(-1),
      ...(this.publicDispatch?.getSnapshot() ?? this.getSnapshot()),
      pendingBytes: this.admission.pendingBytes,
    }),
  };
  private readonly retirement;
  private readonly stall;
  private readonly queue: Task<Input, Output>[] = [];
  private readonly bootstrap = createWorkerTaskPoolBootstrap(
    this.slots,
    this.queue,
    (task, error) => this.finish(task, error),
  );
  private readonly maxWorkers: number;
  private readonly observeTask;
  private readonly admission: WorkerTaskAdmission;
  private readonly memory;
  private workers = 0;
  private workersCreated = 0;
  private activeTasks = 0;
  private readonly computeCapacity: WorkerComputeCapacity | undefined;
  private readonly resumeCompute = () => this.dispatch();
  private closedError?: Error;
  private nextTaskId = 0;
  private readonly retireIdleOnPressure = (critical: unknown) =>
    this.retirement.retireIdle(this.resourceClosures, critical === true);
  private readonly expireTasks = () => expireWorkerTasks(this.queue, this.slots, this.timeout);

  constructor(
    private readonly options: WorkerTaskPoolOptions<Output>,
    private readonly host: WorkerTaskHost,
    private readonly publicDispatch?: WorkerTaskPoolDispatch,
    private readonly ownerOptions: WorkerTaskPoolOwnerOptions = {},
  ) {
    this.observeTask = host.createTaskObserver?.(options.workerUrl);
    this.maxWorkers = host.maxWorkers ?? options.maxWorkers ?? availableParallelism();
    if (!Number.isSafeInteger(this.maxWorkers) || this.maxWorkers < 1) {
      throw new RangeError("maxWorkers must be a positive safe integer");
    }
    this.memory = createWorkerTaskPoolMemory(this.maxWorkers, () =>
      host.createMemoryBudget?.(this, options.workerUrl, this.maxWorkers),
    );
    this.computeCapacity = options.sharedCompute ? host.computeCapacity : undefined;
    this.admission = new WorkerTaskAdmission(
      options.maxPendingTasks ?? DEFAULT_WORKER_PENDING_TASKS,
      options.maxPendingBytes ?? DEFAULT_WORKER_PENDING_BYTES,
      this.computeCapacity,
    );
    this.retirement = createWorkerTaskPoolRetirement({
      slots: this.slots,
      options,
      retainOneIdleWorker: ownerOptions.retainOneIdleWorker,
      runInContext: runInWorkerPoolContext,
      dispatch: () => this.dispatch(),
      onRotationComplete: () => {
        this.bootstrap.reset();
        options.onRotationComplete?.();
      },
      serviceDeadlines: this.expireTasks,
      markWorkerRetirement: (worker, reason) => host.workerRetiring(worker, reason),
      serviceHost: host,
    });
    this.stall = createWorkerTaskPoolStall({
      slots: this.slots,
      policy: ownerOptions.stalledTasks,
      runInContext: runInWorkerPoolContext,
      dispatch: () => this.dispatch(),
    });
    host.pools.register(this, options.workerUrl);
  }

  run(input: WorkerTaskInput<Input>, options: WorkerTaskOptions<Input>): Promise<Output> {
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    return this.enqueue(input, options, false).promise;
  }

  runTask(
    input: WorkerTaskInput<Input>,
    options: OwnedWorkerTaskOptions<Input>,
  ): OwnedWorkerTask<Output> {
    const task = this.enqueue(input, options, true);
    return {
      result: task.promise,
      close: (closeOptions) =>
        joinOwnedWorkerTask(task, this.ownedSettlement, closeOptions?.retire === true),
    };
  }

  startTask(
    input: WorkerTaskInput<Input>,
    options: OwnedWorkerTaskOptions<Input>,
  ): RetainedWorkerTask<Output> {
    if (!this.ownerOptions.retainedTransport) {
      throw new WorkerTaskError(
        "Retained tasks require their native lifetime transport",
        "unavailable",
      );
    }
    const task = this.enqueue(input, options, true);
    return retainWorkerTask(task, this.ownedSettlement, () => this.service());
  }

  private service(): void {
    serviceNativeWorkerPass(this.host, this.slots);
    this.expireTasks();
    this.retirement.service();
    for (const task of Array.from(this.ownedTasks)) {
      task.owner?.closing?.service();
    }
    this.dispatch();
  }

  private enqueue(
    input: WorkerTaskInput<Input>,
    options: OwnedWorkerTaskOptions<Input>,
    owned: boolean,
  ): Task<Input, Output> {
    const inputBytes = options.inputBytes ?? 0;
    const completion = createRetainedOperation<Output>(() => this.service(), {
      observeRejection: this.ownerOptions.retainedTransport === true,
    });
    const task: Task<Input, Output> = {
      promise: completion.operation.result,
      resolve: completion.resolve,
      reject: completion.reject,
      read: () => completion.operation.read(),
      id: ++this.nextTaskId,
      runInContext: captureWorkerTaskContext(),
      controller: undefined,
      inputConsumed: false,
      progressNotified: false,
      executionNotified: false,
      exchangeSequence: 0,
      input,
      options: { ...options },
      abort: () => {
        if (task.slot && task.options.signal?.reason instanceof WorkerTaskQueueAbortError) {
          if (task.preparedAt === undefined) {
            this.finish(task, task.options.signal.reason);
          } else {
            task.options.signal = undefined;
          }
          return;
        }
        const error = toErrorObject(task.options.signal?.reason, "worker task aborted");
        if (
          task.owner &&
          task.slot?.worker &&
          !task.options.onRequest &&
          !task.options.onRequestSync &&
          !task.options.onNotification
        ) {
          const reader = this.host.sharedReader?.(task.slot.worker);
          reader?.service();
          if (reader && task.preparation) {
            this.finish(task, error);
            return;
          }
        }
        this.cancel(task, error);
      },
      done: false,
      admitted: false,
      ...(owned ? { owner: { closed: false, retire: false } } : {}),
      inputBytes,
      enqueuedAt: performance.now(),
      transferMs: 0,
      hostWaitMs: 0,
    };
    if (owned) {
      this.ownedTasks.add(task);
    }
    const unavailable = this.closedError ?? this.bootstrap.admissionError;
    if (unavailable || !Number.isSafeInteger(inputBytes) || inputBytes < 0) {
      this.finish(
        task,
        unavailable ?? new RangeError("inputBytes must be a nonnegative safe integer"),
      );
      return task;
    }
    const refusal = this.admission.admitTask(task, () =>
      this.host.describeTask?.(this.options.workerUrl, undefined, options.diagnosticOperation),
    );
    if (refusal) {
      this.finish(task, refusal);
      return task;
    }
    task.observation = this.observeTask?.(task.options.diagnosticOperation);
    armWorkerTaskTimeout(task, options.timeoutMs, this.timeout, "enqueue");
    options.signal?.addEventListener("abort", task.abort, { once: true });
    enqueueWorkerTask(this.queue, task);
    if (options.signal?.aborted) {
      task.abort();
    } else {
      this.dispatch();
      if (options.waitForCapacity === false && !task.slot && !task.done) {
        this.cancel(
          task,
          new WorkerTaskError("worker task cannot dispatch immediately", "overloaded"),
        );
      }
    }
    return task;
  }

  get isClosed(): boolean {
    return this.closedError !== undefined;
  }

  getSnapshot() {
    return {
      maxWorkers: this.maxWorkers,
      workers: this.workers,
      workersCreated: this.workersCreated,
      activeTasks: this.activeTasks,
      pendingTasks: this.admission.pendingTasks,
    };
  }

  getAdmissionSnapshot() {
    return { tasks: this.admission.pendingTasks, inputBytes: this.admission.pendingBytes };
  }

  retryFailedRetirements = () => this.retirement.retryFailedRetirements();

  startCloseResources(key?: string): RetainedOperation<void> {
    return startCloseWorkerPoolResources(
      this.slots,
      this.resourceClosures,
      { retire: (slot) => this.ownedSettlement.retire(slot), fail: this.fail.bind(this) },
      runInWorkerPoolContext,
      key,
      this.ownerOptions,
      this.host.observeResourceReply,
    );
  }

  rotate(): Promise<void> {
    return this.startRotate().result;
  }

  startRotate(): RetainedOperation<void> {
    this.computeCapacity?.remove(this.resumeCompute);
    return this.retirement.startRotate();
  }

  close(
    error: Error = new WorkerTaskError("worker task pool closed", "unavailable"),
    reason: WorkerRetirementReason = "closed",
  ): Promise<void> {
    this.closedError ??= error;
    this.admission.close();
    memoryPressure.unsubscribe(this.retireIdleOnPressure);
    this.computeCapacity?.remove(this.resumeCompute);
    for (const task of this.queue.splice(0)) {
      this.finish(task, this.closedError);
    }
    for (const slot of this.slots) {
      if (slot.worker) {
        this.host.workerRetiring(slot.worker, reason);
      }
      if (slot.task && !slot.task.owner) {
        this.finish(slot.task, this.closedError, undefined, true);
      }
    }
    const tasks = [...this.ownedTasks];
    const ownedSlots = new Set(
      tasks.flatMap((task) => (task.slot?.task === task ? [task.slot] : [])),
    );
    const owned = tasks.map((task) => joinOwnedWorkerTask(task, this.ownedSettlement, true));
    const unowned = [...this.slots].filter((slot) => !ownedSlots.has(slot));
    const closures = [...owned, ...unowned.map((slot) => this.retirement.retire(slot, reason))];
    return this.host.pools.close(this, closures, () =>
      joinWorkerTaskPreparationCleanups(this.completion, this.retirement.joinArtifacts()),
    );
  }

  prewarm(affinityKey?: string): void {
    if (
      !this.computeCapacity ||
      this.closedError ||
      !this.retirement.dispatchAllowed ||
      this.bootstrap.error() ||
      this.options.prepareWorker ||
      this.host.requiresReady ||
      this.queue.length ||
      this.slots.size >= this.maxWorkers
    ) {
      return;
    }
    for (const slot of this.slots) {
      if (
        (affinityKey === undefined || slot.affinityKey === affinityKey) &&
        !slot.retiring &&
        !slot.retirementFailed
      ) {
        return;
      }
    }
    this.memory.sync(this.slots.size, false);
    const budget = this.memory.budget;
    if (budget && (affinityKey !== undefined || this.slots.size >= budget.floor)) {
      return;
    }
    const slot: Slot<Input, Output> = {
      affinityKey,
      nativeSections: createWorkerNativeSectionState(),
    };
    this.slots.add(slot);
    try {
      this.createWorker(slot);
      this.idle(slot);
    } catch (error) {
      this.fail(slot, toErrorObject(error, "worker prewarm failed"), true);
    }
  }

  private dispatch(): void {
    if (!this.slots.size) {
      memoryPressure.unsubscribe(this.retireIdleOnPressure);
    }
    if (!this.queue.length || this.closedError || !this.retirement.dispatchAllowed) {
      this.computeCapacity?.remove(this.resumeCompute);
      this.stall.stop();
    }
    this.memory.sync(this.slots.size, this.closedError !== undefined);
    while (!this.closedError && this.retirement.dispatchAllowed && this.queue.length) {
      const nextTask = this.queue[0]!;
      const workerLimit = this.memory.workerLimit(
        nextTask,
        this.activeTasks,
        this.stall.extraWorkers(),
      );
      const affinityKey = nextTask.options.affinityKey;
      let slot: Slot<Input, Output> | undefined;
      if (affinityKey && this.activeTasks < workerLimit) {
        for (const candidate of this.slots) {
          if (
            candidate.affinityKey === affinityKey &&
            candidate.worker &&
            !candidate.task &&
            !candidate.retiring &&
            !candidate.retirementFailed
          ) {
            slot = candidate;
            break;
          }
        }
      }
      slot ??= this.activeTasks < workerLimit ? this.retirement.preferredIdle : undefined;
      slot ??= [...this.slots].find(
        (entry) =>
          this.activeTasks < workerLimit &&
          !entry.task &&
          !entry.retiring &&
          !entry.retirementFailed &&
          (!this.bootstrap.error() || entry.worker),
      );
      if (!slot) {
        const constructionBlocked = this.bootstrap.error();
        if (constructionBlocked) {
          this.bootstrap.rejectQueued();
        }
        if (constructionBlocked || this.slots.size >= workerLimit) {
          let contenders = this.queue.length;
          for (const occupied of this.slots) {
            if (
              occupied.task?.exchange &&
              !occupied.task.exchange.sent &&
              !occupied.task.exchange.pressure.signal.aborted &&
              contenders-- > 0
            ) {
              occupied.task.exchange.pressure.abort();
            }
          }
          this.stall.watch();
          return;
        }
      }
      if (this.computeCapacity && !nextTask.options.pointRead) {
        const permit = this.computeCapacity.acquire(this.resumeCompute, () => {
          if (
            nextTask.exchange &&
            !nextTask.exchange.sent &&
            !nextTask.exchange.pressure.signal.aborted
          ) {
            nextTask.runInContext(() => nextTask.exchange?.pressure.abort());
            return true;
          }
          return false;
        });
        if (!permit) {
          return;
        }
        nextTask.computePermit = permit;
      }
      if (!slot) {
        slot = { nativeSections: createWorkerNativeSectionState() };
        this.slots.add(slot);
      }
      this.retirement.clearIdle(slot);
      if (affinityKey) {
        slot.affinityKey = affinityKey;
      }
      const task = this.queue.shift()!;
      this.memory.dispatched(task, this.slots.size);
      slot.task = task;
      this.activeTasks++;
      task.slot = slot;
      task.startedAt = performance.now();
      slot.occupiedSince = task.startedAt;
      armWorkerTaskTimeout(task, task.options.timeoutMs, this.timeout, "dispatch");
      task.observation?.started();
      task.runInContext(() => {
        try {
          slot.worker?.ref();
        } catch (error) {
          this.fail(slot, toErrorObject(error, "worker reference failed"));
          return;
        }
        prepareWorkerTaskInput(
          task,
          (input) => {
            task.diagnosticLabel = this.host.describeTask?.(
              this.options.workerUrl,
              input,
              task.options.diagnosticOperation,
            );
            sendWorkerTaskInput({
              slot,
              task,
              input,
              host: this.host,
              bootstrapError: this.bootstrap.error,
              createWorker: () => this.createWorker(slot),
              fail: (error, nativeFailure) =>
                this.fail(
                  slot,
                  workerTaskUnavailableError(slot, String(error), error),
                  nativeFailure,
                ),
              refuse: (error) => this.finish(task, error, undefined, true),
            });
          },
          (error) => this.finish(task, toErrorObject(error, "worker task preparation failed")),
          !slot.worker && this.options.prepareWorker
            ? () => runInWorkerPoolContext(() => this.host.prepareResources())
            : undefined,
        );
      });
    }
  }

  private createWorker(slot: Slot<Input, Output>): WorkerLifecycle {
    if ((this.options.idleTimeoutMs ?? 60_000) > 0) {
      memoryPressure.unsubscribe(this.retireIdleOnPressure);
      memoryPressure.subscribe(this.retireIdleOnPressure);
    }
    return createWorkerTaskPoolWorker({
      slot,
      options: this.options,
      host: this.host,
      runInContext: runInWorkerPoolContext,
      preferShared: this.retirement.preferShared,
      onStarted: (worker) => {
        this.workers++;
        this.workersCreated++;
        this.host.workerStarted(worker, this, this.maxWorkers, this.options, this.ownerOptions);
      },
      onMessage: (message) => this.receive(slot, message),
      onFailure: (error, nativeFailure) => this.fail(slot, error, nativeFailure),
      onExit: (code, counted) => {
        if (counted) {
          this.workers--;
        }
        const error = workerTaskUnavailableError(slot, `worker exited with code ${code}`);
        this.fail(slot, error, true);
      },
    });
  }

  private receive(slot: Slot<Input, Output>, message: unknown): void {
    if (slot.retiring) {
      return;
    }
    const task = slot.task;
    if (
      task &&
      isRecord(message) &&
      (message.status === "request" ||
        message.status === "consumed" ||
        message.status === "notification")
    ) {
      try {
        this.receiveExchange(slot, task, message);
      } catch (error) {
        this.fail(slot, toErrorObject(error, "worker consumption callback failed"));
      }
      return;
    }
    const abortedRead =
      task?.owner &&
      task.options.signal?.aborted &&
      slot.worker &&
      this.host.sharedReader?.(slot.worker)
        ? toErrorObject(task.options.signal.reason, "worker task aborted")
        : undefined;
    if (
      !task ||
      !isRecord(message) ||
      ((abortedRead ||
        task.options.onRequest ||
        task.options.onRequestSync ||
        message.taskId !== undefined) &&
        message.taskId !== task.id) ||
      (message.status !== "ok" && message.status !== "failed")
    ) {
      this.fail(slot, new WorkerTaskError("invalid worker task response", "unavailable"));
      return;
    }
    // SAFETY: The private worker entry owns Output; the transport discriminant is checked above.
    const reply = message as WorkerReply<Output>;
    const retainInput = Boolean(
      task.exchange || (task.options.onInputConsumed && !task.inputConsumed),
    );
    if (reply.status === "failed") {
      this.finish(
        task,
        abortedRead ?? new WorkerTaskError(reply.error, "failed"),
        undefined,
        retainInput,
      );
      return;
    }
    try {
      this.options.validateResult?.(reply.value);
    } catch (error) {
      this.fail(slot, toErrorObject(error, "worker result validation failed"));
      return;
    }
    this.finish(task, abortedRead, abortedRead ? undefined : reply.value, retainInput);
  }

  private receiveExchange(
    slot: Slot<Input, Output>,
    task: Task<Input, Output>,
    message: Record<string, unknown>,
  ): void {
    if (message.taskId !== task.id) {
      this.fail(slot, new WorkerTaskError("stale worker exchange", "unavailable"));
      return;
    }
    if (message.status === "notification") {
      task.progressNotified = true;
      task.options.onNotification?.(message.value);
      return;
    }
    if (message.status === "consumed") {
      if (message.id === 0 && !task.inputConsumed) {
        task.inputConsumed = true;
        const release = task.options.onInputConsumed;
        task.options.onInputConsumed = undefined;
        release?.();
      } else if (task.exchange?.sent && message.id === task.exchange.id) {
        const release = task.exchange.onConsumed;
        task.exchange = undefined;
        release?.();
      } else {
        this.fail(slot, new WorkerTaskError("invalid worker consumption receipt", "unavailable"));
      }
      return;
    }
    if (
      (!task.options.onRequest && !task.options.onRequestSync) ||
      task.exchange ||
      !Number.isSafeInteger(message.id) ||
      message.id !== task.exchangeSequence + 1
    ) {
      this.fail(slot, new WorkerTaskError("invalid worker exchange", "unavailable"));
      return;
    }
    if (task.options.hostTimeout === "owner") {
      clearTimeout(task.timer);
      task.deadline = undefined;
    }
    const exchange = createWorkerHostExchange(task, message.value);
    task.hostWaitStartedAt = performance.now();
    this.dispatch();
    this.computeCapacity?.requestCheckpoints();
    const accept = (response: WorkerTaskResponse) => {
      if (!task.done && task.deadline !== undefined && performance.now() >= task.deadline) {
        this.timeout(task);
      }
      if (task.done || slot.task !== task || slot.retiring) {
        const release = () => {
          try {
            task.runInContext(() => response.onConsumed?.());
          } catch {}
        };
        if (this.slots.has(slot)) {
          (slot.completions ??= []).push(release);
        } else {
          release();
        }
        return;
      }
      finishWorkerTaskWaits(task);
      exchange.onConsumed = response.onConsumed;
      exchange.sent = true;
      armWorkerTaskTimeout(task, response.timeoutMs, this.timeout);
      try {
        slot.worker!.postMessage(
          {
            taskId: task.id,
            responseId: exchange.id,
            input: response.input,
          },
          response.transferList,
        );
      } catch (error) {
        this.fail(slot, toErrorObject(error, "worker response delivery failed"));
      }
    };
    const reject = (error: unknown) => {
      if (!task.done && slot.task === task) {
        this.fail(slot, toErrorObject(error, "worker host exchange failed"));
      }
    };
    dispatchOwnedWorkerRequest(task, slot, message.value, exchange, {
      accept,
      reject,
    });
  }

  private readonly timeout = (task: Task<Input, Output>): void => {
    if (task.done) {
      return;
    }
    this.cancel(task, workerTaskTimeoutError(task.exchange, this.options.workerUrl));
  };

  private cancel(task: Task<Input, Output>, error: Error): void {
    if (task.done) {
      return;
    }
    if (task.slot) {
      if (task.slot.worker) {
        this.host.workerRetiring(task.slot.worker, "cancelled");
      }
      if (task.owner) {
        this.finish(task, error, undefined, true);
      } else {
        this.fail(task.slot, error);
      }
    } else {
      this.queue.splice(this.queue.indexOf(task), 1);
      this.finish(task, error);
    }
  }

  private fail(slot: Slot<Input, Output>, error: Error, nativeFailure?: true | "resource"): void {
    if (slot.retiring) {
      return;
    }
    if (
      nativeFailure &&
      slot.ready === false &&
      !(slot.worker && this.host.stoppedByCoTenant?.(slot.worker))
    ) {
      this.bootstrap.fail(error);
    }
    if (slot.worker) {
      this.host.workerRetiring(slot.worker, "failure");
    }
    if (slot.task?.owner) {
      if (slot.task.done) {
        if (!slot.task.owner.retire) {
          void closeOwnedWorkerTask(slot.task, this.ownedSettlement, true).catch(() => undefined);
        }
      } else {
        this.finish(slot.task, error, undefined, nativeFailure ?? true);
      }
    } else if (this.options.restartOnError === false) {
      if (nativeFailure === "resource" && slot.task) {
        this.closedError ??= error;
        this.finish(slot.task, error, undefined, "resource");
      }
      void (this.publicDispatch?.close(error) ?? this.close(error)).catch(() => undefined);
    } else if (slot.task) {
      this.finish(slot.task, error, undefined, nativeFailure ?? true);
    } else {
      void this.retirement.retire(slot, "failure").catch(() => undefined);
    }
  }

  private finish(
    task: Task<Input, Output>,
    error?: Error,
    value?: Output,
    retire: boolean | "resource" = false,
  ): void {
    if (task.done) {
      return;
    }
    const { slot, complete, resolveFailure } = createWorkerTaskCompletion(
      task,
      this.completion,
      error,
      value,
      { budget: this.memory.budget, retire },
    );
    if (task.owner) {
      if (!error) {
        // SAFETY: A validated successful reply supplies Output; custody remains held separately.
        task.resolve(value as Output);
      } else if (!resolveFailure || task.preparation) {
        task.reject(resolveFailure?.() ?? error);
      }
      if (error || retire) {
        void closeOwnedWorkerTask(task, this.ownedSettlement).catch(() => undefined);
      }
      return;
    }
    if (slot) {
      slot.task = undefined;
      this.activeTasks--;
      if (retire) {
        (slot.completions ??= []).push(complete);
        void this.retirement
          .retire(slot, "failure")
          .catch((failure: unknown) =>
            task.reject(workerTaskRetirementError(resolveFailure?.() ?? error, failure)),
          );
        return;
      }
    }
    complete();
    this.dispatch();
    if (slot && !slot.task && !slot.retiring) {
      this.idle(slot);
    }
  }

  private releaseAdmission(task: Task<Input, Output>): void {
    if (task.admitted) {
      task.admitted = false;
      this.admission.finish(task.inputBytes);
    }
  }

  private idle(slot: Slot<Input, Output>): void {
    slot.occupiedSince = undefined;
    if (slot.worker && !this.resourceClosures.get(slot.worker)?.pending) {
      slot.worker.unref();
    }
    this.retirement.idle(slot);
  }
}
