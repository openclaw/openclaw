import { describe, expect, it } from "vitest";
import { postgresPoolState } from "../postgres-sync/pool-state.js";
import {
  assessPostgresReader,
  assertReaderSource,
  publishWriterReceipt,
  requiredReplayPosition,
  failedReceiptCount,
  markReceiptFailure,
} from "./postgres-reader.js";

const writer = {
  database: "test",
  store_id: "state-id",
  version: 3,
  ddl_hash: "seal",
  cluster: "reports",
  timeline: 1,
  position: "10",
};
const sample = { ...writer, read_only: "on", replica: 1, lag_ms: 50 };

describe("PostgreSQL reader diagnostics", () => {
  it("reports lag without changing the destination", () => {
    expect(assessPostgresReader(writer, sample, 50)).toMatchObject({
      routing: "reader",
      lagMs: 50,
    });
    expect(assessPostgresReader(writer, sample, 49)).toMatchObject({
      routing: "reader",
      reason: "lagging",
    });
  });

  it("rejects a higher position from a different timeline", () => {
    expect(() => assertReaderSource({ ...sample, timeline: 2, position: "50" }, writer)).toThrow(
      /wrong-store/,
    );
  });

  it("does not let an earlier WAL sample clear a later failed write receipt", () => {
    const previous = postgresPoolState.endpoints;
    const replayPosition = new SharedArrayBuffer(4 * BigUint64Array.BYTES_PER_ELEMENT);
    postgresPoolState.endpoints = {
      services: [],
      allocation: new SharedArrayBuffer(4),
      replayPosition,
    };
    try {
      const earlier = failedReceiptCount();
      markReceiptFailure();
      const firstRecovery = failedReceiptCount();
      publishWriterReceipt(writer, earlier);
      expect(() => requiredReplayPosition()).toThrow(/replay-pending/);
      markReceiptFailure();
      publishWriterReceipt({ ...writer, position: "11" }, firstRecovery);
      expect(() => requiredReplayPosition()).toThrow(/replay-pending/);
      publishWriterReceipt({ ...writer, position: "12" }, failedReceiptCount());
      publishWriterReceipt(writer, earlier);
      expect(requiredReplayPosition()).toBe(12n);
    } finally {
      postgresPoolState.endpoints = previous;
    }
  });

  it("reports an idle replica without treating unknown lag as a routing decision", () => {
    const idle = { ...sample, lag_ms: null };
    expect(assessPostgresReader(writer, idle, 100)).toMatchObject({
      routing: "reader",
      lagMs: null,
    });
  });

  it.each([-1, Number.NaN])(
    "reports invalid lag %s without directing reads to the writer",
    (lag_ms) => {
      expect(assessPostgresReader(writer, { ...sample, lag_ms }, 100)).toMatchObject({
        routing: "reader",
        reason: "unknown-lag",
        lagMs: null,
      });
    },
  );

  it.each([
    { replica: 0 },
    { read_only: "off" },
    { database: "unrelated" },
    { store_id: "old" },
    { version: 2 },
    { ddl_hash: "unrelated" },
  ])("rejects an unsafe reader sample %j", (change) => {
    expect(assessPostgresReader(writer, { ...sample, ...change }, 100).routing).toBe("blocked");
  });
});
