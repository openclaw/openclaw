import { channel } from "node:diagnostics_channel";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { postgresPoolState } from "../postgres-sync/pool-state.js";
import { postgresReaderBlocked, type PostgresReaderStatus } from "./postgres-reader.js";

const changes = channel("openclaw.postgres.reader");
const reasonMask = 127n;
const pendingLagTransition = 128n;
const logIntervalMs = 30000n;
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
  const reason = reasons[Number(sample & reasonMask)] ?? "unprobed";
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
  const observations = new BigInt64Array(buffer);
  const lag = BigInt((status.lagMs ?? -1) + 1) << 8n;
  for (;;) {
    const previous = Atomics.load(observations, 0);
    const before = reasons[Number(previous & reasonMask)];
    const entering = status.reason === "lagging" && before !== "lagging";
    const leaving = status.reason === "available" && before === "lagging";
    const pending = (entering || leaving) && (previous & pendingLagTransition) === 0n;
    const reason = pending ? (entering ? "available" : "lagging") : status.reason;
    const sample = lag | BigInt(reasons.indexOf(reason)) | (pending ? pendingLagTransition : 0n);
    if (Atomics.compareExchange(observations, 0, previous, sample) !== previous) {
      continue;
    }
    if (before === reason) {
      return;
    }
    changes.publish({ ...status, reason });
    const now = BigInt(Date.now());
    const last = Atomics.load(observations, 1);
    if (
      (last === 0n || now - last >= logIntervalMs) &&
      Atomics.compareExchange(observations, 1, last, now) === last
    ) {
      createSubsystemLogger("postgres").info(`PostgreSQL reader: ${reason} (${status.routing})`);
    }
    return;
  }
}
