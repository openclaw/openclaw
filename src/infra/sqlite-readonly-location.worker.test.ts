import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import "../test-utils/prepare-compiled-subprocesses.js";
import type { SqliteReadOnlyWorkerMode } from "./sqlite-readonly-worker-protocol.js";
import { SqliteSnapshotCapacityError } from "./sqlite-snapshot-capacity-error.js";

const { prepare, prepareCopy, createToken, SourceChangedError } = vi.hoisted(() => ({
  prepare: vi.fn(),
  prepareCopy: vi.fn(),
  createToken: vi.fn(),
  SourceChangedError: class extends Error {},
}));
vi.mock("./sqlite-readonly-location.js", () => ({
  prepareSqliteReadOnlyLocationInProcess: prepare,
  prepareSqliteReadOnlyCopyInProcess: prepareCopy,
  SqliteSourceChangedError: SourceChangedError,
}));

vi.mock("./sqlite-snapshot-staging.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sqlite-snapshot-staging.js")>()),
  createSqliteSnapshotStagingTokenSync: createToken,
}));

const originalArgv = process.argv;
const originalExitCode = process.exitCode;
afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  prepare.mockReset();
  prepareCopy.mockReset();
  createToken.mockReset();
  vi.resetModules();
});

async function readFailure(
  stdout: string,
  mode: SqliteReadOnlyWorkerMode,
  failure?: string,
  status: number | null = 0,
) {
  const { readSqliteReadOnlyWorkerValue, SqliteReadOnlyInspectionContentionError } =
    await import("./sqlite-readonly-worker-protocol.js");
  const { isPrivateDirectoryCreationRefused } = await import("./private-directory-creation.js");
  const { isSqliteSnapshotCapacityError } = await import("./sqlite-snapshot-capacity-error.js");
  let received: unknown;
  try {
    readSqliteReadOnlyWorkerValue({ kind: "launched", stdout, stderr: "", status, failure }, mode);
  } catch (error) {
    received = error;
  }
  expect(received).toBeInstanceOf(Error);
  return {
    contention: received instanceof SqliteReadOnlyInspectionContentionError,
    refused: isPrivateDirectoryCreationRefused(received),
    capacity: isSqliteSnapshotCapacityError(received),
    message: received instanceof Error ? received.message : undefined,
  };
}

type FailureOptions = {
  mode?: "sync" | "async" | "staging-create" | "staging-create-legacy";
  refused?: boolean;
  contention?: boolean;
  allocationRefused?: boolean;
  capacity?: boolean;
  cleanupMessages?: string[];
  typed?: boolean;
};
async function expectWorkerFailure(
  error: unknown,
  message: string,
  {
    contention = false,
    mode = "async",
    allocationRefused = false,
    refused,
    capacity = false,
    cleanupMessages,
    typed = true,
  }: FailureOptions = {},
): Promise<void> {
  if (refused) {
    const { markPrivateDirectoryCreationRefused } = await import("./private-directory-creation.js");
    markPrivateDirectoryCreationRefused(error);
  }
  vi.stubGlobal(
    "process",
    Object.setPrototypeOf(
      {
        ...process,
        argv: [process.execPath, "worker", "--openclaw-sqlite-readonly-child", mode, "/db"],
        env: { ...process.env, OPENCLAW_SQLITE_READONLY_TYPED_FAILURES: typed ? "1" : undefined },
        stdin: new PassThrough(),
        stdout: new PassThrough(),
      },
      process,
    ),
  );
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk, ...rest) => {
    const callback = rest.find((argument) => typeof argument === "function");
    if (typeof callback === "function") {
      queueMicrotask(() => callback());
    }
    return true;
  });
  if (mode === "async") {
    prepare.mockRejectedValueOnce(error);
  } else {
    const producer = mode === "sync" ? prepareCopy : createToken;
    producer.mockImplementationOnce(() => {
      throw error;
    });
  }
  await import("./sqlite-readonly-location.worker.js");
  await vi.dynamicImportSettled();
  const stdout = JSON.stringify({
    ok: false,
    message,
    ...(cleanupMessages ? { cleanup: { messages: cleanupMessages } } : {}),
    ...(typed && capacity ? { capacity: true } : {}),
    ...(typed && contention ? { contention: true } : {}),
    ...(typed && allocationRefused ? { allocationRefused: true } : {}),
  });
  expect(write).toHaveBeenCalledExactlyOnceWith(stdout, expect.any(Function));
  expect(process.exitCode).toBe(1);
  if (!typed) {
    return;
  }
  expect(await readFailure(stdout, mode)).toEqual({
    contention,
    refused: contention && allocationRefused,
    capacity,
    message: `SQLite read-only worker ${message}`,
  });
  if (capacity) {
    expect(await readFailure(stdout, mode, "exited unsuccessfully", 1)).toMatchObject({
      capacity: true,
    });
  }
}

const codedError = (fields: { code?: string; errcode?: number }) =>
  Object.assign(new Error("failure"), fields);

function cyclicFailure() {
  const error = Object.assign(new Error("disk I/O error"), {
    code: "ERR_SQLITE_ERROR",
    errcode: 778,
    errstr: "hidden errstr",
    stack: "hidden stack",
    sql: "hidden SQL",
    data: { code: "HIDDEN_DATA" },
    errors: [{ code: "HIDDEN_AGGREGATE" }],
  });
  error.cause = Object.assign(new Error("hidden cause message", { cause: error }), {
    code: "ERR_SQLITE_ERROR",
    errcode: 778,
  });
  return error;
}

function deepFailure() {
  let cause: unknown = { code: "HIDDEN_NINTH", errcode: 999 };
  for (let index = 7; index >= 0; index -= 1) {
    cause = Object.assign(new Error("staging failure", { cause }), {
      code: `E${index}`,
      errcode: index,
    });
  }
  return cause;
}

it.each<[unknown, string, FailureOptions?]>([
  [
    new Error("SQLite snapshot capacity unavailable: ordinary"),
    "SQLite snapshot capacity unavailable: ordinary",
  ],
  [
    new Error("Retryable SQLite inspection contention: ordinary"),
    "Retryable SQLite inspection contention: ordinary",
  ],
  [
    new Error("SQLite snapshot directory creation refused: ordinary"),
    "SQLite snapshot directory creation refused: ordinary",
    { mode: "staging-create" },
  ],
  [new SqliteSnapshotCapacityError("full"), "full", { capacity: true }],
  [new SqliteSnapshotCapacityError("full"), "full", { mode: "sync", capacity: true }],
  [new SqliteSnapshotCapacityError("full"), "full", { mode: "staging-create", capacity: true }],
  [
    new AggregateError([new SqliteSnapshotCapacityError("full")], "cleanup failed"),
    "cleanup failed",
  ],
  [
    codedError({ errcode: 5 }),
    "failure (errcode=5)",
    { mode: "sync", refused: true, contention: true },
  ],
  [
    codedError({ errcode: 6 }),
    "failure (errcode=6)",
    { mode: "staging-create-legacy", refused: true, contention: true, allocationRefused: true },
  ],
  [
    codedError({ code: "EACCES" }),
    "failure (code=EACCES)",
    { mode: "staging-create", refused: true, allocationRefused: true },
  ],
  [codedError({ code: "ENOENT" }), "failure (code=ENOENT)", { mode: "staging-create" }],
  [new SourceChangedError("source changed"), "source changed", { contention: true }],
  [cyclicFailure(), "disk I/O error (code=ERR_SQLITE_ERROR, errcode=778)"],
  [
    deepFailure(),
    "staging failure (code=E0, errcode=0, code=E1, errcode=1, code=E2, errcode=2, code=E3, errcode=3, code=E4, errcode=4, code=E5, errcode=5, code=E6, errcode=6, code=E7, errcode=7)",
  ],
  [codedError({ code: "EIO\n", errcode: 11 }), "failure (errcode=11)"],
  ...[-1, 1.5, 2 ** 31].map((errcode): [unknown, string] => [
    codedError({ code: "EIO", errcode }),
    "failure (code=EIO)",
  ]),
])("serializes %s as %s through the worker boundary", expectWorkerFailure);

it.each([
  ["wrong-mode", true, "async", undefined],
  ["transport-failure", false, "staging-create", "native transport failed"],
  ["empty-failure", true, "staging-create", ""],
  ["malformed-result", false, "staging-create", undefined],
] as const)(
  "does not accept an allocation refusal receipt with %s (contention: %s)",
  async (kind, contention, mode, failure) => {
    const stdout = JSON.stringify({
      ok: false,
      message: "root unavailable",
      ...(contention ? { contention: true } : {}),
      allocationRefused: true,
      ...(kind === "malformed-result" ? { unexpected: true } : {}),
    });
    const received = await readFailure(stdout, mode, failure);
    expect(received.refused).toBe(false);
  },
);

it.each([null, 137])("does not accept a capacity receipt after child status %s", async (status) => {
  const stdout = JSON.stringify({
    ok: false,
    message: "full",
    capacity: true,
  });
  expect(await readFailure(stdout, "async", "child did not complete", status)).toMatchObject({
    capacity: false,
  });
});

it("retains bounded cleanup classification while accepting plain failure replies", async () => {
  const { SqliteSnapshotCleanupError } = await import("./sqlite-lifecycle-errors.js");
  const {
    createSqliteReadOnlyWorkerFailure,
    isSqliteReadOnlyWorkerResult,
    readSqliteReadOnlyWorkerValue,
  } = await import("./sqlite-readonly-worker-protocol.js");
  const failure = new AggregateError(
    [new Error("operation failed"), new SqliteSnapshotCleanupError("cleanup denied")],
    "operation and cleanup",
  );
  const encoded = createSqliteReadOnlyWorkerFailure(failure, "operation and cleanup");
  expect(encoded.cleanup?.messages).toEqual(
    expect.arrayContaining(["operation failed", "cleanup denied"]),
  );
  expect(isSqliteReadOnlyWorkerResult(encoded)).toBe(true);
  let decoded: unknown;
  try {
    readSqliteReadOnlyWorkerValue(
      { kind: "launched", stdout: JSON.stringify(encoded), stderr: "", status: 0 },
      "auth-profile-rows",
    );
  } catch (error) {
    decoded = error;
  }
  expect(decoded).toBeInstanceOf(SqliteSnapshotCleanupError);
  expect(decoded).toMatchObject({
    cause: {
      errors: expect.arrayContaining([
        expect.objectContaining({ message: "operation failed" }),
        expect.objectContaining({ message: "cleanup denied" }),
      ]),
    },
  });
  expect(createSqliteReadOnlyWorkerFailure(new Error("ordinary"), "ordinary")).toEqual({
    ok: false,
    message: "ordinary",
  });
  for (const cleanup of [
    true,
    { messages: [] },
    { messages: [1] },
    { messages: ["x"], extra: true },
    { messages: ["x".repeat(2001)] },
  ]) {
    expect(isSqliteReadOnlyWorkerResult({ ok: false, message: "invalid", cleanup })).toBe(false);
  }
  const bounded = createSqliteReadOnlyWorkerFailure(
    new AggregateError(
      [
        new SqliteSnapshotCleanupError("cleanup"),
        ...Array.from({ length: 20 }, (_, i) => new Error(String(i).repeat(3000))),
      ],
      "bounded",
    ),
    "bounded",
  );
  expect(bounded.cleanup?.messages.length).toBeLessThanOrEqual(8);
  expect(bounded.cleanup?.messages.every((message) => message.length <= 2000)).toBe(true);
});

it("preserves cleanup classification through the actual inspection failure path", async () => {
  const { SqliteSnapshotCleanupError } = await import("./sqlite-lifecycle-errors.js");
  const failure = new AggregateError(
    [new Error("read failed"), new SqliteSnapshotCleanupError("cleanup denied")],
    "read and cleanup failed",
  );
  await expectWorkerFailure(failure, "read and cleanup failed", {
    mode: "sync",
    cleanupMessages: ["read and cleanup failed", "cleanup denied", "read failed"],
  });
});

it.each(["capacity", "contention", "allocationRefused"])(
  "rejects malformed %s facts at the host boundary",
  async (field) => {
    const { readSqliteReadOnlyWorkerValue } = await import("./sqlite-readonly-worker-protocol.js");
    for (const value of [false, "true", 1, null, {}]) {
      expect(() =>
        readSqliteReadOnlyWorkerValue(
          {
            kind: "launched",
            stdout: JSON.stringify({ ok: false, message: "failure", [field]: value }),
            stderr: "",
            status: 0,
          },
          "async",
        ),
      ).toThrow("returned an invalid result");
    }
  },
);

it.each([
  [0, false, "capacity"],
  [1, false, "capacity"],
  [0, true, "cleanup"],
  [137, false, "ordinary"],
] as const)(
  "preserves failure priority for status %s and cleanup %s",
  async (status, cleanup, expected) => {
    const { readSqliteReadOnlyWorkerValue, SqliteReadOnlyInspectionContentionError } =
      await import("./sqlite-readonly-worker-protocol.js");
    const { SqliteSnapshotCleanupError } = await import("./sqlite-lifecycle-errors.js");
    const { isSqliteSnapshotCapacityError } = await import("./sqlite-snapshot-capacity-error.js");
    let received: unknown;
    try {
      readSqliteReadOnlyWorkerValue(
        {
          kind: "launched",
          status,
          stderr: "",
          stdout: JSON.stringify({
            ok: false,
            message: "failure",
            capacity: true,
            contention: true,
            allocationRefused: true,
            ...(cleanup ? { cleanup: { messages: ["cleanup denied"] } } : {}),
          }),
        },
        "staging-create",
      );
    } catch (error) {
      received = error;
    }
    expect(received).toBeInstanceOf(Error);
    expect(received instanceof SqliteSnapshotCleanupError).toBe(expected === "cleanup");
    expect(isSqliteSnapshotCapacityError(received)).toBe(expected === "capacity");
    expect(received).not.toBeInstanceOf(SqliteReadOnlyInspectionContentionError);
  },
);

it.each([
  [new SqliteSnapshotCapacityError("full"), "SQLite snapshot capacity unavailable: full"],
  [new SourceChangedError("changed"), "Retryable SQLite inspection contention: changed"],
])("preserves the released one-shot envelope without opt-in: %s", async (error, message) => {
  await expectWorkerFailure(error, message, { typed: false });
});

it("preserves released allocation refusal and contention together", async () => {
  await expectWorkerFailure(
    codedError({ errcode: 5 }),
    "Retryable SQLite inspection contention: SQLite snapshot directory creation refused: failure (errcode=5)",
    { mode: "staging-create", typed: false, refused: true },
  );
});

it("projects cleanup diagnostics into the released failure shape without enabling retries", async () => {
  const { projectSqliteReadOnlyWorkerResult, isSqliteReadOnlyWorkerResult } =
    await import("./sqlite-readonly-worker-protocol.js");
  const result = projectSqliteReadOnlyWorkerResult(
    {
      ok: false,
      message: "operation failed",
      errcode: 5,
      capacity: true,
      contention: true,
      allocationRefused: true,
      cleanup: { messages: ["cleanup denied", "read failed"] },
    },
    false,
  );
  expect(result).toEqual({
    ok: false,
    errcode: 5,
    message: "operation failed\nSQLite snapshot cleanup failed: cleanup denied; read failed",
  });
  expect(Object.keys(result).toSorted()).toEqual(["errcode", "message", "ok"]);
  expect(isSqliteReadOnlyWorkerResult(result)).toBe(true);
  expect(await readFailure(JSON.stringify(result), "staging-create")).toMatchObject({
    capacity: false,
    contention: false,
    refused: false,
  });
});

it("preserves cleanup diagnostics through the legacy one-shot worker boundary", async () => {
  const { SqliteSnapshotCleanupError } = await import("./sqlite-lifecycle-errors.js");
  await expectWorkerFailure(
    new AggregateError(
      [new Error("read failed"), new SqliteSnapshotCleanupError("cleanup denied")],
      "read and cleanup failed",
    ),
    "read and cleanup failed\nSQLite snapshot cleanup failed: read and cleanup failed; cleanup denied; read failed",
    { mode: "sync", typed: false },
  );
});
