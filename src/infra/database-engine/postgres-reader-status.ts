import { channel } from "node:diagnostics_channel";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { postgresPoolState } from "../postgres-sync/pool-state.js";
import { postgresReaderBlocked, type PostgresReaderStatus } from "./postgres-reader.js";

const changes = channel("openclaw.postgres.reader");
const reasons = [
  "unprobed",
  "available",
  "unreachable",
  "wrong-role",
  "wrong-store",
  "unknown-lag",
  "lagging",
  "read-failed",
  "replay-pending",
  "wrong-instance",
] as const;

export function postgresReaderStatus(): PostgresReaderStatus {
  const buffer = postgresPoolState.endpoints?.readerObservation;
  const sample = buffer ? Atomics.load(new BigInt64Array(buffer), 0) : 0n;
  const reason = reasons[Number(sample & 255n)] ?? "unprobed";
  const lag = Number(sample >> 8n) - 1;
  const lagMs = lag >= 0 ? lag : null;
  return reason === "available" || reason === "lagging" || reason === "unknown-lag"
    ? { configured: true, reachable: true, routing: "reader", reason, lagMs }
    : postgresReaderBlocked(reason, lagMs);
}

export function observePostgresReader(status: PostgresReaderStatus) {
  const buffer = postgresPoolState.endpoints?.readerObservation;
  if (!buffer) {
    return;
  }
  const code = BigInt(reasons.indexOf(status.reason));
  const sample = (BigInt((status.lagMs ?? -1) + 1) << 8n) | code;
  const previous = Atomics.exchange(new BigInt64Array(buffer), 0, sample);
  if ((previous & 255n) !== code) {
    changes.publish(status);
    createSubsystemLogger("postgres").info(
      `PostgreSQL reader: ${status.reason} (${status.routing})`,
    );
  }
}
