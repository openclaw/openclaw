import type { AgentMessage } from "../runtime/index.js";

const queuedUserMessageRetirements = new WeakMap<AgentMessage, () => boolean>();

export function registerQueuedUserMessageRetirement(
  message: AgentMessage,
  retire: () => boolean,
): void {
  queuedUserMessageRetirements.set(message, retire);
}

export function retireQueuedUserMessage(message: AgentMessage): boolean {
  const retire = queuedUserMessageRetirements.get(message);
  if (!retire) {
    return false;
  }
  queuedUserMessageRetirements.delete(message);
  return retire();
}
