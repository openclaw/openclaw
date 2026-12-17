// UNRUN. Synthetic sealed-file inputs exercise the extraction/bridge; no product or kernel proof.
import { createHash } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { bridgeFStorageIo, type ExternalStorageIo } from "./storage-io-native.js";
import type { StoragePlan } from "./storage-outcome.js";
import { openStorageRecords, type RecordOwners } from "./storage-records.js";

const hash = (s: Uint8Array | string) => createHash("sha256").update(s).digest("hex");
const uuid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const attempt = "trial",
  session = "S",
  run = "f",
  command = uuid(20),
  event = "evt",
  source = uuid(2),
  host = uuid(1),
  generation = uuid(3),
  transaction = uuid(4),
  mainFile = "111:222",
  store = "store",
  call = "call_x|fc_item",
  receiver = uuid(10);
const plan: StoragePlan = {
  attempt,
  session,
  store,
  branch: "branch",
  anchor: "a",
  volume: "volume",
  fsid: "fs",
  kernelBuild: "build",
  traceFormatHash: "fmt",
  abi: "v6.12-space-info-flags",
  call,
  account: "default",
  room: "room",
  nonce: "nonce",
  turns: {
    C: { run: "c", requestKey: "c", input: "ci", answer: "ca" },
    F: { run, requestKey: run, input: "fi", answer: "fa" },
    R: { run: "r", requestKey: "r", input: "ri", answer: "ra" },
  },
};
type Mode =
  | "explicit"
  | "auto"
  | "error-only"
  | "retry"
  | "multiple-errors"
  | "publication"
  | "committed-throw"
  | "unknown"
  | "generic-code"
  | "dropped"
  | "unpaired"
  | "orphan"
  | "uncalibrated"
  | "duplicate-end"
  | "foreign-transaction";
function build(mode: Mode) {
  const rows: Record<string, unknown>[] = [];
  const put = (kind: string, src: string, extra: Record<string, unknown> = {}) => {
    const seq = rows.length;
    rows.push({ kind, seq, attempt, source: src, monoNs: String(10 + seq * 3), ...extra });
    return seq;
  };
  const task = {
    boot: uuid(5),
    pidNs: "pid:[11]",
    mountNs: "mnt:[12]",
    pid: 80,
    tid: 86,
    processBirth: "1",
    taskBirth: "2",
    nodeThreadId: 999,
  };
  put("ready", host, { ...task, role: "gateway" });
  put("ready", source, { ...task, role: "shared-host" });
  put("control-admitted", source, {
    actor: 7,
    request: 4,
    mainFile,
    generation,
    openedRole: "main",
  });
  const bind = { run, session, call, receiver },
    orig = hash("original"),
    app = hash("decorated");
  const t = put("tool-return", host, {
    ...bind,
    digest: orig,
    expectedAppendDigest: app,
    storageForm: "add-run-id",
  });
  const full = {
    ...bind,
    command,
    event,
    returnDigest: orig,
    appendDigest: app,
    wireSha256: hash("literal bytes"),
    toolReturnRef: "sha256:" + hash(JSON.stringify(rows[t])) + ":" + t,
  };
  put("host-bind", host, full);
  put("decoded", source, { ...full, actor: 7, request: 8, optionalIdentityAtDecode: "absent" });
  put("outer", source, { command, transaction });
  put("admitted", source, {
    actor: 7,
    request: 8,
    mainFile,
    generation,
    command,
    event,
    transaction,
    openedRole: "main",
  });
  const step = (op: string, result: "ok" | "threw", extra: Record<string, unknown> = {}) => {
    const pair = { command, transaction, op, bracket: uuid(rows.length + 40) };
    put("native-enter", source, pair);
    put("native-leave", source, { ...pair, result, ...extra });
    return pair;
  };
  const first = step("insert-iterate", "ok");
  const err = step(
    "insert-advance",
    mode === "publication" ? "ok" : "threw",
    mode === "publication"
      ? {}
      : mode === "generic-code"
        ? { code: 13 }
        : { errcode: 13, sqliteExtendedCode: 13, errno: -28 },
  );
  if (mode === "retry") step("insert-advance", "ok");
  if (mode === "multiple-errors") step("insert-all", "threw", { errno: 28 });
  if (mode === "unpaired") rows.at(-1)!.bracket = uuid(99);
  if (mode === "foreign-transaction") rows.at(-1)!.transaction = uuid(98);
  if (mode === "orphan")
    put("native-leave", uuid(91), {
      command: uuid(92),
      transaction,
      op: first.op,
      bracket: first.bracket,
      result: "ok",
    });
  if (mode === "duplicate-end") put("native-leave", source, { ...err, result: "threw" });
  const committed = mode === "publication" || mode === "committed-throw";
  if (committed) step("commit", "ok");
  else if (mode === "auto")
    put("outer-recovery", source, { command, transaction, outcome: "auto-rollback" });
  else if (mode !== "error-only" && mode !== "unknown") {
    step("rollback", "ok");
    put("outer-recovery", source, { command, transaction, outcome: "rollback" });
  }
  put("execute-end", source, { command, actor: 7, request: 8 });
  const outcome = committed
    ? "committed-with-publication-failure"
    : mode === "unknown"
      ? "unknown"
      : "rolled-back";
  put("host-reconcile", host, {
    command,
    native: mode === "unknown" ? "unknown" : "completed",
    reply: committed ? "committed" : outcome,
    outcome,
  });
  put("host-return", host, { ...full, outcome });
  return rows;
}
async function fixture(mode: Mode) {
  const root = await mkdtemp(join(tmpdir(), "native-bridge-")),
    fd = await open(join(root, "writer"), "wx+", 0o600);
  try {
    const rows = build(mode),
      data = Buffer.from(rows.map((r) => JSON.stringify(r) + "\n").join("")),
      sha256 = hash(data);
    await fd.writeFile(data);
    await fd.sync();
    const st = await fd.stat({ bigint: true }),
      dev = String(st.dev),
      ino = String(st.ino);
    const seal = Buffer.from(
      JSON.stringify({
        format: "sr01-writer-finish-v3",
        attempt,
        session,
        mainFile,
        dev,
        ino,
        bytes: data.length,
        sha256,
        transportComplete: mode !== "dropped",
        admitted: "before",
        retained: "retained",
      }),
    );
    const api: RecordOwners = {
      retention: (q) => ({
        query: { ...q },
        evidence: "retained",
        mainFsid: "src",
        sinkFsid: "dst",
        mainVolume: "a",
        sinkVolume: "b",
        mainDomain: "src",
        sinkDomain: "dst",
      }),
      calibration: (q) =>
        mode === "uncalibrated" && q.ref.endsWith("slot=9")
          ? undefined
          : {
              clock: "common",
              lo: Number(q.loNs),
              hi: Number(q.hiNs),
              evidence: "cal:" + q.source,
            },
      physical: (q) => ({ ...q, evidence: "bound:main", store, branch: "branch" }),
      emptyFile: async () => {
        throw new Error("no DB checkpoint");
      },
    };
    const s = {
      attempt,
      agent: "qa",
      physical: session,
      mainFile,
      key: "agent:qa:test",
      path: "/not-opened",
    };
    const records = openStorageRecords(s, api, new AbortController().signal);
    await records.attachFinishedWriter(
      {
        ...s,
        fault: {
          key: run,
          rpc: {
            id: "rpc",
            key: run,
            run,
            session,
            inputTextSha256: hash("input"),
            sourceRef: "wire:1",
          },
        },
      },
      { descriptor: { file: fd, dev, ino }, seal, retainedSealSha256: hash(seal) },
    );
    const stamp = (ref: string, lo: number) => ({
      origin: "controller" as const,
      attempt,
      ref,
      clock: "common",
      lo,
      hi: lo,
    });
    const external: ExternalStorageIo = {
      scope: {
        stamp: stamp("scope", 0),
        clock: "common",
        store,
        volume: "volume",
        fsid: "fs",
        mount: "mount",
        kernelBuild: "build",
        traceFormatHash: "fmt",
        abi: "v6.12-space-info-flags",
        mainFile,
        generation,
        files: [],
      },
      trace: {
        begin: stamp("trace-start", 1),
        end: stamp("trace-end", 1000),
        dropped: 0,
        complete: true,
        quotaExcluded: true,
        operations: [],
      },
    };
    return { report: records.report(), external, sha256 };
  } finally {
    await fd.close();
    await rm(root, { recursive: true, force: true });
  }
}
it("uses native PID/TID and original d stamp; passes both external inputs by identity, with every bracket", async () => {
  const { report, external, sha256 } = await fixture("explicit");
  const r = bridgeFStorageIo(plan, report, external);
  if (!("capture" in r)) throw new Error(r.omitted);
  const c = r.capture;
  expect(c.scope).toBe(external.scope);
  expect(c.trace).toBe(external.trace);
  expect(c.ready).toMatchObject({
    pid: 80,
    tid: 86,
    pidNs: "pid:[11]",
    mountNs: "mnt:[12]",
    taskBirth: "2",
  });
  expect(c.ready).not.toHaveProperty("nodeThreadId");
  expect(c.decoded).toMatchObject({
    actor: 7,
    request: 8,
    ref: report.window.decodedAppend!.ref,
    lo: report.window.decodedAppend!.lo,
    hi: report.window.decodedAppend!.hi,
  });
  expect(c.grant).toMatchObject({
    command,
    event,
    transaction,
    actor: 7,
    request: 8,
    mainFile,
    generation,
  });
  expect(c.enters.map((x) => x.op)).toEqual(["insert-iterate", "insert-advance", "rollback"]);
  expect(c.leaves.map((x) => x.result)).toEqual(["ok", "threw", "ok"]);
  expect(c.leaves[1]).toMatchObject({
    errcode: 13,
    sqliteExtendedCode: 13,
    errno: -28,
    ref: "sha256:" + sha256 + "#slot=11",
  });
  expect(r.settlement.kind).toBe("explicit-outer-rollback");
  if (r.settlement.kind !== "explicit-outer-rollback") throw new Error("no explicit rollback");
  expect(r.settlement.rollback).toMatchObject({
    failedLeaveRef: c.leaves[1]!.ref,
    rollbackLeaveRef: c.leaves[2]!.ref,
    transaction,
  });
  expect(r.settlement.rollback).not.toHaveProperty("io");
  expect(r.settlement.rollback).not.toHaveProperty("fsid");
});
it.each([
  ["auto", "owner-observed-auto-rollback"],
  ["error-only", "error-only"],
  ["unknown", "unknown"],
  ["retry", "explicit-outer-rollback"],
  ["multiple-errors", "explicit-outer-rollback"],
  ["publication", "committed-with-publication-failure"],
  ["generic-code", "explicit-outer-rollback"],
] as const)("keeps %s distinct", async (mode, want) => {
  const { report, external } = await fixture(mode);
  const r = bridgeFStorageIo(plan, report, external);
  if (!("capture" in r)) throw new Error(r.omitted);
  expect(r.settlement.kind).toBe(want);
  if (mode === "auto") expect(r.settlement).not.toHaveProperty("rollback.rollbackLeaveRef");
  if (mode === "retry")
    expect(r.settlement.laterNonRollbackLeaveRefs).toEqual([r.capture.leaves[2]!.ref]);
  if (mode === "multiple-errors") expect(r.settlement.failedLeaveRefs).toHaveLength(2);
  if (mode === "retry" || mode === "multiple-errors")
    expect(r.settlement).not.toHaveProperty("rollback.failedLeaveRef");
  if (mode === "publication") {
    expect(r.settlement.successfulCommitRefs).toHaveLength(1);
    expect(r.settlement).not.toHaveProperty("rollback");
  }
  if (mode === "generic-code") {
    expect(r.capture.leaves[1]).not.toHaveProperty("errcode");
    expect(r.capture.leaves[1]).not.toHaveProperty("errno");
  }
});
it.each([
  "dropped",
  "unpaired",
  "duplicate-end",
  "uncalibrated",
  "orphan",
  "committed-throw",
  "foreign-transaction",
] as const)("does not silently filter or qualify %s", async (mode) => {
  const { report, external } = await fixture(mode);
  expect(bridgeFStorageIo(plan, report, external)).toHaveProperty("omitted");
});
it("rejects a missing external trace, foreign clock/generation, copied report, or removed complete successful pair", async () => {
  const { report, external } = await fixture("explicit");
  expect(bridgeFStorageIo(plan, report)).toHaveProperty("omitted");
  expect(
    bridgeFStorageIo(plan, report, { ...external, trace: { ...external.trace, dropped: 1 } }),
  ).toHaveProperty("omitted");
  for (const scope of [
    { ...external.scope, generation: "other" },
    { ...external.scope, clock: "uncalibrated" },
    { ...external.scope, generation: 1 },
    { ...external.scope, mainFile: "111:333" },
  ])
    expect(bridgeFStorageIo(plan, report, { ...external, scope })).toHaveProperty("omitted");
  expect(bridgeFStorageIo(plan, structuredClone(report), external)).toHaveProperty("omitted");
  const cut = report.native.filter((r) => r.op !== "insert-iterate");
  report.native = cut;
  expect(bridgeFStorageIo(plan, report, external)).toHaveProperty("omitted");
});

it.each([
  ["explicit", "explicit-outer-rollback"],
  ["auto", "owner-observed-auto-rollback"],
  ["publication", "committed-with-publication-failure"],
  ["unknown", "unknown"],
  ["multiple-errors", "explicit-outer-rollback"],
] as const)(
  "retains %s without R or a controller capture; never supplies a physical cause",
  async (mode, want) => {
    const { report } = await fixture(mode);
    const result = bridgeFStorageIo(
      { attempt, session, call, store, turns: { F: { run } } },
      report,
    );
    expect(result).toHaveProperty("omitted", "external-scope-or-trace-unavailable");
    expect(result).not.toHaveProperty("capture");
    expect(result.settlement?.kind).toBe(want);
    expect(result.settlement).not.toHaveProperty("rollback.io");
    if (mode === "multiple-errors")
      expect(result.settlement).not.toHaveProperty("rollback.failedLeaveRef");
  },
);
it("a truncated trace cannot upgrade a rollback to physical attribution", async () => {
  const { report, external } = await fixture("explicit");
  const result = bridgeFStorageIo(plan, report, {
    ...external,
    trace: { ...external.trace, dropped: 1 },
  });
  expect(result).toHaveProperty("omitted", "controller-reported-incomplete-trace");
  expect(result.settlement?.kind).toBe("explicit-outer-rollback");
  expect(result).not.toHaveProperty("capture");
});
it("a differently scoped report cannot supply even a native settlement", async () => {
  const { report } = await fixture("explicit");
  const result = bridgeFStorageIo(
    { attempt, session, call, store, turns: { F: { run: "other" } } },
    report,
  );
  expect(result).toHaveProperty("omitted");
  expect(result).not.toHaveProperty("settlement");
});
it("loss of a whole native pair is not repaired by a matching scope", async () => {
  const { report, external } = await fixture("explicit");
  report.native = report.native.filter((x) => x.op !== "insert-iterate");
  const result = bridgeFStorageIo(plan, report, external);
  expect(result).toHaveProperty("omitted", "not-the-original-completed-F-report");
  expect(result).not.toHaveProperty("settlement");
});
