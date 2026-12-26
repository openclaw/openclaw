import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type ReplyOperationCompactionReplay = {
  replay: (options?: { nextSessionId?: string }) => boolean;
};

const compactionReplayByOperation = resolveGlobalSingleton(
  Symbol.for("openclaw.replyOperationCompactionReplay"),
  () => new WeakMap<object, ReplyOperationCompactionReplay>(),
);

export function registerReplyOperationCompactionReplay(
  operation: object,
  entry: ReplyOperationCompactionReplay,
): void {
  compactionReplayByOperation.set(operation, entry);
}

export function consumeReplyOperationCompactionReplay(
  operation: object | undefined,
): ReplyOperationCompactionReplay | undefined {
  if (!operation) {
    return undefined;
  }
  const entry = compactionReplayByOperation.get(operation);
  compactionReplayByOperation.delete(operation);
  return entry;
}
