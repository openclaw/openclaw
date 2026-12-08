import type { ReplyOperation } from "./session-controller.contracts.js";

const steered = new WeakSet<ReplyOperation>();

export function noteSteeredReplyInput(operation: ReplyOperation): void {
  steered.add(operation);
}

/** Human input already joined this turn through native steering. */
export function hasSteeredReplyInput(operation: ReplyOperation): boolean {
  return steered.has(operation);
}

/** A result produced for the original input cannot answer a subsequently admitted steer. */
export function markOriginalSourceReplyDelivered(operation: ReplyOperation): boolean {
  if (steered.has(operation)) {
    return false;
  }
  operation.markSourceReplyDelivered();
  return true;
}
