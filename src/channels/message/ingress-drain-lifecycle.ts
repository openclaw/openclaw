import type {
  FollowupQueueDisposition,
  TurnAdoptionLifecycle,
} from "../../auto-reply/get-reply-options.types.js";
import type { ChannelIngressQueueRecord } from "./ingress-queue.types.js";

export type ChannelIngressDispatchLifecycle = {
  abortSignal: AbortSignal;
  readLaneBacklog?: (options?: {
    includeRetryBackoff?: boolean;
  }) => Promise<readonly ChannelIngressQueueRecord<unknown>[]>;
  assertDispatchable?: () => void;
  onAdopted: TurnAdoptionLifecycle["onAdopted"];
  onDeferred: () => void;
  onDeferredHeartbeat?: () => void;
  deferredHeartbeatIntervalMs?: number;
  onAdoptionFinalizing: () => void;
  onFailed?: (error: unknown) => void | Promise<void>;
  onCancelled?: () => void | Promise<void>;
  onAbandoned: () => void | Promise<void>;
  onDropped?: (reason: FollowupQueueDisposition) => void | Promise<void>;
};

export function adoptBeforeDispatch(source: TurnAdoptionLifecycle | undefined) {
  // Only a handoff before the first effect may replay after a stopped write.
  // Consumed input must continue to acknowledge without this context.
  source?.assertDispatchable?.();
  return source?.onAdopted({ beforeDispatch: true });
}

export function bindIngressLifecycleToReplyOptions(lifecycle: ChannelIngressDispatchLifecycle): {
  turnAdoptionLifecycle: Omit<
    ChannelIngressDispatchLifecycle,
    "onAdoptionFinalizing" | "onFailed" | "onCancelled" | "readLaneBacklog"
  > & { admission: "exclusive" };
} {
  return {
    turnAdoptionLifecycle: {
      admission: "exclusive",
      assertDispatchable: lifecycle.assertDispatchable,
      onAdopted: lifecycle.onAdopted,
      onDeferred: lifecycle.onDeferred,
      onDeferredHeartbeat: lifecycle.onDeferredHeartbeat,
      deferredHeartbeatIntervalMs: lifecycle.deferredHeartbeatIntervalMs,
      onAbandoned: lifecycle.onAbandoned,
      onDropped: lifecycle.onDropped,
      abortSignal: lifecycle.abortSignal,
    },
  };
}
