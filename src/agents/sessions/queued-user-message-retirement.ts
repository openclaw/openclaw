import type { AgentMessage } from "../runtime/index.js";

type QueuedUserMessage = {
  retire: () => boolean;
  prepare?: (signal: AbortSignal) => Promise<void>;
};
const queuedUserMessageRetirements = new WeakMap<AgentMessage, QueuedUserMessage>();

export function registerQueuedUserMessageRetirement(
  message: AgentMessage,
  retire: () => boolean,
  prepare?: QueuedUserMessage["prepare"],
): void {
  queuedUserMessageRetirements.set(message, { retire, prepare });
}

export function prepareQueuedUserMessage(
  message: AgentMessage,
  signal: AbortSignal,
): Promise<void> | undefined {
  const queued = queuedUserMessageRetirements.get(message);
  const prepare = queued?.prepare;
  if (queued) {
    queued.prepare = undefined;
  }
  return prepare?.(signal);
}

export function retireQueuedUserMessage(message: AgentMessage): boolean {
  const retire = queuedUserMessageRetirements.get(message);
  if (!retire) {
    return false;
  }
  queuedUserMessageRetirements.delete(message);
  return retire.retire();
}
