import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { __setFsSafeTestHooksForTest } from "@openclaw/fs-safe/test-hooks";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../test-utils/prepare-compiled-subprocesses.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";

vi.mock("./node-sqlite.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./node-sqlite.js")>();
  return {
    ...actual,
    openNodeSqliteDatabase: vi.fn(actual.openNodeSqliteDatabase),
  };
});

const originalArgv = process.argv;
const originalExitCode = process.exitCode;
const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(() => {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    __setFsSafeTestHooksForTest(undefined);
    vi.restoreAllMocks();
    cleanup();
  });
});
beforeEach(() => {
  vi.resetModules();
});

async function inspectFailure(
  operation:
    | "backup-source"
    | "source-copy"
    | "snapshot-copy"
    | "snapshot-backup"
    | "snapshot-token",
  failure: Error,
) {
  const root = fs.realpathSync(tempDirs.make("sqlite-inspection-operation-"));
  const sourcePath = path.join(root, "source.sqlite");
  const stagingRoot = path.join(root, "staging");
  fs.mkdirSync(stagingRoot);
  const actual = await vi.importActual<typeof import("./node-sqlite.js")>("./node-sqlite.js");
  {
    using source = actual.openNodeSqliteDatabase(sourcePath);
    source.exec("CREATE TABLE present (id INTEGER PRIMARY KEY); INSERT INTO present VALUES (7);");
  }
  const before = fs.readFileSync(sourcePath);
  const sqlite = await import("./node-sqlite.js");
  const opened: DatabaseSync[] = [];
  vi.mocked(sqlite.openNodeSqliteDatabase).mockImplementation((location, options) => {
    if (operation === "backup-source" && location === sourcePath) {
      throw failure;
    }
    const database = actual.openNodeSqliteDatabase(location, options);
    opened.push(database);
    return database;
  });
  if (operation === "snapshot-token") {
    const writeFile = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
      if (
        path.basename(String(file)) === "owner.sqlite" &&
        path.dirname(path.dirname(String(file))) === stagingRoot
      ) {
        throw failure;
      }
      writeFile(file, data, options);
    });
  }
  if (operation === "snapshot-backup") {
    vi.spyOn(actual.requireNodeSqlite(), "backup").mockRejectedValue(failure);
  }
  if (operation === "source-copy") {
    __setFsSafeTestHooksForTest({
      beforeRootStatObservation: (targetPath) => {
        if (targetPath === root) {
          throw failure;
        }
      },
    });
  } else if (operation === "snapshot-copy") {
    const safe = await import("./fs-safe.js");
    const admit = safe.root;
    vi.spyOn(safe, "root").mockImplementation(async (directory, defaults) => {
      if (path.dirname(directory) === stagingRoot) {
        throw failure;
      }
      return admit(directory, defaults);
    });
  }
  const diagnostics = await import("./sqlite-error-diagnostics.js");
  const format = vi.spyOn(diagnostics, "formatSqliteReadOnlyInspectionFailure");
  const completed = createDeferred();
  const write = vi.spyOn(process.stdout, "write").mockImplementation((_chunk, ...rest) => {
    const callback = rest.find((argument) => typeof argument === "function");
    queueMicrotask(() => {
      if (typeof callback === "function") {
        callback();
      }
      completed.resolve();
    });
    return true;
  });
  process.argv = [
    process.execPath,
    "sqlite-readonly-location.worker.ts",
    "--openclaw-sqlite-readonly-child",
    operation === "backup-source" || operation === "snapshot-backup" ? "async" : "sync",
    sourcePath,
    stagingRoot,
  ];
  try {
    await import("./sqlite-readonly-location.worker.js");
    await completed.promise;
    expect(process.exitCode).toBe(1);
    const [observedFailure] = expectDefined(format.mock.calls[0], "inspection failure");
    expect(opened.every((database) => !database.isOpen)).toBe(true);
    expect(fs.readdirSync(stagingRoot)).toEqual([]);
    expect(fs.readFileSync(sourcePath)).toEqual(before);
    return { write, observedFailure };
  } finally {
    opened.filter((database) => database.isOpen).forEach((database) => database.close());
  }
}

it("returns a capacity refusal when the sync worker cannot create its ownership file", async () => {
  const { write, observedFailure } = await inspectFailure(
    "snapshot-token",
    Object.assign(new Error("staging quota"), { code: "EDQUOT" }),
  );
  const { isSqliteSnapshotCapacityError } = await import("./sqlite-snapshot-capacity-error.js");
  expect(isSqliteSnapshotCapacityError(observedFailure)).toBe(true);
  const stdout = String(write.mock.calls[0]?.[0]);
  expect(JSON.parse(stdout)).toMatchObject({ ok: false, operation: "snapshot" });
  const { readSqliteReadOnlyWorkerValue } = await import("./sqlite-readonly-worker-protocol.js");
  expect(() =>
    readSqliteReadOnlyWorkerValue(
      { kind: "launched", stdout, stderr: "", status: 1, failure: "exited with code 1" },
      "sync",
    ),
  ).toThrow(/staging quota.*free disk space/);
});

it.each([
  ["backup-source", "opening the source database"],
  ["source-copy", "opening the source database"],
  ["snapshot-copy", "creating its private snapshot"],
  ["snapshot-backup", "creating its private snapshot"],
] as const)(
  "preserves frozen %s failures, identity, native codes and cleanup",
  async (operation, context) => {
    const nativeFailure = Object.freeze(
      Object.assign(new Error("unable to open database file"), {
        code: "ERR_SQLITE_ERROR",
        errcode: 14,
        cause: new Error("hidden cause prose"),
        sql: "hidden SQL",
        path: "hidden path",
      }),
    );
    const failure =
      operation === "snapshot-copy" || operation === "source-copy"
        ? Object.freeze(
            new FsSafeError("helper-failed", "native copy failed", { cause: nativeFailure }),
          )
        : nativeFailure;
    const { write, observedFailure } = await inspectFailure(operation, failure);
    expect(observedFailure).toBe(failure);
    const message =
      operation === "snapshot-copy" || operation === "source-copy"
        ? "native copy failed"
        : "unable to open database file";
    const phase =
      operation === "backup-source" || operation === "source-copy" ? "source" : "snapshot";
    expect(write).toHaveBeenCalledTimes(1);
    const stdout = String(write.mock.calls[0]?.[0]);
    expect(JSON.parse(stdout)).toEqual({
      ok: false,
      message: `failed while ${context}: ${message} (code=ERR_SQLITE_ERROR, errcode=14)`,
      operation: phase,
    });
    expect(write).toHaveBeenCalledWith(stdout, expect.any(Function));
    const { readSqliteReadOnlyWorkerValue, isSqliteReadOnlyWorkerResult } =
      await import("./sqlite-readonly-worker-protocol.js");
    const { readSqliteInspectionOperation } = await import("./sqlite-error-diagnostics.js");
    let decoded: unknown;
    try {
      readSqliteReadOnlyWorkerValue(
        { kind: "launched", stdout, stderr: "", status: 1, failure: "exited with code 1" },
        operation === "snapshot-copy" || operation === "source-copy" ? "sync" : "async",
      );
    } catch (error) {
      decoded = error;
    }
    expect(readSqliteInspectionOperation(decoded)).toBe(phase);
    expect(isSqliteReadOnlyWorkerResult({ ok: false, message, operation: "unknown" })).toBe(false);
  },
);

it.each([
  ["sync", "", 0, "snapshot"],
  ["sync", '{"ok":true,"location":"copy"}', 1, "snapshot"],
  ["sync", "{", 0, "snapshot"],
  ["sync", '{"ok":true,"generation":"g"}', 0, "snapshot"],
  ["sync", '{"ok":false,"message":"missing"}', 1, undefined],
  ["sync", '{"ok":false,"message":"missing","operation":"source"}', 1, "source"],
  ["sync", '{"ok":false,"message":"missing","operation":"source"}', null, "snapshot"],
  ["content-version", "", 1, undefined],
] as const)("classifies %s receipt %s at exit %s", async (mode, stdout, status, expected) => {
  const { readSqliteReadOnlyWorkerValue } = await import("./sqlite-readonly-worker-protocol.js");
  const { readSqliteInspectionOperation } = await import("./sqlite-error-diagnostics.js");
  let error: unknown;
  try {
    readSqliteReadOnlyWorkerValue({ kind: "launched", stdout, stderr: "", status }, mode);
  } catch (cause) {
    error = cause;
  }
  expect(error).toBeInstanceOf(Error);
  expect(readSqliteInspectionOperation(error)).toBe(expected);
});

it("keeps aggregate identity through staging and admits only bounded cause codes through the registered worker", async () => {
  const cause = Object.assign(new Error("hidden cause prose"), { code: "EIO", errcode: 778 });
  const failure = Object.freeze(
    new AggregateError([cause, new Error("hidden cleanup")], "read failed", { cause }),
  );
  const { write, observedFailure } = await inspectFailure("backup-source", failure);
  expect(observedFailure instanceof Error && observedFailure.cause).toBe(failure);
  expect(write).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(
      "failed while opening the source database: read failed (SQLite errcode=778)",
    ),
    expect.any(Function),
  );
  const [message] = expectDefined(write.mock.calls[0], "worker output");
  expect(message).toContain("code=EIO, errcode=778");
  expect(message).not.toContain("hidden cause prose");
  expect(message).not.toContain("hidden cleanup");
});
