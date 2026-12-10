import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { decodePostgresError } from "./postgres-sync/protocol.js";
import {
  classifyGatewayStorageFailure,
  isLocalStorageOutcomeError,
  isSqliteDiskFullError,
} from "./sqlite-error-diagnostics.js";
import {
  hasSqliteWorkerOutcomeUnknown,
  isSqliteWorkerError,
  retainSqliteWorkerErrorCode,
  SqliteWorkerError,
  wrapSqliteWorkerError,
} from "./sqlite-worker-contract.js";

const unsafeGetter = () =>
  vi.fn(() => {
    throw new Error("Diagnostic user code must not execute");
  });
const unknownOutcome = () => new SqliteWorkerError("Unknown native settlement", "outcome-unknown");
const codedError = (code: string) => Object.assign(new Error("Persistence failed"), { code });
const wrap = (...causes: Error[]) =>
  wrapSqliteWorkerError("Unknown outcome", "outcome-unknown", ...causes);

it.each([false, true])("deduplicates failure causes (copied: %s)", (copied) => {
  const failure = codedError("EIO");
  const duplicate = copied
    ? Object.assign(new Error(failure.message), { code: failure.code })
    : failure;
  expect(wrap(failure, duplicate).cause).toBe(failure);
});

it.each(["code", "nested cause"] as const)("retains failures with a distinct %s", (difference) => {
  const failure =
    difference === "code"
      ? codedError("REPLY_LOST")
      : new Error("Persistence failed", { cause: new Error("Reply lost") });
  const storageFailure =
    difference === "code"
      ? codedError("SQLITE_FULL")
      : new Error("Persistence failed", {
          cause: Object.assign(new Error("Disk full"), { code: "SQLITE_FULL" }),
        });
  const wrapped = wrap(failure, storageFailure);
  expect(wrapped.cause).toBeInstanceOf(AggregateError);
  expect(wrapped.cause).toMatchObject({ errors: [failure, storageFailure] });
  expect(classifyGatewayStorageFailure(wrapped)).toBe("session_actor_reconciliation");
});
it.each([false, true])("keeps rollback nonterminal (cleanup: %s)", (cleanup) => {
  const cancellation = decodePostgresError({
    name: "error",
    message: "PRIVATE_CANCELLED_STATEMENT",
    code: "57014",
  });
  const failure = Object.assign(new SqliteWorkerError("PRIVATE_ROLLBACK", "unavailable"), {
    cause: cleanup
      ? new AggregateError([cancellation, new Error("PRIVATE_CLEANUP")], "PRIVATE_MULTI", {
          cause: cancellation,
        })
      : cancellation,
  });
  expect(classifyGatewayStorageFailure(failure)).toBe("unavailable");
  expect(isLocalStorageOutcomeError(failure)).toBe(false);
  expect(isSqliteWorkerError(failure, "unavailable")).toBe(true);
});

it("classifies canonical and impersonated unavailability", () => {
  const unavailable = new SqliteWorkerError("PRIVATE_ROLLBACK", "unavailable");
  expect(classifyGatewayStorageFailure(unavailable)).toBe("unavailable");
  expect(isSqliteWorkerError(unavailable, "unavailable")).toBe(true);
  expect(isLocalStorageOutcomeError(unavailable)).toBe(false);
  const unknown = new SqliteWorkerError("PRIVATE_UNCONFIRMED", "outcome-unknown");
  const wrapped = new Error("PRIVATE_WRAPPER", {
    cause: new AggregateError([unavailable, unknown], "PRIVATE_MULTI"),
  });
  expect(classifyGatewayStorageFailure(wrapped)).toBe("session_actor_reconciliation");
  expect(isLocalStorageOutcomeError(wrapped)).toBe(true);
  expect(
    classifyGatewayStorageFailure(
      Object.assign(new Error("PRIVATE_PROVIDER"), {
        name: "SqliteWorkerError",
        code: "unavailable",
      }),
    ),
  ).toBeUndefined();
});

it("requires SQLite worker provenance for native worker OOM classification", () => {
  const nativeOom = codedError("ERR_WORKER_OUT_OF_MEMORY");
  expect(classifyGatewayStorageFailure(nativeOom)).toBeUndefined();

  const storageOom = new SqliteWorkerError("Storage worker stopped", "unavailable");
  storageOom.cause = nativeOom;
  expect(classifyGatewayStorageFailure(storageOom)).toBe("storage-worker-memory");

  const unsafe = unsafeGetter();
  const hostileErrors = [undefined];
  Object.defineProperty(hostileErrors, "0", { get: unsafe });
  Object.defineProperty(hostileErrors, Symbol.iterator, { value: unsafe });
  Object.defineProperty(nativeOom, "errors", { value: hostileErrors });
  expect(classifyGatewayStorageFailure(storageOom)).toBe("storage-worker-memory");
  expect(unsafe).not.toHaveBeenCalled();
  expect(
    classifyGatewayStorageFailure(
      new AggregateError(
        [
          new SqliteWorkerError("Storage worker unavailable", "unavailable"),
          codedError("ERR_WORKER_OUT_OF_MEMORY"),
        ],
        "Unrelated worker failures",
      ),
    ),
  ).toBe("unavailable");
  expect(classifyGatewayStorageFailure({ code: "storage-worker-memory" })).toBe(
    "storage-worker-memory",
  );
});

it.each([false, true])("ignores throwing metadata (native: %s)", (native) => {
  const unsafe = unsafeGetter();
  const failure = native
    ? Object.assign(new Error("Synthetic capacity failure"), { code: "SQLITE_FULL" })
    : {};
  const fields = native
    ? ["errorType", "name"]
    : ["errorCode", "code", "errcode", "errstr", "errorMessage", "message"];
  Object.defineProperties(failure, Object.fromEntries(fields.map((key) => [key, { get: unsafe }])));
  expect(classifyGatewayStorageFailure(failure)).toBe(native ? "SQLITE_FULL" : undefined);
  expect(unsafe).not.toHaveBeenCalled();
});

it.each(["cause", "aggregate errors", "aggregate slot"] as const)(
  "preserves unknown outcomes with a throwing %s",
  (accessor) => {
    const unsafe = unsafeGetter();
    const primary = unknownOutcome();
    const aggregate = new AggregateError([], "Cleanup", { cause: primary });
    const errors = [primary];
    aggregate.errors = errors;
    const targets = { cause: primary, "aggregate errors": aggregate, "aggregate slot": errors };
    const key = accessor === "cause" ? "cause" : accessor === "aggregate errors" ? "errors" : "0";
    Object.defineProperty(targets[accessor], key, { get: unsafe });
    const failure = accessor === "cause" ? primary : aggregate;
    expect(classifyGatewayStorageFailure(failure)).toBe("session_actor_reconciliation");
    expect(unsafe).not.toHaveBeenCalled();
  },
);

it.each([false, true])("finds outcomes in cyclic aggregates (foreign: %s)", (foreign) => {
  const error = unknownOutcome();
  const failure: unknown = foreign
    ? runInNewContext("new AggregateError([error], 'Cross-realm cleanup')", { error })
    : new AggregateError([new Error("Nested", { cause: error })], "Cleanup");
  Object.defineProperty(failure, "cause", { value: failure });
  expect(failure instanceof AggregateError).toBe(!foreign);
  expect(hasSqliteWorkerOutcomeUnknown(failure)).toBe(true);
  const retained = retainSqliteWorkerErrorCode(new AggregateError([], "Cleanup"), error);
  expect(isSqliteWorkerError(retained, "outcome-unknown")).toBe(false);
  expect(hasSqliteWorkerOutcomeUnknown(retained)).toBe(true);
});

it("never invokes getters, proxy traps, or array iterators", () => {
  const unsafe = unsafeGetter();
  const ordinary = new Error("Ordinary cleanup");
  Object.defineProperty(ordinary, "cause", { get: unsafe });
  Object.defineProperty(ordinary, "code", { get: unsafe });
  expect(hasSqliteWorkerOutcomeUnknown(ordinary)).toBe(false);
  expect(
    hasSqliteWorkerOutcomeUnknown(new Proxy(ordinary, { getOwnPropertyDescriptor: unsafe })),
  ).toBe(false);
  const proxyPrototype = new Error("Opaque prototype");
  Object.setPrototypeOf(proxyPrototype, new Proxy(Error.prototype, { getPrototypeOf: unsafe }));
  expect(hasSqliteWorkerOutcomeUnknown(proxyPrototype)).toBe(false);

  const errors = [undefined, unknownOutcome()];
  Object.defineProperty(errors, "0", { get: unsafe });
  Object.defineProperty(errors, Symbol.iterator, { value: unsafe });
  const aggregate = new AggregateError([], "Cleanup");
  Object.defineProperty(aggregate, "errors", { value: errors });
  expect(hasSqliteWorkerOutcomeUnknown(aggregate)).toBe(true);
  expect(unsafe).not.toHaveBeenCalled();
});

it("classifies direct and worker-wrapped disk-full failures without matching unrelated or secondary errors", () => {
  const sqliteFull = Object.assign(new Error("database or disk is full"), {
    code: "ERR_SQLITE_ERROR",
    errcode: 13,
    errstr: "database or disk is full",
  });
  const shmsize = Object.assign(new Error("disk I/O error"), {
    code: "ERR_SQLITE_ERROR",
    errcode: 4874,
    errstr: "disk I/O error",
  });
  const uncertainFull = Object.assign(
    new SqliteWorkerError(
      "SQLite worker stopped before its result was received: database or disk is full",
      "outcome-unknown",
    ),
    { cause: sqliteFull },
  );
  const unavailableFull = Object.assign(
    new SqliteWorkerError("database or disk is full", "unavailable"),
    { cause: sqliteFull },
  );
  const cleanupWrapped = new AggregateError(
    [uncertainFull, new Error("cleanup failed")],
    "SQLite worker failure and cleanup failed",
    { cause: uncertainFull },
  );
  const corruptWithFullCleanup = new AggregateError(
    [Object.assign(new Error("database disk image is malformed"), { errcode: 11 }), sqliteFull],
    "SQLite worker failure and cleanup failed",
    { cause: sqliteFull },
  );

  expect(isSqliteDiskFullError(sqliteFull)).toBe(true);
  expect(isSqliteDiskFullError(shmsize)).toBe(true);
  expect(isSqliteDiskFullError(codedError("ENOSPC"))).toBe(true);
  expect(isSqliteDiskFullError(codedError("SQLITE_FULL"))).toBe(true);
  expect(isSqliteDiskFullError(codedError("SQLITE_IOERR_SHMSIZE"))).toBe(true);
  expect(isSqliteDiskFullError(new Error("database or disk is full"))).toBe(true);
  expect(isSqliteDiskFullError(uncertainFull)).toBe(true);
  expect(isSqliteDiskFullError(unavailableFull)).toBe(true);
  expect(isSqliteDiskFullError(cleanupWrapped)).toBe(true);

  expect(isSqliteDiskFullError(corruptWithFullCleanup)).toBe(false);
  expect(isSqliteDiskFullError(unknownOutcome())).toBe(false);
  expect(isSqliteDiskFullError(Object.assign(new Error("disk I/O error"), { errcode: 266 }))).toBe(
    false,
  );
  expect(
    isSqliteDiskFullError(Object.assign(new Error("database is locked"), { errcode: 5 })),
  ).toBe(false);
  expect(isSqliteDiskFullError(codedError("EACCES"))).toBe(false);

  const unsafe = unsafeGetter();
  const hostile = new Error("Ordinary failure");
  Object.defineProperty(hostile, "code", { get: unsafe });
  Object.defineProperty(hostile, "errcode", { get: unsafe });
  Object.defineProperty(hostile, "cause", { get: unsafe });
  expect(isSqliteDiskFullError(hostile)).toBe(false);
  expect(isSqliteDiskFullError(new Proxy(sqliteFull, { getOwnPropertyDescriptor: unsafe }))).toBe(
    false,
  );
  const cyclic = new Error("Cyclic failure");
  Object.defineProperty(cyclic, "cause", { value: cyclic });
  expect(isSqliteDiskFullError(cyclic)).toBe(false);
  expect(unsafe).not.toHaveBeenCalled();
});
