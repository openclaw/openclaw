import { channel } from "node:diagnostics_channel";
import { describe, expect, it, vi } from "vitest";
import * as subsystem from "../../logging/subsystem.js";
import { postgresPoolState } from "../postgres-sync/pool-state.js";
import { withDatabaseEngineSelection } from "./context.js";
import {
  hasRecentReaderFailure,
  recheckPostgresReader,
  observePostgresReader,
  postgresReaderStatus,
} from "./postgres-reader-status.js";
import {
  assessPostgresReader,
  describeReplicaLag,
  postgresReaderBlocked,
  assertReaderSource,
  pendingWriterCheck,
  readerCaughtUp,
  publishWriterReceipt,
  requiredReplayPosition,
  failedReceiptCount,
  markReceiptFailure,
} from "./postgres-reader.js";
import * as metadata from "./postgres-store-metadata.js";
import { resolveDatabaseFamilyEngines } from "./registry.js";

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
  it("blocks an over-bound replica immediately even after replay and admits the next healthy read", () => {
    const current = { ...sample, position: "50" };
    expect(() => readerCaughtUp({ ...sample, position: "49" }, 50n, Infinity, 49)).toThrow(
      /reader blocked: lag-exceeded/,
    );
    expect(readerCaughtUp({ ...sample, position: "49" }, 50n, Infinity, 50)).toBe(false);
    expect(readerCaughtUp(current, 50n, Infinity, 50)).toBe(true);
    expect(() => readerCaughtUp(current, 50n, Infinity, 49)).toThrow(
      /reader blocked: lag-exceeded/,
    );
    expect(() => readerCaughtUp(current, 0n, Infinity, 49)).toThrow(/reader blocked: lag-exceeded/);
    expect(readerCaughtUp({ ...current, lag_ms: 0 }, 50n, Infinity, 49)).toBe(true);
  });

  it("confirms ambiguous commit age once after an idle physical primary resumes", () => {
    const first = { ...sample, position: "49", lag_ms: 100105 };
    expect(readerCaughtUp(first, 50n, Infinity, 60_000, true)).toBe(false);
    expect(() => readerCaughtUp(first, 50n, Infinity, 60_000, false)).toThrow(/lag-exceeded/);
    expect(
      readerCaughtUp({ ...first, position: "50", lag_ms: 0 }, 50n, Infinity, 60_000, false),
    ).toBe(true);
    expect(() => readerCaughtUp(first, 50n, performance.now(), 60_000, true)).toThrow(
      /lag-exceeded/,
    );
  });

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

  it("debounces lag in both directions but reports blocked reads immediately", () => {
    const previous = postgresPoolState.endpoints;
    const readerObservation = new SharedArrayBuffer(3 * BigInt64Array.BYTES_PER_ELEMENT);
    postgresPoolState.endpoints = {
      services: [],
      allocation: new SharedArrayBuffer(4),
      readerObservation,
    };
    const logger = subsystem.createSubsystemLogger("postgres");
    const logs = vi.spyOn(logger, "info").mockImplementation(() => {});
    const factory = vi.spyOn(subsystem, "createSubsystemLogger").mockReturnValue(logger);
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    const changes = channel("openclaw.postgres.reader");
    const events = vi.fn();
    changes.subscribe(events);
    const observe = (lag: number) => {
      observePostgresReader(describeReplicaLag(lag, 50));
      return postgresReaderStatus().reason;
    };
    try {
      expect(observe(0)).toBe("available");
      expect.soft(observe(51)).toBe("available");
      expect(observe(2)).toBe("available");
      expect.soft(observe(100)).toBe("available");
      expect(observe(110)).toBe("lagging");
      expect.soft(observe(0)).toBe("lagging");
      expect(observe(2)).toBe("available");
      observePostgresReader(postgresReaderBlocked("replay-pending", 90));
      expect(postgresReaderStatus()).toMatchObject({
        routing: "blocked",
        reason: "replay-pending",
        lagMs: 90,
      });
      expect(events.mock.calls.map(([observation]) => observation.reason)).toEqual([
        "available",
        "lagging",
        "available",
        "replay-pending",
      ]);
      expect(logs).toHaveBeenCalledTimes(1);
      expect(hasRecentReaderFailure(100)).toBe(true);
      now.mockReturnValue(100_100);
      expect(hasRecentReaderFailure(100)).toBe(false);
      expect(hasRecentReaderFailure()).toBe(true);
      now.mockReturnValue(130_000);
      expect(observe(0)).toBe("available");
      expect(hasRecentReaderFailure(60000)).toBe(false);
      expect(logs).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
      factory.mockRestore();
      logs.mockRestore();
      changes.unsubscribe(events);
      postgresPoolState.endpoints = previous;
    }
  });

  it("shares the outage recheck and ignores a response overtaken by another failure", async () => {
    const previous = postgresPoolState.endpoints;
    const readerObservation = new SharedArrayBuffer(3 * BigInt64Array.BYTES_PER_ELEMENT);
    postgresPoolState.endpoints = {
      services: [],
      allocation: new SharedArrayBuffer(4),
      readerObservation,
    };
    const now = vi.spyOn(Date, "now").mockReturnValue(100000);
    const gate = Promise.withResolvers<void>();
    const probe = vi
      .spyOn(metadata, "withPostgresInspectionConnection")
      .mockReturnValue(gate.promise);
    const selection = {
      effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
      postgres: {
        connection: "postgresql://primary.example.test/db",
        schemaPrefix: "fixture",
        reader: {
          connection: "postgresql://reader.example.test/db",
          timeoutMs: 100,
          maxLagMs: 5000,
        },
      },
    };
    try {
      await withDatabaseEngineSelection(selection, async () => {
        observePostgresReader(postgresReaderBlocked("unreachable"));
        now.mockReturnValue(100200);
        recheckPostgresReader();
        recheckPostgresReader();
        await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
        observePostgresReader(postgresReaderBlocked("replay-pending"));
        gate.resolve();
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        expect.soft(postgresReaderStatus().reason).toBe("replay-pending");
        now.mockReturnValue(100400);
        recheckPostgresReader();
        await vi.waitFor(() => expect(postgresReaderStatus().routing).toBe("reader"));
        expect(probe).toHaveBeenCalledTimes(2);
      });
    } finally {
      gate.resolve();
      probe.mockRestore();
      now.mockRestore();
      postgresPoolState.endpoints = previous;
    }
  });

  it("rejects a higher position from a different timeline", () => {
    expect(() => assertReaderSource({ ...sample, timeline: 2, position: "50" }, writer)).toThrow(
      /wrong-store/,
    );
  });

  it("recovers a missing backend PID on a later sample without masking a live backend", () => {
    const previous = postgresPoolState.endpoints;
    postgresPoolState.endpoints = {
      services: [],
      allocation: new SharedArrayBuffer(4),
      replayPosition: new SharedArrayBuffer(8 * BigUint64Array.BYTES_PER_ELEMENT),
    };
    try {
      markReceiptFailure(0);
      expect(requiredReplayPosition).toThrow(/replay-pending/);
      const missing = failedReceiptCount();
      expect(pendingWriterCheck(missing)).toBeUndefined();
      markReceiptFailure(29);
      publishWriterReceipt(writer, missing);
      expect(requiredReplayPosition).toThrow(/replay-pending/);
      expect(pendingWriterCheck(failedReceiptCount())).toContain("pid IN (29)");
      publishWriterReceipt({ ...writer, position: "17" }, failedReceiptCount());
      expect(requiredReplayPosition()).toBe(17n);
    } finally {
      postgresPoolState.endpoints = previous;
    }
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
