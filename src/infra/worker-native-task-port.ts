import { receiveMessageOnPort, type MessagePort, type Transferable } from "node:worker_threads";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { materializeErrorStack } from "./error-graph-internal.js";
import { runWithMainThreadTask } from "./main-thread-stall.js";
import { observeWorkerMessage, workerMessagePayloadBytes } from "./worker-message-metrics.js";
import { nativePortIsOpen } from "./worker-native-port.js";

type TaskPortMessage = { type: "message"; value: unknown } | { type: "messageerror"; error: Error };

const TASK_PORT_DRAIN_BUDGET_MS = 50;

export class NativeWorkerTaskPort {
  private readonly pending: TaskPortMessage[] = [];
  private readonly readMessage = () => receiveMessageOnPort(this.port);
  private started = false;
  private disposed = false;
  private draining = false;
  private continuation?: NodeJS.Immediate;
  private portClosed = false;
  failure?: Error;

  constructor(
    private readonly port: MessagePort,
    private readonly callbacks: {
      message(value: unknown): void;
      messageerror(error: Error): void;
      unavailable(): void;
    },
  ) {
    port.on("message", this.receive);
    port.on("messageerror", this.receiveError);
    port.on("close", this.closed);
    port.unref();
  }

  private readonly receive = (value: unknown) => {
    observeWorkerMessage(value, "from_worker");
    this.pending.push({ type: "message", value });
    this.drain();
  };

  private readonly receiveError = (error: Error) => {
    this.pending.push({ type: "messageerror", error });
    this.drain();
  };

  private readonly closed = () => {
    this.portClosed = true;
    clearImmediate(this.continuation);
    this.continuation = undefined;
    this.drain();
    this.fail(new Error("Native worker task channel closed"));
  };

  private fail(error: Error): void {
    if (this.disposed || this.failure) {
      return;
    }
    materializeErrorStack(error);
    this.failure = error;
    this.callbacks.unavailable();
  }

  start(): void {
    this.started = true;
  }

  private scheduleDrain(): void {
    if (this.disposed || this.continuation) {
      return;
    }
    this.continuation = setImmediate(() => {
      this.continuation = undefined;
      this.drain();
    });
  }

  drain(): void {
    if (this.disposed || !this.started || this.draining || this.continuation) {
      return;
    }
    this.draining = true;
    const deadline = performance.now() + TASK_PORT_DRAIN_BUDGET_MS;
    try {
      for (;;) {
        const buffered = this.pending.shift();
        if (buffered) {
          if (buffered.type === "message") {
            this.callbacks.message(buffered.value);
          } else {
            this.callbacks.messageerror(buffered.error);
          }
        } else {
          if (this.portClosed || this.failure) {
            return;
          }
          let next: ReturnType<typeof receiveMessageOnPort>;
          try {
            next = runWithMainThreadTask("worker:message-decode", this.readMessage);
          } catch (error) {
            this.fail(toErrorObject(error, "Native worker task channel observation failed"));
            return;
          }
          if (!next) {
            return;
          }
          observeWorkerMessage(next.message, "from_worker");
          this.callbacks.message(next.message);
        }
        if (this.disposed) {
          return;
        }
        if (!this.portClosed && performance.now() >= deadline) {
          this.scheduleDrain();
          return;
        }
      }
    } finally {
      this.draining = false;
    }
  }

  service(): void {
    this.drain();
    if (this.disposed || this.failure) {
      return;
    }
    if (this.portClosed) {
      this.fail(new Error("Native worker task channel closed"));
      return;
    }
    let open: boolean;
    try {
      open = nativePortIsOpen(this.port);
    } catch (error) {
      this.fail(toErrorObject(error, "Native worker task channel observation failed"));
      return;
    }
    if (!open) {
      this.portClosed = true;
      this.fail(new Error("Native worker task channel closed"));
    }
  }

  assertAvailable(): void {
    if (this.failure) {
      throw this.failure;
    }
    if (this.disposed || this.portClosed) {
      throw new Error("Native worker task channel is closed");
    }
  }

  postMessage(value: unknown, transferList: Transferable[]): void {
    this.assertAvailable();
    const bytes = workerMessagePayloadBytes(value);
    this.port.postMessage(value, transferList);
    observeWorkerMessage(value, "to_worker", "other", bytes ?? null);
  }

  close(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    clearImmediate(this.continuation);
    this.continuation = undefined;
    this.pending.length = 0;
    this.port.off("message", this.receive);
    this.port.off("messageerror", this.receiveError);
    this.port.off("close", this.closed);
    this.port.close();
  }
}
