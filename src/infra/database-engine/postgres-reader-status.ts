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
  "lag-exceeded",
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

export function hasRecentReaderFailure(timeoutMs = 1500) {
  const buffer = postgresPoolState.endpoints?.readerObservation;
  if (!buffer || postgresReaderStatus().routing !== "blocked") {
    return false;
  }
  const observations = new BigInt64Array(buffer);
  if (observations.length < 3) {
    return false;
  }
  const observed = Number(Atomics.load(observations, 2));
  const age = Date.now() - observed;
  return observed > 0 && age >= 0 && age < timeoutMs;
}

const refreshing = new WeakSet<SharedArrayBuffer>();

export function recheckPostgresReader() {
  const observation = postgresPoolState.endpoints?.readerObservation;
  if (
    !observation ||
    observation.byteLength < 3 * BigInt64Array.BYTES_PER_ELEMENT ||
    refreshing.has(observation)
  ) {
    return;
  }
  const samples = new BigInt64Array(observation);
  const observed = Atomics.load(samples, 2);
  const status = Atomics.load(samples, 0);
  const current = () =>
    observation === postgresPoolState.endpoints?.readerObservation &&
    Atomics.load(samples, 2) === observed &&
    Atomics.load(samples, 0) === status;
  refreshing.add(observation);
  const check = async () => {
    const { getDatabaseEngineSelection } = await import("./context.js");
    const input = getDatabaseEngineSelection()?.postgres;
    if (!input?.reader || hasRecentReaderFailure(input.reader.timeoutMs)) {
      return;
    }
    const { withPostgresInspectionConnection } = await import("./postgres-store-metadata.js");
    await withPostgresInspectionConnection(input, async () => undefined, {
      query_timeout: input.reader.timeoutMs,
    });
    if (current() && getDatabaseEngineSelection()?.postgres === input) {
      observePostgresReader({
        configured: true,
        reachable: true,
        reason: "unknown-lag",
        lagMs: null,
        routing: "reader",
      });
    }
  };
  void check()
    .catch(() => {
      if (current() && postgresReaderStatus().routing === "blocked") {
        Atomics.store(new BigInt64Array(observation), 2, BigInt(Date.now()));
      }
    })
    .finally(() => refreshing.delete(observation));
}

export function observePostgresReader(status: PostgresReaderStatus) {
  const buffer = postgresPoolState.endpoints?.readerObservation;
  if (!buffer) {
    return;
  }
  const observations = new BigInt64Array(buffer);
  if (observations.length >= 3) {
    Atomics.store(observations, 2, status.routing === "blocked" ? BigInt(Date.now()) : 0n);
  }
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
