// SR-01, observer side only. Pure projection, not a launch gate or product verdict.
// Inputs are decoded, authenticated records from a complete, bounded capture. Never
// deserialize a StorageWindow from the workload and treat its io fields as evidence.
import type { Stamp, StoragePlan, StorageWindow } from "./storage-outcome.js";

type Task = {
  boot: string;
  pidNs: string;
  mountNs: string;
  pid: number;
  processBirth: string;
  tid: number;
  taskBirth: string;
};
type FileIdentity = { mainFile: string; generation: string | number };
type Writer = Stamp & { source: string };
type Grant = Writer &
  FileIdentity & {
    actor: number;
    request: number;
    openedRole: "main";
    command: string;
    event: string;
    transaction: string;
  };
type Step = Writer & {
  transaction: string;
  command: string;
  op: string;
  bracket: string;
};
type NativeExit = Step & {
  result: "ok" | "threw";
  errcode?: number;
  sqliteCode?: number;
  sqliteExtendedCode?: number;
  errno?: number;
};
type Reservation = Stamp & {
  fsid: string;
  tracepoint: string;
  type: string;
  reserve: number;
  bytes: number;
  val: number;
};
type FileOp = {
  enter: Stamp;
  exit: Stamp;
  task: Task;
  fd: number;
  openRef: string;
  fileIncarnation: string;
  mount: string;
  fsid: string;
  rc: number;
  // From retained kernel propagation evidence, not selected by clock proximity.
  cause?: {
    ref: string;
    reservationRef: string;
    bufferedIterationRef?: string;
    exitRef: string;
    nativeLeaveRef: string;
    // Callee return propagated without a successful recovery/retry in between.
    propagation: "direct" | "masked" | "unknown";
    route: "synchronous-task" | "deferred-request";
  };
  reservations: readonly (Reservation & { task: Task })[];
  dataChecks?: readonly (Stamp & {
    task: Task;
    fsid: string;
    openRef: string;
    enterRef: string;
    iterationRef: string;
    functionName: string;
    alignedBytes: number;
    rc: number;
  })[];
};
export type StorageIoCapture = {
  // External control run and target file catalog, not the QA writer's openedRole.
  scope: FileIdentity & {
    stamp: Stamp;
    store: string;
    fsid: string;
    volume: string;
    mount: string;
    kernelBuild: string;
    traceFormatHash: string;
    abi: string;
    clock: string;
    files: readonly (FileIdentity & {
      fileIncarnation: string;
      role: "main" | "wal" | "journal";
      openRef: string;
      fd: number;
      mount: string;
      fsid: string;
      from: Stamp;
      through: Stamp;
    })[];
  };
  ready: Writer & Task;
  decoded: Writer & { actor: number; request: number };
  grant: Grant;
  // Exactly the selected append's full bracket inventory, including successful calls.
  enters: readonly Step[];
  leaves: readonly NativeExit[];
  // Independent task trace, covering the entire selected command, not filtered by errno.
  trace: {
    begin: Stamp;
    end: Stamp;
    dropped: number;
    complete: boolean;
    quotaExcluded: boolean;
    operations: readonly FileOp[];
  };
};
type Fields = Required<Pick<StorageWindow, "ioLink" | "allocation" | "error">>;
type Projection = { fields: Fields; sources: string[] } | { omitted: string };

function sameTask(a: Task, b: Task) {
  return (
    a.pid === b.pid &&
    a.tid === b.tid &&
    a.boot === b.boot &&
    a.pidNs === b.pidNs &&
    a.mountNs === b.mountNs &&
    a.processBirth === b.processBirth &&
    a.taskBirth === b.taskBirth
  );
}
function exactFile(a: FileIdentity, b: FileIdentity) {
  return a.mainFile === b.mainFile && a.generation === b.generation;
}
function stamp(s: Stamp): Stamp {
  // Do not spread arbitrary attributes from native or kernel records into the export.
  return { ref: s.ref, origin: s.origin, attempt: s.attempt, clock: s.clock, lo: s.lo, hi: s.hi };
}
function nativeCode(f: NativeExit) {
  // SQLite primary or extended fields only. Never reinterpret generic code 13
  // (which can mean EACCES) as SQLITE_FULL. Unsupported VFS mappings stay unknown.
  const codes = [f.errcode, f.sqliteCode, f.sqliteExtendedCode].filter(
    (v): v is number => v !== undefined,
  );
  if (codes.some((v) => !Number.isSafeInteger(v) || v < 0 || v % 256 !== 13)) return;
  if (f.errno !== undefined && f.errno !== 28 && f.errno !== -28) return;
  if (codes.length) return "SQLITE_FULL";
  if (f.errno !== undefined) return "ENOSPC";
}

export function projectStorageIo(
  plan: StoragePlan,
  w: Pick<StorageWindow, "append" | "decodedAppend">,
  capture?: StorageIoCapture,
): Projection {
  const { append: a, decodedAppend: d } = w;
  if (!a || !d || !capture) return { omitted: "missing-writer-or-capture" };
  const { scope: s, ready: r, decoded: b, grant: g, trace: t, enters, leaves } = capture;
  const valid = (x: Stamp, origin: Stamp["origin"]) =>
    x.origin === origin &&
    !!x.ref &&
    x.attempt === plan.attempt &&
    x.clock === s.clock &&
    Number.isFinite(x.lo) &&
    Number.isFinite(x.hi) &&
    x.lo <= x.hi;
  const writer = (x: Writer) => valid(x, "writer") && x.source === r.source;
  const before = (x: Stamp, y: Stamp) => x.hi < y.lo && x.ref !== y.ref;
  if (
    !s.clock ||
    !valid(s.stamp, "controller") ||
    s.abi !== "v6.12-space-info-flags" ||
    s.abi !== plan.abi ||
    !s.kernelBuild ||
    !s.traceFormatHash ||
    s.kernelBuild !== plan.kernelBuild ||
    s.traceFormatHash !== plan.traceFormatHash ||
    !s.mount ||
    !s.fsid ||
    s.fsid !== plan.fsid ||
    s.volume !== plan.volume ||
    s.store !== plan.store ||
    !s.mainFile ||
    !(typeof s.generation === "string"
      ? s.generation.length > 0
      : Number.isSafeInteger(s.generation) && s.generation >= 0) ||
    t.complete !== true ||
    t.dropped !== 0 ||
    t.quotaExcluded !== true ||
    !valid(t.begin, "controller") ||
    !valid(t.end, "controller") ||
    !before(s.stamp, a) ||
    !before(t.begin, a)
  )
    return { omitted: "scope-or-coverage" };

  // Higher-level occurrence/content checks still belong to reviewStorageWindow.
  if (
    !valid(a, "writer") ||
    !writer(d) ||
    !writer(b) ||
    !writer(g) ||
    !writer(r) ||
    !r.source ||
    !r.boot ||
    !r.pidNs ||
    !r.mountNs ||
    !r.processBirth ||
    !r.taskBirth ||
    !Number.isSafeInteger(r.tid) ||
    !Number.isSafeInteger(r.pid) ||
    r.tid <= 0 ||
    r.pid <= 0 ||
    a.source === r.source ||
    !a.source ||
    !a.commandId ||
    !a.eventId ||
    a.store !== s.store ||
    a.method !== "session.actor.appendToolResult" ||
    a.session !== plan.session ||
    a.run !== plan.turns.F.run ||
    a.call !== plan.call ||
    a.call !== d.call ||
    a.run !== d.run ||
    a.session !== d.session ||
    a.receiverId !== d.receiverId ||
    a.toolReturnRef !== d.toolReturnRef ||
    a.commandId !== d.commandId ||
    a.eventId !== d.eventId ||
    b.ref !== d.ref ||
    b.lo !== d.lo ||
    b.hi !== d.hi ||
    !Number.isSafeInteger(b.actor) ||
    !Number.isSafeInteger(b.request) ||
    b.actor !== g.actor ||
    b.request !== g.request ||
    g.command !== a.commandId ||
    g.event !== a.eventId ||
    !g.transaction ||
    g.openedRole !== "main" ||
    !exactFile(s, g) ||
    !before(r, a) ||
    !before(a, d) ||
    !before(d, g)
  )
    return { omitted: "writer-binding" };

  const scoped = (x: Step) =>
    writer(x) &&
    !!x.bracket &&
    x.command === g.command &&
    x.transaction === g.transaction &&
    before(g, x) &&
    before(x, t.end);
  const ends = new Map(leaves.map((x) => [x.bracket, x]));
  if (
    !enters.length ||
    enters.length !== leaves.length ||
    ends.size !== leaves.length ||
    new Set(enters.map((x) => x.bracket)).size !== enters.length ||
    !enters.every((x) => {
      const end = ends.get(x.bracket);
      return end && scoped(x) && scoped(end) && x.op === end.op && before(x, end);
    })
  )
    return { omitted: "incomplete-native-window" };
  const errors = leaves.filter((x) => x.result !== "ok");
  const f = errors[0];
  if (
    errors.length !== 1 ||
    !f ||
    f.result !== "threw" ||
    !["insert-run", "insert-all", "insert-iterate", "insert-advance", "commit"].includes(f.op)
  ) {
    return { omitted: "no-unique-native-failure" };
  }
  const start = enters.find((x) => x.bracket === f.bracket);
  const code = nativeCode(f);
  if (!start || !code) return { omitted: "unsupported-native-error" };
  for (const end of leaves) {
    if (end === f || end.op === "rollback") continue;
    if (!before(end, start)) return { omitted: "possible-native-retry" };
  }

  // Trace records are paired by kernel task identity and syscall occurrence upstream.
  // Reject any other failed same-task file operation in the candidate interval, even
  // if its exact order is uncertain. Never choose the closest reservation.
  const ops = t.operations.filter((x) => sameTask(r, x.task));
  if (
    s.files.some(
      (x) =>
        !valid(x.from, "controller") ||
        !valid(x.through, "controller") ||
        !before(x.from, x.through),
    )
  )
    return { omitted: "ambiguous-file-generation" };
  if (
    ops.some(
      (x) =>
        !valid(x.enter, "controller") ||
        !valid(x.exit, "controller") ||
        !before(x.enter, x.exit) ||
        !Number.isSafeInteger(x.rc),
    )
  )
    return { omitted: "unusable-syscall" };
  const failures = ops.filter((x) => x.rc < 0 && !before(x.exit, start) && !before(f, x.enter));
  const op = failures[0];
  if (
    failures.length !== 1 ||
    !op ||
    op.rc !== -28 ||
    !before(start, op.enter) ||
    !before(op.exit, f) ||
    op.mount !== s.mount ||
    op.fsid !== s.fsid ||
    !Number.isSafeInteger(op.fd) ||
    op.fd < 0 ||
    !op.openRef ||
    !op.fileIncarnation ||
    !op.cause?.ref ||
    op.cause.exitRef !== op.exit.ref ||
    op.cause.nativeLeaveRef !== f.ref ||
    op.cause.propagation !== "direct" ||
    op.cause.route !== "synchronous-task"
  ) {
    return { omitted: "no-unique-synchronous-enospc" };
  }
  const bindings = s.files.filter(
    (x) => x.fd === op.fd && !before(x.through, op.enter) && !before(op.exit, x.from),
  );
  const file = bindings[0];
  if (
    bindings.length !== 1 ||
    !file ||
    !valid(file.from, "controller") ||
    !valid(file.through, "controller") ||
    !before(file.from, op.enter) ||
    !before(op.exit, file.through) ||
    file.openRef !== op.openRef ||
    file.fileIncarnation !== op.fileIncarnation ||
    !exactFile(s, file) ||
    file.mount !== s.mount ||
    file.fsid !== s.fsid ||
    !["main", "wal", "journal"].includes(file.role)
  )
    return { omitted: "ambiguous-file-generation" };

  const q = op.reservations[0];
  if (
    op.reservations.length !== 1 ||
    !q ||
    !valid(q, "allocator") ||
    !sameTask(q.task, r) ||
    q.ref !== op.cause.reservationRef ||
    !before(op.enter, q) ||
    !before(q, op.exit) ||
    q.fsid !== s.fsid ||
    q.tracepoint !== "btrfs_space_reservation" ||
    q.type !== "space_info:enospc" ||
    q.reserve !== 1 ||
    !Number.isSafeInteger(q.bytes) ||
    q.bytes <= 0 ||
    !Number.isSafeInteger(q.val) ||
    q.val < 0 ||
    q.val % 8 !== 4
  )
    return { omitted: "metadata-not-attributed" };

  const sources = [
    s.stamp,
    r,
    a,
    d,
    g,
    start,
    op.enter,
    q,
    op.exit,
    f,
    file.from,
    file.through,
    t.begin,
    t.end,
  ].map((x) => x.ref);
  sources.push(op.cause.ref);
  if (new Set(sources).size !== sources.length) return { omitted: "reused-source" };
  const io = op.exit.ref;
  const check = op.dataChecks?.[0];
  const iterationRef = op.cause.bufferedIterationRef;
  const dataGrant =
    check &&
    op.dataChecks?.length === 1 &&
    valid(check, "allocator") &&
    check.functionName === "btrfs_check_data_free_space" &&
    check.rc === 0 &&
    Number.isSafeInteger(check.alignedBytes) &&
    check.alignedBytes > 0 &&
    sameTask(check.task, op.task) &&
    check.fsid === op.fsid &&
    check.openRef === op.openRef &&
    check.enterRef === op.enter.ref &&
    iterationRef &&
    check.iterationRef === iterationRef &&
    before(op.enter, check) &&
    before(check, q) &&
    new Set([...sources, check.ref, iterationRef]).size === sources.length + 2
      ? { ...stamp(check), iterationRef, allocationRef: q.ref, io, bytes: check.alignedBytes }
      : undefined;
  if (dataGrant) sources.push(dataGrant.ref, dataGrant.iterationRef);
  return {
    sources,
    fields: {
      ioLink: {
        ...stamp(op.exit),
        allocationRef: q.ref,
        errorRef: f.ref,
        appendRef: a.ref,
        writerTaskBirth: r.taskBirth,
        databaseFileIncarnation: file.fileIncarnation,
        transactionRef: g.ref,
        failedFileOpRef: op.exit.ref,
        errno: 28,
        route: "synchronous-task",
      },
      allocation: {
        ...stamp(q),
        volume: s.volume,
        fsid: q.fsid,
        io,
        kernelBuild: s.kernelBuild,
        traceFormatHash: s.traceFormatHash,
        tracepoint: q.tracepoint,
        type: q.type,
        val: q.val,
        ...(dataGrant ? { dataGrant } : {}),
      },
      error: {
        ...stamp(f),
        session: d.session,
        run: d.run,
        store: s.store,
        method: a.method,
        commandId: f.command,
        eventId: g.event,
        fsid: s.fsid,
        volume: s.volume,
        io,
        code,
      },
    },
  };
}
