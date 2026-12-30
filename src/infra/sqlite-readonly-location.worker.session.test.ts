import { EventEmitter, once } from "node:events";
import { serialize } from "node:v8";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createSqliteOperationTransferReceiver } from "./sqlite-readonly-auth-transfer.js";
import type { SqliteReadOnlyOperationExecutionContext } from "./sqlite-readonly-operation-types.js";
import { SQLITE_READONLY_SESSION_READY_ARG } from "./sqlite-readonly-worker-protocol.js";
import "../test-utils/prepare-compiled-subprocesses.js";

const owners = vi.hoisted(() => ({
  prepareCopy: vi.fn(),
  createToken: vi.fn(),
  releaseSnapshot: vi.fn(),
  registerSnapshot: vi.fn(),
  cleanup: vi.fn(),
  executeOperation: vi.fn(),
  assertIdentity: vi.fn(),
  inspection: vi.fn(),
}));
// mock-isolation: The deferred copy owns synthetic paths; keep native SQLite backup and snapshot allocation outside the fake child.
vi.mock("./sqlite-readonly-location.js", () => ({
  prepareSqliteReadOnlyCopyInProcess: owners.prepareCopy,
  SqliteSourceChangedError: class extends Error {},
}));
// mock-isolation: Synthetic snapshot release must not join or mutate the process-wide snapshot custody singleton.
vi.mock("./sqlite-readonly-location-cleanup.js", () => ({
  releaseSnapshotTempDirectory: owners.releaseSnapshot,
  registerSnapshotTempDirectory: owners.registerSnapshot,
  cleanupSnapshotOperations: owners.cleanup,
}));
// mock-isolation: The fixture owns in-memory staging tokens, not native SQLite locks or filesystem reclamation.
vi.mock("./sqlite-snapshot-staging.js", () => ({
  createSqliteSnapshotStagingTokenSync: owners.createToken,
}));
// mock-isolation: The fake child must not acquire or retire native staging tokens for its synthetic snapshot paths.
vi.mock("./sqlite-snapshot-retirement.js", () => ({}));
// mock-isolation: Deferred operations exercise child IPC settlement without opening a synthetic database.
vi.mock("./sqlite-readonly-operation-registry.js", () => ({
  sqliteReadOnlyOperations: {
    prepare: () => undefined,
    has: () => true,
    execute: owners.executeOperation,
  },
}));
// mock-isolation: The fixture controls physical replacement at the post-operation identity boundary.
vi.mock("./sqlite-worker-identity.js", () => ({
  assertExistingDatabaseIdentity: owners.assertIdentity,
}));

vi.mock("../state/artifact-preserving-state-reads.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/artifact-preserving-state-reads.js")>()),
  withArtifactPreservingStateReads: (run: () => unknown) => owners.inspection(run),
}));

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.resetModules();
  for (const mock of Object.values(owners)) {
    mock.mockReset();
  }
  owners.inspection.mockImplementation((run: () => unknown) => run());
});

async function openSession(ready = true, typed = true) {
  const events = new EventEmitter();
  const disconnected = once(events, "disconnect");
  const retired = once(events, "retired");
  const startup = ready ? once(events, "sent") : undefined;
  const child = {
    ...process,
    argv: [
      process.execPath,
      "worker.mjs",
      "--openclaw-sqlite-readonly-child",
      "session",
      ...(ready ? [SQLITE_READONLY_SESSION_READY_ARG] : []),
    ],
    env: { ...process.env, OPENCLAW_SQLITE_READONLY_TYPED_FAILURES: typed ? "1" : undefined },
    exitCode: undefined,
    exit: vi.fn(() => {
      throw new Error("unexpected forced process exit");
    }),
    connected: true,
    on: events.on.bind(events),
    once: events.once.bind(events),
    stdin: { destroy: vi.fn(() => events.emit("retired")) },
    stderr: { write: vi.fn() },
    send: vi.fn((message: unknown, callback: (error: Error | null) => void) => {
      if (message === "ready") {
        expect(events.listenerCount("message")).toBe(1);
      }
      queueMicrotask(() => {
        events.emit("sent", message);
        callback(null);
      });
      return true;
    }),
    disconnect: vi.fn(() => {
      child.connected = false;
      events.emit("disconnect");
    }),
  };
  vi.stubGlobal("process", child);
  await import("./sqlite-readonly-location.worker.js");
  if (startup) {
    expect(await startup).toEqual(["ready"]);
    child.send.mockClear();
  }
  const sent = once(events, "sent");
  return { child, events, disconnected, retired, sent };
}

it("preserves the released parent session protocol without a startup message", async () => {
  const session = await openSession(false);
  expect(session.child.send).not.toHaveBeenCalled();
  session.events.emit("message", "close");
  await session.disconnected;
  expect(session.child.exitCode).toBe(0);
});

it("settles an accepted copy before retiring on malformed input", async () => {
  const copy = createDeferred<{ location: string; cleanupRoot: string }>();
  const entered = createDeferred();
  owners.prepareCopy.mockImplementation(() => {
    entered.resolve();
    return copy.promise;
  });
  const session = await openSession();
  session.events.emit("message", { id: 1, args: ["sync", "/source.sqlite"] });
  session.events.emit("message", { invalid: true });
  session.events.emit("message", { id: 2, args: ["sync", "/other.sqlite"] });
  await entered.promise;
  expect(session.child.disconnect).not.toHaveBeenCalled();
  expect(owners.prepareCopy).toHaveBeenCalledOnce();
  copy.resolve({ location: "/private/snapshot.sqlite", cleanupRoot: "/private" });
  await session.disconnected;
  expect(owners.releaseSnapshot).toHaveBeenCalledExactlyOnceWith("/private");
  expect(owners.registerSnapshot).toHaveBeenCalledExactlyOnceWith("/private");
  expect(owners.cleanup).toHaveBeenCalledOnce();
  expect(session.child.send).not.toHaveBeenCalled();
  expect(session.child.exitCode).toBe(1);
});

it("releases retained staging tokens before disconnecting an idle session", async () => {
  const release = vi.fn();
  owners.createToken.mockReturnValue({ directory: "/private/staging", release });
  const session = await openSession();
  session.events.emit("message", { id: 1, args: ["staging-create", "/private"] });
  await session.sent;
  session.events.emit("message", "close");
  await session.disconnected;
  expect(release).toHaveBeenCalledOnce();
  expect(release.mock.invocationCallOrder[0]).toBeLessThan(
    session.child.disconnect.mock.invocationCallOrder[0]!,
  );
  expect(session.child.exitCode).toBe(0);
  expect(session.child.exit).not.toHaveBeenCalled();
});

it.each(["close", "busy", "disconnect", "replacement", "rejection"] as const)(
  "settles an asynchronous operation before %s retires its session",
  async (boundary) => {
    const entered = createDeferred();
    const operation = createDeferred<unknown>();
    owners.executeOperation.mockImplementation(
      async (_request, context: SqliteReadOnlyOperationExecutionContext) => {
        entered.resolve();
        const value = await operation.promise;
        context.assertCurrent();
        return value;
      },
    );
    const session = await openSession();
    const command = { type: "startupMetadata.readCurrent", input: { type: "config.health.read" } };
    const request = {
      id: 1,
      args: ["operation", "/source.sqlite"],
      operation: {
        expectedIdentity: "file:source",
        command: serialize(command).toString("base64"),
      },
    };
    session.events.emit("message", request);
    await entered.promise;
    expect(session.child.send).not.toHaveBeenCalled();
    if (boundary === "close") {
      session.events.emit("message", "close");
    } else if (boundary === "busy") {
      session.events.emit("message", { ...request, id: 2 });
    } else if (boundary === "disconnect") {
      session.child.connected = false;
      session.events.emit("disconnect");
    } else if (boundary === "replacement") {
      owners.assertIdentity.mockImplementationOnce(() => {
        throw new Error("source replaced during operation");
      });
    }
    expect(owners.cleanup).not.toHaveBeenCalled();
    expect(session.child.disconnect).not.toHaveBeenCalled();
    expect(owners.executeOperation).toHaveBeenCalledOnce();
    if (boundary === "rejection") {
      operation.reject(new Error("metadata import failed"));
    } else {
      operation.resolve({ value: "settled metadata" });
    }
    if (boundary === "close") {
      const receiver = createSqliteOperationTransferReceiver(command.type);
      let [message] = await session.sent;
      for (;;) {
        const received = receiver.accept(message.result);
        if ("value" in received) {
          expect(received.value).toEqual({
            operation: command.type,
            value: { value: "settled metadata" },
          });
          break;
        }
        const sent = once(session.events, "sent");
        session.events.emit("message", { id: 1, transfer: received.request });
        [message] = await sent;
      }
    }
    await session.retired;
    expect(owners.cleanup).toHaveBeenCalledOnce();
    expect(session.child.exitCode).toBe(boundary === "close" ? 0 : 1);
    if (boundary === "busy" || boundary === "disconnect") {
      expect(session.child.send).not.toHaveBeenCalled();
    } else if (boundary !== "close") {
      expect(session.child.send).toHaveBeenCalledWith(
        {
          id: 1,
          result: {
            ok: false,
            message:
              boundary === "replacement"
                ? "source replaced during operation"
                : "metadata import failed",
          },
        },
        expect.any(Function),
      );
    }
    expect(owners.assertIdentity).toHaveBeenCalledTimes(
      boundary === "close" ? 3 : boundary === "replacement" ? 2 : 1,
    );
  },
);

it.each([false, true])(
  "settles artifact cleanup before starting the bounded transfer (failure: %s)",
  async (fails) => {
    const { SqliteSnapshotCleanupError } = await import("./sqlite-lifecycle-errors.js");
    const { readSqliteReadOnlyWorkerValue } = await import("./sqlite-readonly-worker-protocol.js");
    const entered = createDeferred();
    const release = createDeferred();
    const failure = new AggregateError(
      [new Error("operation context"), new SqliteSnapshotCleanupError("cleanup denied")],
      "cleanup failed",
    );
    owners.executeOperation.mockResolvedValue({ value: "settled metadata" });
    owners.inspection.mockImplementation(async (run: () => unknown) => {
      const value = await run();
      entered.resolve();
      await release.promise;
      if (fails) {
        throw failure;
      }
      return value;
    });
    const session = await openSession();
    const command = { type: "startupMetadata.readCurrent", input: { type: "config.health.read" } };
    session.events.emit("message", {
      id: 1,
      args: ["operation", "/source.sqlite"],
      operation: {
        expectedIdentity: "file:source",
        artifactPreserving: true,
        command: serialize(command).toString("base64"),
      },
    });
    try {
      await entered.promise;
      expect(session.child.send).not.toHaveBeenCalled();
      release.resolve();
      const [message] = await session.sent;
      if (fails) {
        expect(message.result).toMatchObject({
          ok: false,
          cleanup: { messages: expect.arrayContaining(["operation context", "cleanup denied"]) },
        });
        expect(() =>
          readSqliteReadOnlyWorkerValue(
            { kind: "launched", stdout: JSON.stringify(message.result), stderr: "", status: 0 },
            "operation",
          ),
        ).toThrow(SqliteSnapshotCleanupError);
      } else {
        const receiver = createSqliteOperationTransferReceiver(command.type);
        let result = message.result;
        for (;;) {
          const reply = receiver.accept(result);
          if ("value" in reply) {
            expect(reply.value).toEqual({
              operation: command.type,
              value: { value: "settled metadata" },
            });
            break;
          }
          const sent = once(session.events, "sent");
          session.events.emit("message", { id: 1, transfer: reply.request });
          [result] = (await sent).map((entry) => entry.result);
        }
        session.events.emit("message", "close");
      }
      await session.disconnected;
    } finally {
      release.resolve();
      if (session.child.connected) {
        session.child.connected = false;
        session.events.emit("disconnect");
      }
      await session.retired;
    }
  },
);

it.each([
  ["capacity", "SQLite snapshot capacity unavailable: ordinary"],
  ["contention", "Retryable SQLite inspection contention: ordinary"],
] as const)(
  "does not classify diagnostic text as %s through session IPC",
  async (_kind, message) => {
    const { readSqliteReadOnlyWorkerValue, SqliteReadOnlyInspectionContentionError } =
      await import("./sqlite-readonly-worker-protocol.js");
    const { isSqliteSnapshotCapacityError } = await import("./sqlite-snapshot-capacity-error.js");
    owners.prepareCopy.mockRejectedValueOnce(new Error(message));
    const session = await openSession();
    session.events.emit("message", { id: 1, args: ["sync", "/source.sqlite"] });
    const [reply] = await session.sent;
    let failure: unknown;
    try {
      readSqliteReadOnlyWorkerValue(
        { kind: "launched", stdout: JSON.stringify(reply.result), stderr: "", status: 0 },
        "sync",
      );
    } catch (error) {
      failure = error;
    } finally {
      session.events.emit("message", "close");
      await session.disconnected;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SqliteReadOnlyInspectionContentionError);
    expect(isSqliteSnapshotCapacityError(failure)).toBe(false);
    expect(failure).toHaveProperty("message", `SQLite read-only worker ${message}`);
  },
);

it.each(["capacity", "contention", "allocation-refusal"] as const)(
  "preserves %s classification through session IPC",
  async (kind) => {
    const { readSqliteReadOnlyWorkerValue, SqliteReadOnlyInspectionContentionError } =
      await import("./sqlite-readonly-worker-protocol.js");
    const { SqliteSnapshotCapacityError, isSqliteSnapshotCapacityError } =
      await import("./sqlite-snapshot-capacity-error.js");
    const { markPrivateDirectoryCreationRefused, isPrivateDirectoryCreationRefused } =
      await import("./private-directory-creation.js");
    const mode = kind === "allocation-refusal" ? "staging-create" : "sync";
    const error =
      kind === "capacity"
        ? new SqliteSnapshotCapacityError("failure")
        : Object.assign(new Error("failure"), { errcode: 5 });
    if (kind === "allocation-refusal") {
      markPrivateDirectoryCreationRefused(error);
      owners.createToken.mockImplementationOnce(() => {
        throw error;
      });
    } else {
      owners.prepareCopy.mockRejectedValueOnce(error);
    }
    const session = await openSession();
    session.events.emit("message", { id: 1, args: [mode, "/source.sqlite"] });
    const [reply] = await session.sent;
    let failure: unknown;
    try {
      readSqliteReadOnlyWorkerValue(
        { kind: "launched", stdout: JSON.stringify(reply.result), stderr: "", status: 0 },
        mode,
      );
    } catch (caught) {
      failure = caught;
    } finally {
      session.events.emit("message", "close");
      await session.disconnected;
    }
    expect(isSqliteSnapshotCapacityError(failure)).toBe(kind === "capacity");
    expect(failure instanceof SqliteReadOnlyInspectionContentionError).toBe(kind !== "capacity");
    expect(isPrivateDirectoryCreationRefused(failure)).toBe(kind === "allocation-refusal");
  },
);

it("preserves the released session failure envelope without opt-in", async () => {
  const { SqliteSnapshotCapacityError } = await import("./sqlite-snapshot-capacity-error.js");
  owners.prepareCopy.mockImplementationOnce(() => {
    throw new SqliteSnapshotCapacityError("full");
  });
  const session = await openSession(true, false);
  session.events.emit("message", { id: 1, args: ["sync", "/db"] });
  const [reply] = await session.sent;
  expect(reply).toEqual({
    id: 1,
    result: { ok: false, message: "SQLite snapshot capacity unavailable: full" },
  });
  await session.disconnected;
});

it("preserves released session allocation refusal and contention together", async () => {
  const { markPrivateDirectoryCreationRefused } = await import("./private-directory-creation.js");
  const error = Object.assign(new Error("busy"), { errcode: 5 });
  markPrivateDirectoryCreationRefused(error);
  owners.createToken.mockImplementationOnce(() => {
    throw error;
  });
  const session = await openSession(true, false);
  session.events.emit("message", { id: 1, args: ["staging-create", "/private"] });
  const [reply] = await session.sent;
  expect(reply).toEqual({
    id: 1,
    result: {
      ok: false,
      message:
        "Retryable SQLite inspection contention: SQLite snapshot directory creation refused: busy (errcode=5)",
    },
  });
  session.events.emit("message", "close");
  await session.disconnected;
});

it.each([-1, 0, 1])("bounds the legacy IPC envelope at the byte limit (%s)", async (delta) => {
  const { SqliteSnapshotCapacityError } = await import("./sqlite-snapshot-capacity-error.js");
  const limit = 1024 * 1024;
  const overhead = Buffer.byteLength(
    JSON.stringify({
      id: 1,
      result: { ok: false, message: "SQLite snapshot capacity unavailable: " },
    }),
  );
  const message = "é" + "x".repeat(limit + delta - overhead - 2);
  owners.prepareCopy.mockRejectedValueOnce(new SqliteSnapshotCapacityError(message));
  const session = await openSession(true, false);
  session.events.emit("message", { id: 1, args: ["sync", "/db"] });
  const [reply] = await session.sent;
  expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(limit);
  expect(reply.result).toEqual({
    ok: false,
    message:
      delta > 0 ? "exceeded its output buffer" : `SQLite snapshot capacity unavailable: ${message}`,
  });
  await session.disconnected;
});

it("preserves cleanup diagnostics for a legacy session host", async () => {
  const { SqliteSnapshotCleanupError } = await import("./sqlite-lifecycle-errors.js");
  owners.prepareCopy.mockRejectedValueOnce(
    new AggregateError(
      [new Error("read failed"), new SqliteSnapshotCleanupError("cleanup denied")],
      "read and cleanup failed",
    ),
  );
  const session = await openSession(true, false);
  session.events.emit("message", { id: 1, args: ["sync", "/db"] });
  const [reply] = await session.sent;
  expect(reply).toEqual({
    id: 1,
    result: {
      ok: false,
      message:
        "read and cleanup failed\nSQLite snapshot cleanup failed: read and cleanup failed; cleanup denied; read failed",
    },
  });
  await session.disconnected;
});
