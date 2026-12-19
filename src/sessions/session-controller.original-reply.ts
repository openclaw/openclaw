import type { ReplyOperation } from "./session-controller.contracts.js";

const steered = new WeakSet<ReplyOperation>();
const handedOff = new WeakSet<ReplyOperation>();

export function noteSteeringHandoff(operation: ReplyOperation): void {
  handedOff.add(operation);
}

export function retainsOriginalReplySource(operation: ReplyOperation): boolean {
  return !handedOff.has(operation) && !steered.has(operation);
}

export function noteSteeredReplyInput(operation: ReplyOperation): void {
  steered.add(operation);
}

export function hasSteeredReplyInput(operation: ReplyOperation): boolean {
  return steered.has(operation);
}

export function markOriginalSourceReplyDelivered(operation: ReplyOperation): boolean {
  if (steered.has(operation)) {
    return false;
  }
  operation.markSourceReplyDelivered();
  return true;
}
