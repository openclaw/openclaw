import { AsyncLocalStorage } from "node:async_hooks";

export type InterruptibleToolCall = { toolCallId: string; toolName: string };

export type ToolInterruptionStatus = {
  interruptible: InterruptibleToolCall[];
  blocked: InterruptibleToolCall[];
};

export type ToolInterruptionResult = {
  status: "interrupted" | "idle" | "blocked";
  tools: InterruptibleToolCall[];
};

export const USER_TOOL_INTERRUPTION_MESSAGE = "Interrupted by a new message.";

export class ToolInterruptedByUser extends Error {
  constructor() {
    super(USER_TOOL_INTERRUPTION_MESSAGE);
    this.name = "ToolInterruptedByUser";
  }
}

type ToolCallEntry = InterruptibleToolCall & {
  controller?: AbortController;
  held?: { interrupted: boolean };
};

const currentHold = new AsyncLocalStorage<() => () => void>();

export function holdUserInterruption(): () => void {
  return currentHold.getStore()?.() ?? (() => {});
}

export class ToolInterruptions {
  private readonly calls = new Set<ToolCallEntry>();
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish() {
    for (const listener of this.listeners) {
      listener();
    }
  }

  register(call: { id: string; name: string }, supported: boolean, runSignal?: AbortSignal) {
    const controller = supported ? new AbortController() : undefined;
    const entry: ToolCallEntry = {
      toolCallId: call.id,
      toolName: call.name,
    };
    this.calls.add(entry);
    this.publish();
    const hold = () => {
      if (!entry.controller) {
        return () => {};
      }
      const held = { interrupted: false };
      entry.controller = undefined;
      entry.held = held;
      this.publish();
      return () => {
        entry.controller = controller;
        entry.held = undefined;
        this.publish();
        if (held.interrupted) {
          controller?.abort(new ToolInterruptedByUser());
        }
      };
    };
    return {
      run: <T>(execute: () => T): T => currentHold.run(hold, execute),
      ready: (safe: boolean) => {
        if (safe) {
          entry.controller = controller;
          this.publish();
        }
      },
      signal: controller
        ? runSignal
          ? AbortSignal.any([runSignal, controller.signal])
          : controller.signal
        : runSignal,
      get interrupted() {
        return controller?.signal.aborted === true;
      },
      dispose: () => {
        if (this.calls.delete(entry)) {
          this.publish();
        }
      },
    };
  }

  status(): ToolInterruptionStatus {
    const result: ToolInterruptionStatus = { interruptible: [], blocked: [] };
    for (const { controller, toolCallId, toolName } of this.calls) {
      result[controller ? "interruptible" : "blocked"].push({ toolCallId, toolName });
    }
    return result;
  }

  interrupt(): ToolInterruptionResult {
    const { interruptible } = this.status();
    for (const { controller, held } of this.calls) {
      controller?.abort(new ToolInterruptedByUser());
      if (held) {
        held.interrupted = true;
      }
    }
    return { status: interruptible.length ? "interrupted" : "idle", tools: interruptible };
  }
}
