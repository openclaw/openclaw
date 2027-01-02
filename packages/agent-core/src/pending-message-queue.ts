import { separateRequestInputs } from "./internal-hooks.js";
import { isOpenClawSystemUpdateMessage } from "./operator-messages.js";
import type { AgentMessage, QueueMode } from "./types.js";

/** `after-tool` ends waits but not commands; `after-step` lets the whole tool batch finish. */
export type SteeringTiming = "after-tool" | "after-step";

export class PendingMessageQueue {
  private messages: AgentMessage[] = [];
  onChange: (() => void) | undefined;
  private readonly inputListeners = new Set<
    (message: AgentMessage, timing?: SteeringTiming) => void
  >();
  private readonly timings = new WeakMap<AgentMessage, SteeringTiming>();
  private readonly submitted = new Map<AgentMessage, boolean>();
  private inFlight: AgentMessage[] = [];
  private cancelled = new WeakSet<AgentMessage>();
  private canJoinLastBatch = true;
  public mode: QueueMode;

  constructor(mode: QueueMode) {
    this.mode = mode;
  }

  enqueue(message: AgentMessage): void {
    this.admit(message)();
  }

  admit(message: AgentMessage, timing?: SteeringTiming): () => void {
    this.messages.push(message);
    if (timing) {
      this.timings.set(message, timing);
    } else {
      this.timings.delete(message);
    }
    return () => {
      const errors: unknown[] = [];
      const listeners =
        !timing && this.onChange
          ? [this.onChange, ...this.inputListeners]
          : [...this.inputListeners];
      for (const listener of listeners) {
        try {
          listener(message, timing);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, "Steering notifications failed");
      }
    };
  }

  subscribe(listener: (message: AgentMessage, timing?: SteeringTiming) => void): () => void {
    this.inputListeners.add(listener);
    return () => {
      this.inputListeners.delete(listener);
    };
  }

  peek(): readonly AgentMessage[] {
    const messages = (this.inFlight.length > 0 ? this.inFlight : this.messages).filter(
      (message) => !isOpenClawSystemUpdateMessage(message),
    );
    const boundary = messages.findIndex(
      (message) => this.timings.get(message) === "after-tool" || separateRequestInputs.has(message),
    );
    const ready = boundary < 0 ? messages : messages.slice(0, boundary);
    // Input that waits for the step cannot interrupt a command, only join input that can.
    if (ready.every((message) => this.timings.get(message) === "after-step")) {
      return [];
    }
    return this.mode === "all" ? ready : ready.slice(0, 1);
  }

  reserve(messages: readonly AgentMessage[], claimed = false): () => void {
    for (const message of messages) {
      this.submitted.set(message, claimed);
    }
    return () => {
      for (const message of messages) {
        this.submitted.delete(message);
      }
    };
  }

  hasItems(): boolean {
    return this.messages.some((message) => !isOpenClawSystemUpdateMessage(message));
  }

  hasPending(predicate: (message: AgentMessage) => boolean): boolean {
    const matches = (message: AgentMessage) =>
      !this.submitted.has(message) && !this.cancelled.has(message) && predicate(message);
    return this.messages.some(matches) || this.inFlight.some(matches);
  }

  hasUndeliveredInput(): boolean {
    if (!this.interruptsStep()) {
      return false;
    }
    const input = (message: AgentMessage) =>
      !isOpenClawSystemUpdateMessage(message) && !this.cancelled.has(message);
    const held = this.inFlight.filter(input);
    if (held.length > 0) {
      return held.some((message) => !this.submitted.has(message));
    }
    const next = this.messages.find(input);
    return next !== undefined && !this.submitted.has(next);
  }

  /** False when only input that waits for the running tool batch is queued. */
  interruptsStep(): boolean {
    const input = [...this.inFlight, ...this.messages].filter(
      (message) => !isOpenClawSystemUpdateMessage(message),
    );
    return (
      input.length === 0 || input.some((message) => this.timings.get(message) !== "after-step")
    );
  }

  drain({ joiningPrompt = false } = {}): AgentMessage[] {
    const input = this.messages.filter((message) => !isOpenClawSystemUpdateMessage(message));
    let count = this.mode === "all" ? input.length : 1;
    const separate = input.findIndex((message) => separateRequestInputs.has(message));
    if (joiningPrompt && separate === 0) {
      return [];
    }
    if (separate >= 0) {
      count = Math.min(count, Math.max(1, separate));
    }
    const boundary = input.findIndex((message) => !this.submitted.has(message));
    if (boundary > 0) {
      count = Math.min(count, boundary);
    }
    this.canJoinLastBatch = separate < 0 && !input.some((message) => this.submitted.has(message));
    return this.drainMatching(count, (message) => !isOpenClawSystemUpdateMessage(message));
  }

  drainLate(): AgentMessage[] {
    return this.mode === "all" && this.canJoinLastBatch ? this.drain({ joiningPrompt: true }) : [];
  }

  drainContext(): AgentMessage[] {
    return this.drainMatching(Infinity, isOpenClawSystemUpdateMessage);
  }

  private drainMatching(
    count: number,
    matches: (message: AgentMessage) => boolean,
  ): AgentMessage[] {
    const drained: AgentMessage[] = [];
    this.messages = this.messages.filter((message) => {
      if (drained.length >= count || !matches(message)) {
        return true;
      }
      drained.push(message);
      return false;
    });
    this.inFlight.push(...drained);
    return drained;
  }

  commit(message: AgentMessage): void {
    this.submitted.delete(message);
    this.cancelled.delete(message);
    const index = this.inFlight.indexOf(message);
    if (index >= 0) {
      this.inFlight.splice(index, 1);
    }
  }

  restore(): void {
    this.messages = [...this.inFlight, ...this.messages];
    this.inFlight = [];
    this.submitted.clear();
  }

  cancelFirst(predicate: (message: AgentMessage) => boolean): AgentMessage | undefined {
    const pendingIndex = this.messages.findIndex(predicate);
    const pendingMessage = this.messages[pendingIndex];
    if (pendingMessage) {
      if (this.submitted.get(pendingMessage)) {
        return undefined;
      }
      return this.messages.splice(pendingIndex, 1)[0];
    }
    const inFlightIndex = this.inFlight.findIndex(predicate);
    const message = this.inFlight[inFlightIndex];
    if (!message || this.submitted.get(message)) {
      return undefined;
    }
    this.inFlight.splice(inFlightIndex, 1);
    this.cancelled.add(message);
    return message;
  }

  consumeCancellation(message: AgentMessage): boolean {
    return this.cancelled.delete(message);
  }

  clear(): void {
    this.messages = this.messages.filter((message) => this.submitted.has(message));
    this.inFlight = this.inFlight.filter((message) => this.submitted.has(message));
    this.cancelled = new WeakSet<AgentMessage>();
  }
}
