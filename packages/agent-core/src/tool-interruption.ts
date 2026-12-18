import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentToolPendingInput } from "./tool-execution-context.js";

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

export function isSteeringWait(toolName: string, args: unknown): boolean {
  return (
    toolName === "agents_wait" ||
    (toolName === "process" && asOptionalRecord(args)?.action === "poll")
  );
}

type ActiveCall = InterruptibleToolCall & { controller?: AbortController; wait?: boolean };

export class ToolInterruptions {
  private readonly calls = new Set<ActiveCall>();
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
    const entry: ActiveCall = {
      toolCallId: call.id,
      toolName: call.name,
    };
    this.calls.add(entry);
    this.publish();
    return {
      ready: (safe: boolean, args: unknown, input?: AgentToolPendingInput) => {
        if (safe) {
          entry.wait = isSteeringWait(call.name, args);
          entry.controller = controller;
          this.publish();
          if (entry.wait && input?.hasPending("wait")) {
            controller?.abort(new ToolInterruptedByUser());
          }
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

  interrupt(timing?: "after-tool"): ToolInterruptionResult {
    const interruptible: InterruptibleToolCall[] = [];
    for (const { controller, wait, toolCallId, toolName } of this.calls) {
      if (controller && (!timing || wait)) {
        interruptible.push({ toolCallId, toolName });
        controller.abort(new ToolInterruptedByUser());
      }
    }
    return { status: interruptible.length ? "interrupted" : "idle", tools: interruptible };
  }
}
