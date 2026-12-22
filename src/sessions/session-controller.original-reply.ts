import type { ReplyOperation } from "./session-controller.contracts.js";

const steered = new WeakSet<ReplyOperation>();
const steerOwner = new WeakMap<ReplyOperation, string | null>();

export function noteSteerSource(operation: ReplyOperation, profileId?: string): void {
  const previous = steerOwner.get(operation);
  steerOwner.set(
    operation,
    previous === undefined || previous === profileId ? (profileId ?? null) : null,
  );
}

export function hasOnlyOwnerInput(operation: ReplyOperation, profileId: string): boolean {
  const owner = steerOwner.get(operation);
  return owner === undefined ? !hasSteeredReplyInput(operation) : owner === profileId;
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
