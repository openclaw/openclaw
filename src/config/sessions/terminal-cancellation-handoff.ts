import type { SessionEntryPatchOperation } from "./session-entry-patch-operation.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";

export type RpcCancellationOwner = {
  runId: string;
  sessionId: string;
  sessionKey: string;
  agentId: string;
  path: string;
  lifecycleGeneration: string;
  lifecycleRevision: string;
  assertCurrent(this: void): void;
};

type CapturedTarget = RpcCancellationOwner & {
  source: CapturedSessionEntryReadSource;
  readOriginalActivity: () => Promise<number | undefined>;
  allowSessionWrite?: false;
};
// The Gateway capture is the sole producer; the store consumes the exact
// operation object once. No RPC/controller implementation is imported here.
const operations = new WeakMap<SessionEntryPatchOperation, CapturedTarget>();
export function bindTerminalCancellationTarget(
  operation: SessionEntryPatchOperation,
  target: CapturedTarget,
): void {
  operations.set(operation, target);
}
export function takeTerminalCancellationTarget(operation: SessionEntryPatchOperation) {
  const accepted = operations.get(operation);
  operations.delete(operation);
  return accepted;
}
