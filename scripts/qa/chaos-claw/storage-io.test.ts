import { describe, expect, it } from "vitest";
import { projectStorageIo, type StorageIoCapture } from "./storage-io.js";
import type { Stamp, StoragePlan, StorageWindow } from "./storage-outcome.js";

// Synthetic normalized records only. These exercise projection, not tracing or real SQLite.
function example() {
  const mark = (origin: Stamp["origin"], lo: number): Stamp => ({
    ref: origin + ":" + lo,
    origin,
    attempt: "attempt",
    clock: "mapped",
    lo,
    hi: lo,
  });
  const c = (lo: number) => mark("controller", lo);
  const writer = (lo: number) => ({ ...mark("writer", lo), source: "carrier" });
  const turn = (run: string) => ({
    run,
    requestKey: run + "-key",
    input: "prompt",
    answer: "result",
  });
  const plan: StoragePlan = {
    attempt: "attempt",
    session: "S",
    store: "db",
    fsid: "fs",
    volume: "vol",
    branch: "branch",
    anchor: "root",
    account: "account",
    room: "room",
    nonce: "nonce",
    turns: { C: turn("C"), F: turn("F"), R: turn("R") },
    call: "call_1|fc_1",
    abi: "v6.12-space-info-flags",
    kernelBuild: "linux-6.12",
    traceFormatHash: "abi-hash",
  };
  const task = {
    boot: "boot",
    pidNs: "p",
    mountNs: "m",
    pid: 3,
    processBirth: "1",
    tid: 9,
    taskBirth: "5",
  };
  const file = { mainFile: "9:17", generation: "g", mount: "m1", fsid: "fs" };
  const command = { command: "W", transaction: "tx" };
  const frame = {
    session: "S",
    run: "F",
    commandId: "W",
    eventId: "E",
    receiverId: "M",
    call: plan.call,
    toolReturnRef: "sha256:" + "d".repeat(64) + ":1",
    returnDigest: "a".repeat(64),
    appendDigest: "b".repeat(64),
    wireSha256: "c".repeat(64),
  };
  const db = { actor: 7, request: 1 };
  const w: StorageWindow = {
    append: {
      ...writer(4),
      ...frame,
      source: "host",
      store: "db",
      method: "session.actor.appendToolResult",
    },
    decodedAppend: { ...writer(5), ...frame },
  };
  const step = { ...command, op: "insert-run", bracket: "bracket" };
  const fd = { ...file, fd: 8, openRef: "open-2", fileIncarnation: "wal-gen-1" };
  const reservation = {
    ...mark("allocator", 10),
    task: { ...task },
    fsid: "fs",
    tracepoint: "btrfs_space_reservation",
    type: "space_info:enospc",
    reserve: 1,
    bytes: 4096,
    val: 36,
  };
  const op = {
    ...fd,
    enter: c(9),
    exit: c(11),
    task: { ...task },
    rc: -28,
    cause: {
      ref: "propagation",
      reservationRef: reservation.ref,
      exitRef: c(11).ref,
      nativeLeaveRef: writer(12).ref,
      route: "synchronous-task" as const,
      propagation: "direct" as const,
    },
    reservations: [reservation],
  };
  const catalog = { ...fd, role: "wal" as const, from: c(7), through: c(13) };
  const scope = {
    ...file,
    stamp: c(1),
    store: "db",
    volume: "vol",
    kernelBuild: plan.kernelBuild,
    traceFormatHash: plan.traceFormatHash,
    abi: plan.abi,
    clock: "mapped",
    files: [catalog],
  };
  const leave = { ...writer(12), ...step, result: "threw" as const, errcode: 13 };
  const trace = {
    begin: c(2),
    end: c(14),
    dropped: 0,
    complete: true,
    quotaExcluded: true,
    operations: [op],
  };
  const capture: StorageIoCapture = {
    scope,
    trace,
    ready: { ...writer(3), ...task },
    decoded: { ...writer(5), ...db },
    grant: { ...writer(6), ...file, ...db, ...command, openedRole: "main", event: "E" },
    enters: [{ ...writer(8), ...step }],
    leaves: [leave],
  };
  return { plan, w, capture, trace, op, leave, reservation, catalog };
}
type Case = ReturnType<typeof example>;
const adverse: [string, (x: Case) => void, string][] = [
  [
    "trace drops",
    (x) => {
      x.trace.dropped = 1;
    },
    "scope-or-coverage",
  ],
  [
    "quota not excluded",
    (x) => {
      x.trace.quotaExcluded = false;
    },
    "scope-or-coverage",
  ],
  [
    "foreign clock",
    (x) => {
      x.capture.grant.clock = "unmapped";
    },
    "writer-binding",
  ],
  [
    "different grant",
    (x) => {
      x.capture.grant.request++;
    },
    "writer-binding",
  ],
  [
    "recycled DB",
    (x) => {
      x.capture.grant.generation = "other";
    },
    "writer-binding",
  ],
  [
    "other event",
    (x) => {
      x.capture.grant.event = "K:user";
    },
    "writer-binding",
  ],
  [
    "missing bracket",
    (x) => {
      x.capture.enters = [];
    },
    "incomplete-native-window",
  ],
  [
    "publication failure only",
    (x) => {
      x.leave.op = "publication";
      x.capture.enters = [{ ...x.leave, lo: 8, hi: 8, ref: "writer:8" }];
    },
    "no-unique-native-failure",
  ],
  [
    "SQLITE_IOERR",
    (x) => {
      x.leave.errcode = 10;
    },
    "unsupported-native-error",
  ],
  [
    "temporary file",
    (x) => {
      x.op.fileIncarnation = "temporary";
    },
    "ambiguous-file-generation",
  ],
  [
    "fd reused",
    (x) => {
      x.op.openRef = "open-3";
    },
    "ambiguous-file-generation",
  ],
  [
    "file alias",
    (x) => {
      x.capture.scope.files = [x.catalog, { ...x.catalog }];
    },
    "ambiguous-file-generation",
  ],
  [
    "other mount",
    (x) => {
      x.op.mount = "other";
    },
    "no-unique-synchronous-enospc",
  ],
  [
    "filler thread",
    (x) => {
      x.op.task.tid = 11;
    },
    "no-unique-synchronous-enospc",
  ],
  [
    "recycled TID",
    (x) => {
      x.op.task.taskBirth = "8";
    },
    "no-unique-synchronous-enospc",
  ],
  [
    "successful syscall",
    (x) => {
      x.op.rc = 0;
    },
    "no-unique-synchronous-enospc",
  ],
  [
    "competing failure",
    (x) => {
      x.trace.operations.push({ ...x.op });
    },
    "no-unique-synchronous-enospc",
  ],
  [
    "no causal evidence",
    (x) => {
      x.op.cause.ref = "";
    },
    "no-unique-synchronous-enospc",
  ],
  [
    "unrelated error",
    (x) => {
      x.op.cause.nativeLeaveRef = "other";
    },
    "no-unique-synchronous-enospc",
  ],
  [
    "masked reservation",
    (x) => {
      x.capture.trace.operations = [{ ...x.op, cause: { ...x.op.cause, propagation: "masked" } }];
    },
    "no-unique-synchronous-enospc",
  ],
  [
    "deferred writeback",
    (x) => {
      x.capture.trace.operations = [
        { ...x.op, cause: { ...x.op.cause, route: "deferred-request" } },
      ];
    },
    "no-unique-synchronous-enospc",
  ],
  [
    "ambiguous reservation",
    (x) => {
      x.op.reservations.push({ ...x.reservation });
    },
    "metadata-not-attributed",
  ],
  [
    "overlapping clocks",
    (x) => {
      x.reservation.hi = 11;
    },
    "metadata-not-attributed",
  ],
  [
    "filler reservation",
    (x) => {
      x.reservation.task.tid++;
    },
    "metadata-not-attributed",
  ],
  [
    "data",
    (x) => {
      x.reservation.val = 1;
    },
    "metadata-not-attributed",
  ],
  [
    "mixed",
    (x) => {
      x.reservation.val = 5;
    },
    "metadata-not-attributed",
  ],
  [
    "other filesystem",
    (x) => {
      x.reservation.fsid = "other";
    },
    "metadata-not-attributed",
  ],
];
describe("SR-01 independent I/O projection", () => {
  it("correlates a synchronous WAL failure without implying rollback", () => {
    const { plan, w, capture } = example();
    const result = projectStorageIo(plan, w, capture);
    expect(result).toMatchObject({
      fields: {
        error: { ref: "writer:12", code: "SQLITE_FULL", io: "controller:11", eventId: "E" },
        allocation: { ref: "allocator:10", io: "controller:11" },
        ioLink: {
          ref: "controller:11",
          allocationRef: "allocator:10",
          errorRef: "writer:12",
          appendRef: "writer:4",
          transactionRef: "writer:6",
          databaseFileIncarnation: "wal-gen-1",
        },
      },
    });
    expect(result).not.toHaveProperty("fields.rollback");
  });
  it("requires a real data grant in the failing buffered-write iteration", () => {
    const x = example();
    const check = {
      ...x.reservation,
      ref: "data-check",
      lo: 9.5,
      hi: 9.5,
      openRef: x.op.openRef,
      enterRef: x.op.enter.ref,
      iterationRef: "batch-1",
      functionName: "btrfs_check_data_free_space",
      alignedBytes: 4096,
      rc: 0,
    };
    const project = (...dataChecks: (typeof check)[]) => {
      x.capture.trace.operations = [
        {
          ...x.op,
          cause: { ...x.op.cause, bufferedIterationRef: "batch-1" },
          dataChecks,
        },
      ];
      const p = projectStorageIo(x.plan, x.w, x.capture);
      if ("omitted" in p) throw new Error(p.omitted);
      return p.fields.allocation.dataGrant;
    };
    expect(project(check)).toMatchObject({
      ref: "data-check",
      allocationRef: "allocator:10",
      io: "controller:11",
      bytes: 4096,
    });
    expect(project()).toBeUndefined();
    expect(project(check, check)).toBeUndefined();
    expect(project({ ...check, rc: -28 })).toBeUndefined();
    expect(project({ ...check, iterationRef: "earlier-batch" })).toBeUndefined();
    expect(project({ ...check, enterRef: "other-syscall" })).toBeUndefined();
    expect(project({ ...check, task: { ...check.task, taskBirth: "other" } })).toBeUndefined();
    expect(project({ ...check, hi: x.reservation.lo })).toBeUndefined();
  });

  it.each(adverse)("%s remains unqualified", (_title, mutate, reason) => {
    const x = example();
    mutate(x);
    expect(projectStorageIo(x.plan, x.w, x.capture)).toEqual({ omitted: reason });
  });
});
