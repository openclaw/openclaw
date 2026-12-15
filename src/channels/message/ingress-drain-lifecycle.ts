import type { FollowupQueueDisposition } from "../../auto-reply/get-reply-options.types.js";
import type { BatchIntake } from "./ingress-drain-state.js";
import type { ChannelIngressQueueRecord } from "./ingress-queue.types.js";

export type ChannelIngressDispatchLifecycle = {
  abortSignal: AbortSignal;
  isBatchOpen?: () => boolean;
  readLaneBacklog?: (options?: {
    includeRetryBackoff?: boolean;
  }) => Promise<readonly ChannelIngressQueueRecord<unknown>[]>;
  onAdopted: () => void | Promise<void>;
  onDeferred: () => void;
  setBatchIntake?: (canJoinBatch: BatchIntake) => void;
  onDeferredHeartbeat?: () => void;
  deferredHeartbeatIntervalMs?: number;
  onAdoptionFinalizing: () => void;
  onFailed?: (error: unknown) => void | Promise<void>;
  onCancelled?: () => void | Promise<void>;
  onAbandoned: () => void | Promise<void>;
  onDropped?: (reason: FollowupQueueDisposition) => void | Promise<void>;
};

export function bindIngressLifecycleToReplyOptions(lifecycle: ChannelIngressDispatchLifecycle): {
  turnAdoptionLifecycle: Omit<
    ChannelIngressDispatchLifecycle,
    "onAdoptionFinalizing" | "onFailed" | "onCancelled" | "readLaneBacklog" | "setBatchIntake"
  > & { admission: "exclusive" };
} {
  return {
    turnAdoptionLifecycle: {
      admission: "exclusive",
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
