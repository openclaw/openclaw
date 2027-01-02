import { channel } from "node:diagnostics_channel";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { postgresReaderFallback, type PostgresReaderStatus } from "./postgres-reader.js";
import type { DatabaseEngineInput } from "./types.js";

type Reader = NonNullable<NonNullable<DatabaseEngineInput>["reader"]>;
const changes = channel("openclaw.postgres.reader");
const states = resolveGlobalSingleton(
  Symbol.for("openclaw.postgres.reader"),
  () => new WeakMap<Reader, { status: PostgresReaderStatus; retryAt: number }>(),
);

export function postgresReaderStatus(reader: Reader) {
  return states.get(reader)?.status ?? postgresReaderFallback("unprobed");
}

export function shouldProbePostgresReader(reader: Reader) {
  return performance.now() >= (states.get(reader)?.retryAt ?? 0);
}

export function observePostgresReader(reader: Reader, status: PostgresReaderStatus) {
  const previous = states.get(reader);
  states.set(reader, {
    status,
    retryAt: status.routing === "writer" ? performance.now() + reader.timeoutMs : 0,
  });
  if (previous?.status.reason !== status.reason) {
    changes.publish(status);
    createSubsystemLogger("postgres").info(
      `PostgreSQL reports routed to ${status.routing} (${status.reason})`,
    );
  }
}
