import {
  decodeQueuedOperatorRecoverySource,
  normalizeGatewayOperatorRecoverySnapshot,
  type OperatorRunRecoverySnapshot,
  type QueuedOperatorRecoverySource,
} from "../gateway/operator-run-recovery-source.codec.js";

export type CronStreamOperatorSource =
  | OperatorRunRecoverySnapshot
  | Exclude<QueuedOperatorRecoverySource, { kind: "gateway" }>;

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
