import {
  decodeQueuedOperatorRecoverySource,
  normalizeGatewayOperatorRecoverySnapshot,
  type OperatorRunRecoverySnapshot,
  type QueuedOperatorRecoverySource,
} from "../gateway/operator-run-recovery-source.codec.js";

// Keep existing Gateway snapshots unchanged: they are part of the persisted source identity.
export type CronStreamOperatorSource =
  | OperatorRunRecoverySnapshot
  | Exclude<QueuedOperatorRecoverySource, { kind: "gateway" }>;

/** Canonicalize the private native process grant with the existing bounded recovery codec. */
export function decodeCronStreamOperatorSource(value: unknown): CronStreamOperatorSource {
  const snapshot = normalizeGatewayOperatorRecoverySnapshot(value);
  if (snapshot) {
    return snapshot;
  }
  try {
    const source = decodeQueuedOperatorRecoverySource(value);
    return source.kind === "gateway" ? source.snapshot : source;
  } catch {
    throw new TypeError("Invalid native stream operator source; reauthorize the stream.");
  }
}
