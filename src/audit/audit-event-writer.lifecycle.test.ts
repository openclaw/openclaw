import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withSqliteWorkerCleanupFailure } from "../infra/sqlite-worker-broker-reply.js";
import { SqliteWorkerError, type SqliteWorkerCommand } from "../infra/sqlite-worker-contract.js";
import { flushLogger, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import type { AgentRunStartedAuditEventInput } from "./audit-event-types.js";
import { createAuditEventWriter } from "./audit-event-writer.js";
import { input, messageEvent } from "./audit-event-writer.test-support.js";
import type { AuditWriterResult } from "./audit-event-writer.types.js";
import type { AuditWriterOperations } from "./audit-event-writer.worker.js";
import { observeAuditHealth } from "./audit-health.test-support.js";
import { createAuditEventRecorder } from "./audit-recorder.js";

type AuditExecutor = (
  command: SqliteWorkerCommand<AuditWriterOperations>,
) => Promise<AuditWriterResult[] | undefined>;
type AuditOperation = (scope: { execute: AuditExecutor }) => ReturnType<AuditExecutor>;
const { execute, admit } = vi.hoisted(() => {
  const scope = { execute: vi.fn<AuditExecutor>() };
  return { ...scope, admit: vi.fn((operation: AuditOperation) => operation(scope)) };
});

// mock-isolation: Exercise FIFO scheduling without opening the shared-state worker.
vi.mock("../state/openclaw-state-worker-store.js", () => ({
  runOpenClawStateWorkerOperation: (
    _context: OpenClawStateWorkerContext,
    operation: AuditOperation,
  ) => admit(operation),
}));

beforeEach(() => {
  execute.mockReset();
  admit.mockReset();
  vi.useFakeTimers({
    toFake: [
      "performance",
      "setImmediate",
      "clearImmediate",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await closeOpenClawStateDatabaseAsync();
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function startWriter(options: Partial<Parameters<typeof createAuditEventWriter>[0]> = {}) {
  return createAuditEventWriter({
    ...options,
    scheduler: options.scheduler ?? createTestGatewayScheduler(),
    stateDir: tempDirs.make("audit-writer-"),
  });
}

function event(sourceId: string): AgentRunStartedAuditEventInput {
  return { ...input(), sourceId, runId: sourceId };
}

function mockEventRequests(handler: (sourceId: string) => Promise<AuditWriterResult>) {
  const requests: string[] = [];
  execute.mockImplementation(async (command) => {
    if (command.type === "audit.writer.prune") {
      return [];
    }
    const results: AuditWriterResult[] = [];
    for (const request of command.input) {
      if (request.type !== "record-event" && request.type !== "record-run") {
        throw new Error("Unexpected audit request in event lifecycle test");
      }
      const sourceId =
        request.type === "record-run" ? request.start.sourceId : request.input.sourceId;
      requests.push(sourceId);
      const result = await handler(sourceId);
      results.push(result);
      if (result.status === "retry") {
        break;
      }
    }
    return results;
  });
  return requests;
}

async function stopWriter(writer: ReturnType<typeof startWriter>) {
  await Promise.all([writer.stop(), vi.advanceTimersByTimeAsync(10_000)]);
}

async function advanceDispatch() {
  await vi.advanceTimersByTimeAsync(5);
  await vi.dynamicImportSettled();
}

describe("audit writer async settlement", () => {
  it("warns once when the queue drops metadata even after a persistence warning", async () => {
    const stateDir = tempDirs.make("audit-overflow-");
    const logFile = path.join(stateDir, "gateway.log");
    setLoggerOverride({ file: logFile, level: "warn", consoleLevel: "silent" });
    execute.mockImplementation(async (command) =>
      command.type === "audit.writer.prune"
        ? [{ status: "settled", error: "synthetic maintenance failure" }]
        : command.input.map(() => ({ status: "settled" })),
    );
    const recorder = createAuditEventRecorder({
      scheduler: createTestGatewayScheduler(),
      getConfig: () => ({ logging: { audit: { messages: "all" } } }),
      stateDir,
    });
    try {
      await advanceDispatch();
      const message = messageEvent("message.outbound.finished");
      for (let index = 0; index < 4_098; index += 1) {
        recorder.recordMessage(message);
      }
      await flushLogger();
      const lines = readFileSync(logFile, "utf8").split("\n");
      expect(lines.filter((line) => line.includes("synthetic maintenance failure"))).toHaveLength(
        1,
      );
      expect(lines.filter((line) => line.includes("dropping metadata"))).toHaveLength(1);
    } finally {
      await Promise.all([recorder.stop(), vi.advanceTimersByTimeAsync(10_000)]);
      resetLogger();
    }
  });

  it.each([false, true])("coalesces neighboring turns (early shutdown: %s)", async (stopEarly) => {
    const first = createDeferred<AuditWriterResult>();
    const requests = mockEventRequests(async (id) =>
      id === "first" ? first.promise : { status: "settled" },
    );
    const writer = startWriter();
    try {
      await vi.advanceTimersByTimeAsync(5);
      await writer.ready;
      execute.mockClear();
      for (const sourceId of ["first", "second", "third", "fourth"]) {
        expect(writer.record(event(sourceId))).toBe(true);
        if (sourceId === "third") {
          first.resolve({ status: "settled" });
        }
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(requests).toEqual(["first"]);
      if (stopEarly) {
        void writer.stop();
      }
      await vi.advanceTimersByTimeAsync(stopEarly ? 0 : 3);
      expect(requests).toEqual(["first", "second", "third", "fourth"]);
      expect(execute).toHaveBeenCalledTimes(stopEarly ? 3 : 2);
    } finally {
      first.resolve({ status: "settled" });
      await stopWriter(writer);
    }
  });

  it("counts both run records against the pending budget and releases them after settlement", async () => {
    const health = observeAuditHealth();
    const requests = mockEventRequests(async () => ({ status: "settled" }));
    const errors: string[] = [];
    const writer = startWriter({
      maxPending: 2,
      onError: (error) => errors.push(error),
    });
    try {
      await advanceDispatch();
      await writer.ready;
      const before = health.events[0]!;
      const start = event("pair");
      expect(
        writer.recordRun(start, {
          ...start,
          sourceId: "pair:end",
          sourceSequence: 2,
          action: "agent.run.finished",
          status: "succeeded",
        }),
      ).toBe(true);
      expect(writer.record(event("full"))).toBe(false);
      await advanceDispatch();
      expect(writer.record(event("after"))).toBe(true);
      await advanceDispatch();
      expect(requests).toEqual(["pair", "after"]);
      expect(errors).toEqual(["audit event queue is full (2); dropping metadata"]);
      const after = health.events.at(-1)!;
      expect(after.rows.accepted - before.rows.accepted).toBe(3);
      expect(after.rows.acknowledged - before.rows.acknowledged).toBe(3);
      expect(after.rows.rejected_full - before.rows.rejected_full).toBe(1);
      expect(
        health.events.some((sample) => sample.pendingRequests === 1 && sample.pendingRows === 2),
      ).toBe(true);
    } finally {
      health.stop();
      await stopWriter(writer);
    }
  });

  it("coalesces overdue idle maintenance and cancels it after writer shutdown", async () => {
    vi.useRealTimers();
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    execute.mockResolvedValue([]);
    const writer = startWriter({ scheduler });
    try {
      await writer.ready;
      execute.mockClear();
      const pruned = createDeferred();
      execute.mockImplementation(async (command) => {
        if (command.type === "audit.writer.prune") {
          pruned.resolve();
          return [];
        }
        return [{ status: "settled" }];
      });
      await clock.advanceBy(60 * 60_000 - 1);
      expect(execute).not.toHaveBeenCalled();
      await clock.advanceBy(2 * 60 * 60_000 + 1);
      await pruned.promise;
      expect(
        execute.mock.calls.filter(([command]) => command.type === "audit.writer.prune"),
      ).toHaveLength(1);

      await writer.stop();
      execute.mockClear();
      await clock.advanceBy(60 * 60_000);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await writer.stop();
      await scheduler.stop();
    }
  });

  it("reports maintenance errors before backing off contention and draining queued writes", async () => {
    const requests = mockEventRequests(async () => ({ status: "settled" }));
    execute.mockResolvedValueOnce([
      { status: "settled", deleted: 1 },
      { status: "settled", error: "synthetic identity prune failure" },
      { status: "retry" },
    ]);
    const errors: string[] = [];
    const writer = startWriter({ onError: (error) => errors.push(error) });
    try {
      await advanceDispatch();
      await writer.ready;
      expect(errors).toEqual(["synthetic identity prune failure"]);
      expect(writer.record(event("after-maintenance"))).toBe(true);
      await vi.advanceTimersByTimeAsync(19);
      expect(requests).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(6);
      expect(requests).toEqual(["after-maintenance"]);
      expect(errors).toEqual(["synthetic identity prune failure"]);
    } finally {
      await stopWriter(writer);
    }
  });

  it("joins a submitted maintenance pass after shutdown drops waiting metadata", async () => {
    const finish = createDeferred<AuditWriterResult[]>();
    execute.mockReturnValue(finish.promise);
    const errors: string[] = [];
    const writer = startWriter({ onError: (error) => errors.push(error) });
    try {
      expect(writer.record(event("waiting"))).toBe(true);
      await advanceDispatch();
      expect(execute).toHaveBeenCalledTimes(1);
      let stopped = false;
      const stopping = writer.stop();
      void stopping.then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(stopped).toBe(false);
      expect(errors).toEqual([
        "audit event writer shutdown timed out; pending metadata may be lost",
      ]);
      finish.resolve([{ status: "settled", deleted: 1 }]);
      await stopping;
      await writer.ready;
      expect(stopped).toBe(true);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(errors).toHaveLength(1);
    } finally {
      finish.resolve([]);
      await stopWriter(writer);
    }
  });

  it("retains in-flight capacity and joins submission after the shutdown deadline", async () => {
    const health = observeAuditHealth();
    const submitted = createDeferred();
    const finish = createDeferred<AuditWriterResult>();
    const requests = mockEventRequests(async () => {
      submitted.resolve();
      return await finish.promise;
    });
    const errors: string[] = [];
    const writer = startWriter({
      maxPending: 2,
      onError: (error) => errors.push(error),
    });
    try {
      await advanceDispatch();
      await writer.ready;
      const before = health.events[0]!;
      expect(writer.record(event("submitted"))).toBe(true);
      await advanceDispatch();
      await submitted.promise;
      expect(writer.record(event("waiting"))).toBe(true);
      expect(writer.record(event("overflow"))).toBe(false);
      await advanceDispatch();
      expect(requests).toEqual(["submitted"]);
      const callsBeforeStop = execute.mock.calls.length;

      let stopped = false;
      const stopping = writer.stop();
      void stopping.then(() => {
        stopped = true;
      });
      expect(writer.stop()).toBe(stopping);
      expect(writer.record(event("after-stop"))).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(stopped).toBe(false);
      expect(execute).toHaveBeenCalledTimes(callsBeforeStop);
      expect(errors).toEqual([
        "audit event queue is full (2); dropping metadata",
        "audit event writer shutdown timed out; pending metadata may be lost",
      ]);

      const during = await health.waitFor(
        (sample) => sample.rows.shutdown - before.rows.shutdown === 1 && sample.inFlightRows === 1,
      );
      expect(during.rows.shutdown - before.rows.shutdown).toBe(1);
      expect(during.rows.acknowledged - before.rows.acknowledged).toBe(0);
      expect(during.inFlightRows).toBe(1);
      expect(during.pendingRows).toBe(1);
      finish.resolve({ status: "settled" });
      await stopping;
      await advanceDispatch();
      const after = health.events.at(-1)!;
      expect(after.rows.accepted - before.rows.accepted).toBe(2);
      expect(after.rows.acknowledged - before.rows.acknowledged).toBe(1);
      expect(after.rows.shutdown - before.rows.shutdown).toBe(1);
      expect(after.rows.rejected_stopped - before.rows.rejected_stopped).toBe(1);
      expect(after.pendingRows).toBe(0);
      expect(stopped).toBe(true);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(requests).toEqual(["submitted"]);
      expect(execute).toHaveBeenCalledTimes(callsBeforeStop);
      expect(errors).toHaveLength(2);
    } finally {
      health.stop();
      finish.resolve({ status: "settled" });
      await stopWriter(writer);
    }
  });

  it.each(["audit.writer.prune", "audit.writer.process"] as const)(
    "reports a slow %s retry once and keeps the pending request",
    async (operation) => {
      const onContention = vi.fn();
      const pending = createDeferred<AuditWriterResult[]>();
      const requests = mockEventRequests(async () => ({ status: "settled" }));
      if (operation === "audit.writer.process") {
        execute.mockResolvedValueOnce([]);
      }
      execute.mockReturnValueOnce(pending.promise).mockResolvedValueOnce([{ status: "retry" }]);
      const writer = startWriter({ onContention });
      try {
        expect(writer.record(event("waiting"))).toBe(true);
        await advanceDispatch();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(onContention).not.toHaveBeenCalled();
        pending.resolve([{ status: "retry" }]);
        await vi.advanceTimersByTimeAsync(0);
        expect(onContention).toHaveBeenCalledOnce();
        expect(requests).toEqual([]);
        await vi.advanceTimersByTimeAsync(74);
        expect(requests).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(requests).toEqual(["waiting"]);
        expect(onContention).toHaveBeenCalledOnce();
      } finally {
        pending.resolve([]);
        await stopWriter(writer);
      }
    },
  );

  it("retries only the uncommitted suffix before newer queued events", async () => {
    let contended = false;
    const requests = mockEventRequests(async (sourceId) => {
      if (sourceId === "blocked" && !contended) {
        contended = true;
        return { status: "retry" };
      }
      return { status: "settled" };
    });
    const writer = startWriter();
    try {
      await advanceDispatch();
      await writer.ready;
      for (const sourceId of ["committed", "blocked", "tail"]) {
        expect(writer.record(event(sourceId))).toBe(true);
      }
      await advanceDispatch();
      expect(requests).toEqual(["committed", "blocked"]);
      expect(writer.record(event("newer"))).toBe(true);
      await vi.advanceTimersByTimeAsync(25);
      expect(requests).toEqual(["committed", "blocked", "blocked", "tail", "newer"]);
    } finally {
      await stopWriter(writer);
    }
  });

  it.each([false, true])(
    "replays a cleanup-wrapped unknown outcome before newer queued events (retry error: %s)",
    async (failRetry) => {
      const health = observeAuditHealth();
      let failed = false;
      const unknown = new SqliteWorkerError("Audit write outcome is unknown", "outcome-unknown");
      const failure = withSqliteWorkerCleanupFailure(
        unknown,
        new Error("Synthetic cleanup failure"),
      );
      const requests = mockEventRequests(async (sourceId) => {
        if (sourceId === "unknown-outcome" && !failed) {
          failed = true;
          throw failure;
        }
        return failRetry && sourceId === "unknown-outcome"
          ? { status: "settled", error: "synthetic retry rejection" }
          : { status: "settled" };
      });
      const errors: string[] = [];
      const writer = startWriter({ onError: (error) => errors.push(error) });
      try {
        await advanceDispatch();
        await writer.ready;
        const before = health.events[0]!;
        const start = event("unknown-outcome");
        expect(
          writer.recordRun(start, {
            ...start,
            sourceId: "unknown-outcome:end",
            sourceSequence: 2,
            action: "agent.run.finished",
            status: "succeeded",
          }),
        ).toBe(true);
        expect(writer.record(event("tail"))).toBe(true);
        await advanceDispatch();
        expect(requests).toEqual(["unknown-outcome"]);
        expect(writer.record(event("newer"))).toBe(true);
        await vi.advanceTimersByTimeAsync(25);
        await advanceDispatch();
        expect(requests).toEqual(["unknown-outcome", "unknown-outcome", "tail", "newer"]);
        const batches = execute.mock.calls.flatMap(([command]) =>
          command.type === "audit.writer.process" ? [command.input] : [],
        );
        expect(batches[0]?.[0]).toMatchObject({
          eventIds: [expect.any(String), expect.any(String)],
        });
        expect(batches[1]).toEqual(batches[0]);
        expect(errors).toEqual([
          failure.message,
          ...(failRetry ? ["synthetic retry rejection"] : []),
        ]);
        const after = health.events.at(-1)!;
        expect(after.rows.accepted - before.rows.accepted).toBe(4);
        expect(after.rows.acknowledged - before.rows.acknowledged).toBe(failRetry ? 2 : 4);
        expect(after.rows.unconfirmed - before.rows.unconfirmed).toBe(failRetry ? 2 : 0);
        expect(after.rows.failed - before.rows.failed).toBe(0);
        health.stop();
      } finally {
        await stopWriter(writer);
      }
    },
  );

  it("preserves uncertainty for waiting retries abandoned at shutdown", async () => {
    const health = observeAuditHealth();
    const maintenance = createDeferred<AuditWriterResult[]>();
    const writer = startWriter();
    try {
      await advanceDispatch();
      await writer.ready;
      const before = health.events[0]!;
      execute.mockImplementation(async (command) => {
        if (command.type === "audit.writer.prune") {
          return maintenance.promise;
        }
        throw new SqliteWorkerError("Unknown committed result", "outcome-unknown");
      });
      expect(writer.record(event("uncertain"))).toBe(true);
      await advanceDispatch();
      await health.waitFor((sample) => sample.unknownOutcomes - before.unknownOutcomes === 1);
      expect(writer.record(event("never-submitted"))).toBe(true);
      const stopping = writer.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      await health.waitFor((sample) => sample.pendingRows === 0);
      maintenance.resolve([]);
      await stopping;
      await advanceDispatch();
      const after = health.events.at(-1)!;
      expect(after.rows.accepted - before.rows.accepted).toBe(2);
      expect(after.rows.unconfirmed - before.rows.unconfirmed).toBe(1);
      expect(after.rows.shutdown - before.rows.shutdown).toBe(1);
      expect(after.rows.acknowledged - before.rows.acknowledged).toBe(0);
    } finally {
      maintenance.resolve([]);
      await stopWriter(writer);
    }
  });

  it.each([false, true])(
    "accounts for shutdown while awaiting worker admission (prior unknown: %s)",
    async (priorUnknown) => {
      const health = observeAuditHealth();
      const admission = createDeferred();
      const requests = mockEventRequests(async () => {
        throw new SqliteWorkerError("Unknown first write result", "outcome-unknown");
      });
      const writer = startWriter();
      try {
        await advanceDispatch();
        await writer.ready;
        const before = health.events.at(-1)!;
        expect(writer.record(event("awaiting-admission"))).toBe(true);
        if (priorUnknown) {
          await advanceDispatch();
        }
        const queued = vi.fn(async (operation: AuditOperation) => {
          await admission.promise;
          return operation({ execute });
        });
        admit.mockImplementationOnce(queued);
        await vi.advanceTimersByTimeAsync(25);
        await vi.dynamicImportSettled();
        expect(queued).toHaveBeenCalledOnce();
        const stopping = writer.stop();
        await vi.advanceTimersByTimeAsync(10_000);
        admission.resolve();
        await stopping;
        await advanceDispatch();
        expect(requests).toEqual(priorUnknown ? ["awaiting-admission"] : []);
        const after = health.events.at(-1)!;
        expect(after.rows.shutdown - before.rows.shutdown).toBe(priorUnknown ? 0 : 1);
        expect(after.rows.unconfirmed - before.rows.unconfirmed).toBe(priorUnknown ? 1 : 0);
        expect(after.rows.accepted - before.rows.accepted).toBe(1);
        expect(after.pendingRows).toBe(0);
        expect(after.inFlightRows).toBe(0);
      } finally {
        admission.resolve();
        await stopWriter(writer);
      }
    },
  );

  it("counts unknown maintenance attempts without assigning an activity-row disposition", async () => {
    const health = observeAuditHealth();
    mockEventRequests(async () => ({ status: "settled" }));
    execute.mockRejectedValueOnce(new SqliteWorkerError("Unknown prune result", "outcome-unknown"));
    const writer = startWriter();
    try {
      await advanceDispatch();
      await writer.ready;
      const before = health.events[0]!;
      const after = health.events.at(-1)!;
      expect(after.maintenanceErrors - before.maintenanceErrors).toBe(1);
      expect(after.unknownOutcomes - before.unknownOutcomes).toBe(1);
      expect(after.rows).toEqual(before.rows);
    } finally {
      await stopWriter(writer);
    }
  });

  it.each([false, true])(
    "accounts for a settled prefix and late shutdown retry (prior unknown: %s)",
    async (priorUnknown) => {
      const health = observeAuditHealth();
      const submitted = createDeferred();
      const finish = createDeferred<AuditWriterResult[]>();
      let attempts = 0;
      execute.mockImplementation(async (command) => {
        if (command.type === "audit.writer.prune") {
          return [];
        }
        attempts += 1;
        if (priorUnknown && attempts === 1) {
          throw new SqliteWorkerError("Unknown first batch result", "outcome-unknown");
        }
        submitted.resolve();
        return finish.promise;
      });
      const writer = startWriter({ maxPending: 4 });
      try {
        await advanceDispatch();
        await writer.ready;
        const before = health.events[0]!;
        const start = event("paired-prefix");
        expect(
          writer.recordRun(start, {
            ...start,
            sourceId: "paired-end",
            sourceSequence: 2,
            action: "agent.run.finished",
            status: "succeeded",
          }),
        ).toBe(true);
        expect(writer.record(event("retry-suffix"))).toBe(true);
        await advanceDispatch();
        if (priorUnknown) {
          await vi.advanceTimersByTimeAsync(25);
          await advanceDispatch();
        }
        await submitted.promise;
        expect(writer.record(event("waiting"))).toBe(true);
        const stopping = writer.stop();
        await vi.advanceTimersByTimeAsync(10_000);
        await health.waitFor((sample) => sample.rows.shutdown - before.rows.shutdown === 1);
        const submittedCalls = execute.mock.calls.length;
        finish.resolve([{ status: "settled" }, { status: "retry" }]);
        await stopping;
        await advanceDispatch();
        const after = health.events.at(-1)!;
        expect(after.rows.accepted - before.rows.accepted).toBe(4);
        expect(after.rows.acknowledged - before.rows.acknowledged).toBe(2);
        expect(after.rows.shutdown - before.rows.shutdown).toBe(priorUnknown ? 1 : 2);
        expect(after.rows.unconfirmed - before.rows.unconfirmed).toBe(priorUnknown ? 1 : 0);
        expect(after.pendingRows).toBe(0);
        expect(after.inFlightRows).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(execute).toHaveBeenCalledTimes(submittedCalls);
      } finally {
        finish.resolve([]);
        await stopWriter(writer);
      }
    },
  );

  it("settles an absent-database batch once without rescheduling", async () => {
    const health = observeAuditHealth();
    execute.mockResolvedValue(undefined);
    const writer = startWriter();
    try {
      await advanceDispatch();
      await writer.ready;
      execute.mockClear();
      const before = health.events[0]!;
      expect(writer.record(event("first"))).toBe(true);
      expect(writer.record(event("second"))).toBe(true);
      await advanceDispatch();
      const attempts = execute.mock.calls.length;
      expect(attempts).toBe(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(execute).toHaveBeenCalledTimes(attempts);
      const after = health.events.at(-1)!;
      expect(after.rows.accepted - before.rows.accepted).toBe(2);
      expect(after.rows.acknowledged - before.rows.acknowledged).toBe(0);
      expect(after.rows.unconfirmed - before.rows.unconfirmed).toBe(2);
      health.stop();
    } finally {
      await stopWriter(writer);
    }
  });
});
