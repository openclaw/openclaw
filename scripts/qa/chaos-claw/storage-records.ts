// SR-01 source proposal only. No auto-run, CLI, target discovery, product hook, controller or verdict.
import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { resolveGlobalSingleton } from "../../../src/shared/global-singleton.js";
import {
  captureFromWriterEvidence,
  compareStorageReads,
  lookupFromWriterFile,
  type FinishedWriterFile,
  type LiveReaderPlan,
  type ReadReceipt,
} from "./storage-fresh-reader.js";
import { bindToolReturn, type StorageWindow, type Stamp } from "./storage-outcome.js";
import { armStorageWriterSink } from "./writer-witness-sink.js";

type Stage = keyof StorageWindow["reads"];
type Data = Extract<ReadReceipt, { kind: "read" }>;
type View = NonNullable<StorageWindow["reads"]["control"]>;
type Row = View["rows"][number];
type ArmInput = Parameters<typeof armStorageWriterSink>[0];
type Raw = Record<string, unknown>;
const hash = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/u.test(v);
const token = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z0-9:_@.\-]{1,256}$/u.test(v);
const wholeCall = (v: unknown): v is string =>
  typeof v === "string" && /^call_[\w-]{1,59}\|fc_[\w-]{1,61}$/u.test(v);
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const requireFact = (ok: unknown, why: string) => {
  if (!ok) throw new Error(why);
};
const locator = (sha: string, part: string) => "sha256:" + sha + "#" + part;

// Descriptors, inventory, actual calibrations and cross-boundary proofs belong to the existing
// evidence owner. No caller-supplied "passed", mutation, file creation or default clock mapping.
export type EvidenceFile = { file: FileHandle; dev: string; ino: string };
export type CalibrationQuery = {
  origin: "reader" | "writer";
  attempt: string;
  ref: string;
  source: string;
  loNs: string;
  hiNs: string;
};
export type PhysicalQuery = {
  attempt: string;
  sourceRef: string;
  mainFile: string;
  session: string;
  agentKey: string;
  readerHandle?: string;
  leaf?: string;
  writerGeneration?: string | number;
};
export type RetentionQuery = {
  attempt: string;
  mainFile: string;
  dev: string;
  ino: string;
  point: "before" | "retained";
  sha256?: string;
};
export type Placement = {
  evidence: string;
  query: RetentionQuery;
  mainFsid: string;
  sinkFsid: string;
  mainVolume: string;
  sinkVolume: string;
  mainDomain: string;
  sinkDomain: string;
};
export type RecordOwners = {
  retention(q: Readonly<RetentionQuery>): Placement | undefined;
  calibration(
    q: Readonly<CalibrationQuery>,
  ): { evidence: string; clock: string; lo: number; hi: number } | undefined;
  // Per-observation independent proof of this file generation AND the actual logical branch,
  // not a preregistered label copied back. Reader handle incarnation is never a writer generation.
  physical(q: Readonly<PhysicalQuery>):
    | {
        evidence: string;
        sourceRef: string;
        attempt: string;
        mainFile: string;
        session: string;
        agentKey: string;
        store: string;
        branch: string;
        writerGeneration?: string | number;
      }
    | undefined;
  emptyFile(stage: Stage): Promise<EvidenceFile>;
};
export type CompletedWriter = {
  descriptor: EvidenceFile;
  // Exact finish-seal bytes acquired and retained off-volume from the actual host wrapper below.
  seal: Uint8Array;
  retainedSealSha256: string;
};
export type RecordScope = Pick<
  LiveReaderPlan,
  "attempt" | "agent" | "key" | "physical" | "path" | "mainFile"
>;
export type ReturnGate = {
  readonly attempt: string;
  readonly session: string;
  readonly faultRpc: string;
  readonly faultRun: string;
  readonly snapshot: string;
  readonly faultSendRef: string;
};
type Send = NonNullable<NonNullable<StorageWindow["chat"]["F"]>["send"]>;
const refId = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 512 && /^[a-zA-Z0-9_:#.=\[\]@\/-]+$/u.test(v);
// Adapter from the actual mounted epoch/request pair, not a prediction of an admission ACK.
export function observedBackendTurn(
  scope: RecordScope,
  send: Send,
  expectedAnswerTextSha256: string,
  afterSnapshot?: string,
) {
  requireFact(
    send.origin === "wire" &&
      send.attempt === scope.attempt &&
      send.session === scope.physical &&
      refId(send.ref) &&
      token(send.rpc) &&
      token(send.requestKey) &&
      send.run === send.requestKey &&
      digest(send.input) &&
      digest(expectedAnswerTextSha256) &&
      (afterSnapshot === undefined || digest(afterSnapshot)),
    "unbound-mounted-send",
  );
  return {
    key: send.requestKey,
    expectedAnswerTextSha256,
    rpc: {
      id: send.rpc,
      key: send.requestKey,
      run: send.run,
      session: send.session,
      sourceRef: send.ref,
      inputTextSha256: send.input,
      afterSnapshot,
    },
  };
}
type LeafRef = {
  ref: string;
  kind: string;
  source: string;
  slot: number;
  command?: string;
  event?: string;
  transaction?: string;
  op?: string;
  bracket?: string | number;
  result?: string;
  outcome?: string;
  native?: string;
  code?: number;
  errcode?: number;
  errno?: number;
  sqliteCode?: number;
  sqliteExtendedCode?: number;
  stamp?: Stamp;
  reply?: string;
  actor?: number | string;
  request?: number | string;
  mainFile?: string;
  generation?: string | number;
  openedRole?: string;
  role?: string;
  boot?: string;
  pidNs?: string;
  mountNs?: string;
  pid?: number;
  tid?: number;
  taskBirth?: string;
  processBirth?: string;
  nodeThreadId?: number;
};
// Indices of RAW relevant slots, enumerated before the LeafRef filters. Only the completed
// descriptor/finish-seal attachment adds this to a report. Not a self-issued authorization.
type FInventory = {
  fileSha256: string;
  bytes: number;
  count: number;
  slots: { i: number; k: string }[];
};
const fKinds = new Set([
  "decoded",
  "admitted",
  "outer",
  "native-enter",
  "native-leave",
  "outer-recovery",
  "execute-end",
  "host-reconcile",
  "host-return",
]);
export type StorageRecords = {
  fNativeCustody?: FInventory & { sealSha256: string };
  window: Pick<StorageWindow, "reads" | "toolReturn" | "append" | "decodedAppend">;
  omissions: readonly string[];
  native: readonly LeafRef[];
  evidence: readonly string[];
  preReturn?: ReturnGate;
  history?: ReturnType<typeof compareStorageReads>;
  dispatchEntry?: { attempt: string; session: string; preReturnSha256: string };
};
type IssuedF = {
  custody: FInventory & { sealSha256: string };
  native: readonly LeafRef[];
  window: StorageRecords["window"];
};
const issuedFReports = () =>
  resolveGlobalSingleton(
    Symbol.for("openclaw.qa.sr01.issued-native.v1"),
    () => new WeakMap<StorageRecords, IssuedF>(),
  );
// Identity fence is local to the original QA owner. Hash-looking JSON from the workload is not a seal.
// Do not freeze/mutate caller data. Ignore unrelated read snapshots owned by the integration.
export function isIssuedFNativeReport(r: StorageRecords) {
  const old = issuedFReports().get(r);
  return (
    !!old &&
    isDeepStrictEqual(old.custody, r.fNativeCustody) &&
    isDeepStrictEqual(old.native, r.native) &&
    (["toolReturn", "append", "decodedAppend"] as const).every((k) =>
      isDeepStrictEqual(old.window[k], r.window[k]),
    )
  );
}
function stamped(api: RecordOwners, q: CalibrationQuery, refs: Set<string>): Stamp | undefined {
  if (!/^\d+$/.test(q.loNs) || !/^\d+$/.test(q.hiNs) || BigInt(q.hiNs) < BigInt(q.loNs)) return;
  const c = api.calibration(q);
  if (
    !c ||
    !c.evidence ||
    !c.clock ||
    !Number.isFinite(c.lo) ||
    !Number.isFinite(c.hi) ||
    c.lo > c.hi
  )
    return;
  refs.add(c.evidence);
  return { origin: q.origin, attempt: q.attempt, ref: q.ref, clock: c.clock, lo: c.lo, hi: c.hi };
}
function physical(api: RecordOwners, q: PhysicalQuery, refs: Set<string>) {
  const a = api.physical(q);
  if (
    !a ||
    !a.evidence ||
    a.sourceRef !== q.sourceRef ||
    a.mainFile !== q.mainFile ||
    a.attempt !== q.attempt ||
    a.agentKey !== q.agentKey ||
    a.session !== q.session ||
    !a.store ||
    !a.branch ||
    (q.writerGeneration !== undefined && q.writerGeneration !== a.writerGeneration)
  )
    return;
  refs.add(a.evidence);
  return a;
}
function placement(
  api: Pick<RecordOwners, "retention">,
  q: RetentionQuery,
  prior?: Placement,
): Placement {
  const a = api.retention(q);
  if (
    !a ||
    !a.evidence ||
    !a.query ||
    a.query.attempt !== q.attempt ||
    a.query.mainFile !== q.mainFile ||
    a.query.dev !== q.dev ||
    a.query.ino !== q.ino ||
    a.query.point !== q.point ||
    a.query.sha256 !== q.sha256 ||
    ![a.mainFsid, a.sinkFsid, a.mainVolume, a.sinkVolume, a.mainDomain, a.sinkDomain].every(
      Boolean,
    ) ||
    a.mainFsid === a.sinkFsid ||
    a.mainVolume === a.sinkVolume ||
    a.mainDomain === a.sinkDomain ||
    (prior &&
      (prior.evidence === a.evidence ||
        (
          ["mainFsid", "sinkFsid", "mainVolume", "sinkVolume", "mainDomain", "sinkDomain"] as const
        ).some((k) => prior[k] !== a[k])))
  )
    throw new Error("no-independent-healthy-volume-inventory");
  return { ...a, query: { ...a.query } };
}
export { placement as requireStoragePlacement };
async function inspectFile(d: EvidenceFile, main: string, bytes: number) {
  const s = await d.file.stat({ bigint: true });
  requireFact(
    s.isFile() &&
      s.nlink === 1n &&
      (s.mode & 0o077n) === 0n &&
      s.dev.toString() === d.dev &&
      s.ino.toString() === d.ino &&
      d.dev !== main.split(":")[0] &&
      s.size === BigInt(bytes),
    "not-owned-off-volume-file",
  );
}
async function exactBytes(d: EvidenceFile, main: string, size: number) {
  requireFact(positive(size) && size <= 1024 * 1024, "retention-bound");
  await inspectFile(d, main, size);
  const out = Buffer.alloc(size);
  for (let pos = 0; pos < size;) {
    const { bytesRead: n } = await d.file.read(out, pos, size - pos, pos);
    requireFact(n > 0, "short-evidence-read");
    pos += n;
  }
  await inspectFile(d, main, size);
  return out;
}
// Optional, actual Gateway context ONLY. Does not launch/preload, create a file or select a target.
// The same handle supplied to armStorageWriterSink is re-read after its genuine successful finish.
// Driver retains the returned seal independently off-volume; no second subscriber or .finish() call.
export async function armStorageEvidence(
  input: ArmInput,
  owner: {
    retention(q: Readonly<RetentionQuery>): Placement | undefined | Promise<Placement | undefined>;
  },
) {
  const d: EvidenceFile = { ...input.sink, file: input.file };
  const pins = {
    attempt: input.plan.attempt,
    mainFile: input.plan.mainFile,
    dev: d.dev,
    ino: d.ino,
  };
  const attest = async (q: RetentionQuery, prior?: Placement) => {
    const observed = await owner.retention(q);
    input.signal.throwIfAborted();
    return placement({ retention: () => observed }, q, prior);
  };
  const admitted = await attest({ ...pins, point: "before" });
  const sink = await armStorageWriterSink(input);
  let completion: Promise<Uint8Array> | undefined, io: Promise<boolean> | undefined;
  async function seal() {
    const finish = await sink.finish();
    io = finish.settledIO.then(
      () => true,
      () => false,
    ); // terminal I/O, separate from transportComplete
    const head = {
      format: "sr01-writer-finish-v3",
      attempt: input.plan.attempt,
      session: input.plan.session,
      mainFile: input.plan.mainFile,
      dev: d.dev,
      ino: d.ino,
    };
    const encode = (x: object) => Buffer.from(JSON.stringify({ ...head, ...x }), "utf8");
    try {
      if (
        finish.transportComplete !== true ||
        (await finish.settledIO) !== true ||
        input.signal.aborted
      )
        return encode({ transportComplete: false });
      const b = await exactBytes(d, input.plan.mainFile, finish.bytes);
      const sha256 = hash(b);
      const retained = await attest({ ...pins, point: "retained", sha256 }, admitted);
      return encode({
        transportComplete: !input.signal.aborted,
        bytes: b.length,
        sha256,
        admitted: admitted.evidence,
        retained: retained.evidence,
      });
    } catch {
      return encode({ transportComplete: false });
    }
  }
  return {
    readiness: sink.readiness,
    finishSeal: () => (completion ??= seal()),
    async joinWriterIO() {
      try {
        await (completion ??= seal());
      } catch {
        /* Cannot infer a join from a failed seal. */
      }
      return io ? await io : false;
    },
  };
}
async function writerFile(
  c: CompletedWriter,
  scope: RecordScope,
  owner: Pick<RecordOwners, "retention">,
): Promise<FinishedWriterFile | undefined> {
  if (
    c.seal.length > 2048 ||
    !digest(c.retainedSealSha256) ||
    hash(c.seal) !== c.retainedSealSha256
  )
    return;
  const s: Raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(c.seal));
  if (
    s.format !== "sr01-writer-finish-v3" ||
    s.transportComplete !== true ||
    s.attempt !== scope.attempt ||
    s.session !== scope.physical ||
    s.mainFile !== scope.mainFile ||
    s.dev !== c.descriptor.dev ||
    s.ino !== c.descriptor.ino ||
    !digest(s.sha256) ||
    !positive(s.bytes)
  )
    return;
  const bytes = await exactBytes(c.descriptor, scope.mainFile, s.bytes);
  if (hash(bytes) !== s.sha256 || !refId(s.retained) || !refId(s.admitted)) return;
  const retained = placement(owner, {
    attempt: scope.attempt,
    mainFile: scope.mainFile,
    dev: c.descriptor.dev,
    ino: c.descriptor.ino,
    point: "retained",
    sha256: s.sha256,
  });
  if (retained.evidence !== s.retained) return;
  return { bytes, sha256: s.sha256, finish: { bytes: bytes.length, transportComplete: true } };
}
async function retain(d: EvidenceFile, main: string, s: ReadReceipt) {
  const bytes = Buffer.from(JSON.stringify(s), "utf8");
  requireFact(bytes.length <= 1024 * 1024, "retention-bound");
  await inspectFile(d, main, 0);
  for (let pos = 0; pos < bytes.length;) {
    const { bytesWritten: n } = await d.file.write(bytes, pos, bytes.length - pos, pos);
    requireFact(n > 0, "short-evidence-write");
    pos += n;
  }
  await d.file.sync();
  const copy = await exactBytes(d, main, bytes.length);
  requireFact(bytes.equals(copy), "retention-readback-mismatch");
  return hash(copy);
}
export function mapWriterFile(
  plan: LiveReaderPlan,
  file: FinishedWriterFile,
  owners: RecordOwners,
) {
  const window: StorageRecords["window"] = { reads: {} },
    native: LeafRef[] = [],
    refs = new Set<string>(),
    omissions: string[] = [];
  let inventory: FInventory | undefined;
  try {
    const w = lookupFromWriterFile(plan, file),
      e = w.emitter;
    if (!e) throw new Error("no-grant");
    const lines = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(file.bytes)
      .split("\n");
    if (lines.pop() !== "" || lines.length > 128) throw new Error("invalid-slots");
    const rows = lines.map((x) => JSON.parse(x) as Raw);
    const ref = (i: number) => locator(file.sha256, "slot=" + i);
    const stamps = new Map<number, Stamp | undefined>();
    function stamp(i: number) {
      if (stamps.has(i)) return stamps.get(i);
      const r = rows[i];
      if (
        !r ||
        r.attempt !== w.attempt ||
        r.seq !== i ||
        !token(r.source) ||
        typeof r.monoNs !== "string"
      )
        return;
      const s = stamped(
        owners,
        {
          attempt: w.attempt,
          origin: "writer",
          ref: ref(i),
          source: r.source,
          loNs: r.monoNs,
          hiNs: r.monoNs,
        },
        refs,
      );
      stamps.set(i, s);
      return s;
    }
    const ts = stamp(e.returnedAt);
    if (ts) window.toolReturn = bindToolReturn(ts, e.returnedAt, lines[e.returnedAt]); // precise original slot text; remove only LF
    if (!window.toolReturn || window.toolReturn.occurrenceRef !== w.toolReturnRef) {
      delete window.toolReturn;
      omissions.push("tool-return:uncalibrated-or-unbound");
    }
    const frame = (i: number, kind: "host-bind" | "decoded") => {
      const r = rows[i],
        s = stamp(i);
      if (
        !s ||
        r.kind !== kind ||
        !token(r.source) ||
        !token(r.session) ||
        !token(r.run) ||
        !wholeCall(r.call) ||
        !token(r.receiver) ||
        !token(r.command) ||
        !token(r.event) ||
        typeof r.toolReturnRef !== "string" ||
        !digest(r.returnDigest) ||
        !digest(r.appendDigest) ||
        !digest(r.wireSha256)
      )
        return;
      return {
        ...s,
        source: r.source,
        session: r.session,
        run: r.run,
        call: r.call,
        receiverId: r.receiver,
        eventId: r.event,
        commandId: r.command,
        toolReturnRef: r.toolReturnRef,
        returnDigest: r.returnDigest,
        appendDigest: r.appendDigest,
        wireSha256: r.wireSha256,
      };
    };
    const h = frame(e.boundAt, "host-bind"),
      d = frame(e.decodedAt, "decoded");
    const grant = physical(
      owners,
      {
        attempt: w.attempt,
        mainFile: w.mainFile,
        sourceRef: ref(e.admittedAt),
        writerGeneration: e.generation,
        session: w.session,
        agentKey: plan.key,
      },
      refs,
    );
    if (h && grant)
      window.append = { ...h, method: "session.actor.appendToolResult", store: grant.store };
    else omissions.push("append:host-stamp-or-independent-file-generation");
    if (d) window.decodedAppend = d;
    else omissions.push("decodedAppend:worker-stamp");
    for (const [i, r] of rows.entries()) {
      const witness =
        r.kind === "ready" ||
        (r.kind === "control-admitted" &&
          r.actor === e.actor &&
          r.generation === e.generation &&
          r.mainFile === w.mainFile);
      if (
        typeof r.kind !== "string" ||
        (!witness && (!fKinds.has(r.kind) || r.command !== w.command)) ||
        !token(r.source) ||
        ![rows[e.boundAt].source, e.source].includes(r.source)
      )
        continue;
      const item: LeafRef = {
        ref: ref(i),
        slot: i,
        kind: r.kind,
        source: r.source,
        stamp: stamp(i),
      };
      if (
        (r.kind === "decoded" || r.kind === "admitted" || r.kind === "host-return") &&
        token(r.event)
      )
        item.event = r.event;
      if (r.command === w.command) item.command = w.command; // NOT present on readiness/warm-control
      for (const k of [
        "role",
        "reply",
        "boot",
        "taskBirth",
        "processBirth",
        "generation",
        "openedRole",
        "mainFile",
      ] as const)
        if (token(r[k])) item[k] = r[k];
      // Linux namespace identities are e.g. pid:[4026531836]; distinguish these from Node threadId.
      for (const k of ["pidNs", "mountNs"] as const)
        if (typeof r[k] === "string" && /^[a-z]+:\[\d+\]$/u.test(r[k])) item[k] = r[k];
      for (const k of ["actor", "request"] as const)
        if (token(r[k]) || positive(r[k])) item[k] = r[k];
      for (const k of ["pid", "tid", "nodeThreadId"] as const) if (positive(r[k])) item[k] = r[k];
      for (const k of ["transaction", "op", "result", "outcome", "native"] as const)
        if (token(r[k])) item[k] = r[k];
      if (token(r.bracket) || positive(r.bracket)) item.bracket = r.bracket;
      if (positive(r.generation)) item.generation = r.generation; // never coerce a source identity
      for (const k of ["code", "errcode", "errno", "sqliteCode", "sqliteExtendedCode"] as const)
        if (Object.hasOwn(r, k)) {
          requireFact(Number.isSafeInteger(r[k]), "malformed numeric native field");
          item[k] = Number(r[k]);
        }
      native.push(item);
    }
    const slots = rows.flatMap((r, i) =>
      typeof r.kind === "string" &&
      (fKinds.has(r.kind) || (r.kind === "ready" && r.source === e.source))
        ? [{ i, k: r.kind }]
        : [],
    );
    inventory = { fileSha256: file.sha256, bytes: file.bytes.length, count: rows.length, slots };
    refs.add("sha256:" + file.sha256);
  } catch {
    omissions.push("writer:missing-incomplete-or-unbound-v3-stream");
  }
  return { window, native, evidence: [...refs], omissions, inventory };
}

type SnapshotPacket = { stage: Stage; hash: string; read: ReadReceipt };
const stagePhase = {
  baseline: "baseline",
  control: "control",
  fault: "fault",
  preReturn: "before-return",
  final: "returned",
} as const;
function normalize(
  packet: SnapshotPacket,
  scope: RecordScope,
  api: RecordOwners,
  refs: Set<string>,
  omit: (s: string) => void,
): View | undefined {
  const { stage, hash: sha, read: s } = packet,
    ref = locator(sha, "snapshot");
  if (s.kind !== "read") {
    omit(stage + ":fresh-read-" + s.reason);
    return;
  }
  if (
    s.attempt !== scope.attempt ||
    s.session !== scope.physical ||
    s.sessionKey !== scope.key ||
    s.mainFile !== scope.mainFile
  ) {
    omit(stage + ":wrong-reader-scope");
    return;
  }
  const st = stamped(
    api,
    { attempt: s.attempt, origin: "reader", ref, source: s.clock, loNs: s.begin, hiNs: s.end },
    refs,
  );
  const f = physical(
    api,
    {
      attempt: s.attempt,
      sourceRef: ref,
      session: s.session,
      mainFile: s.mainFile,
      agentKey: s.sessionKey,
      readerHandle: s.connection,
      leaf: s.leaf,
    },
    refs,
  );
  if (!st || !f) {
    omit(stage + ":reader-calibration-or-store-branch");
    return;
  }
  const rows: Row[] = [],
    lineage = s.lineage.map((x) => x.event),
    selectors: string[] = [];
  let complete = true;
  const gap = (key: string) => {
    complete = false;
    omit(stage + ":" + key);
  };
  const membership = (event: string, seq: number) =>
    s.lineage.some((n) => n.event === event && n.seq === seq);
  for (const t of [s.control, s.fault, s.fresh]) {
    if (!t.inputKey || !t.key) continue; // not queried; no made-up K before composer dispatch
    selectors.push(t.inputKey);
    for (const u of t.inputs) {
      if (
        !t.run ||
        !t.rpcId ||
        !digest(u.textDigest) ||
        (u.storedRun && u.storedRun !== t.run) ||
        membership(u.event, u.seq) !== u.onBranch
      ) {
        gap("input-row-unbound");
        continue;
      }
      rows.push({
        kind: "input",
        key: t.inputKey,
        requestKey: t.key,
        run: t.run,
        digest: u.textDigest,
      });
      // K:user is a lookup alias only, not a second event. Alias admitted ONLY via independent exact key,
      // seq+event read and actual branch membership. A collision with another physical event is ambiguous.
      if (u.onBranch && u.event !== t.inputKey) {
        if (lineage.includes(t.inputKey)) gap("input-alias-collision");
        else lineage.push(t.inputKey);
      }
    }
    for (const a of t.answers) {
      if (!a.storedRun || !digest(a.textDigest) || a.onBranch !== membership(a.event, a.seq)) {
        gap("assistant-row-unbound");
        continue;
      }
      rows.push({ kind: "assistant", key: a.event, run: a.storedRun, digest: a.textDigest });
    }
  }
  for (const held of s.custody) {
    if (!digest(held.inputDigest)) {
      gap("custody-message-digest-unobserved");
      continue;
    }
    if (held.pointer !== null || held.state === "queued") {
      rows.push({
        kind: held.pointer !== null ? "consumed" : "pending",
        key: held.inputId,
        requestKey: held.requestKey,
        run: held.run,
        digest: held.inputDigest,
      });
    } else gap("unmapped-custody-state");
  }
  // Unknown future keys cannot be normalized retrospectively into exact SELECTs. If another
  // run/key exists but its records are not covered, the checker must not consume [] as absence.
  for (const x of s.census)
    if (
      (x.key && !selectors.includes(x.key)) ||
      (x.run && ![s.control.run, s.fault.run, s.fresh.run].includes(x.run))
    )
      gap("unassigned-census-record");
  for (const f of s.runFailures) {
    if (f.onBranch && membership(f.key, f.seq))
      rows.push({ kind: "failure", key: f.key, run: f.run, digest: f.eventDigest });
  }
  const z = s.terminal;
  if (z.lastRun) {
    const matched =
      (z.controlMatched || z.matched || z.freshMatched) &&
      [s.control, s.fault, s.fresh].some((t) => t.run === z.lastRun) &&
      !z.activeRun &&
      z.ended !== null &&
      z.ended === z.entryEnded &&
      z.status === z.windowStatus &&
      z.status === z.nodeStatus;
    if (matched && (z.status === "done" || z.status === "failed" || z.status === "timeout")) {
      // A matching current slot and an actual failure entry describe one settlement, not two failures.
      if (
        z.status === "done" ||
        !rows.some((row) => row.run === z.lastRun && row.kind === "failure")
      )
        rows.push({
          kind: z.status === "done" ? "terminal-success" : "failure",
          run: z.lastRun,
          key: s.sessionKey,
          digest: z.entryJsonSha256,
        });
    } else if (matched && z.status === "killed") {
      omit(stage + ":killed-is-not-an-abort-receipt");
      gap("terminal-cause-unproven");
    } else gap("unmatched-current-lifecycle");
  }
  const snap: View = {
    ...st,
    tx: s.request,
    store: f.store,
    session: s.session,
    branch: f.branch,
    activeBranch: true,
    complete,
    lineage,
    rows,
    userEventIds: selectors,
  };
  const tool = s.tool;
  if (tool) {
    const selector = tool.lookup.event,
      lookupRef = locator(sha, "tool.lookup");
    snap.resultEventId = selector;
    if (tool.stored.length === 0) {
      if (tool.observation === "absent-at-snapshot" && !lineage.includes(selector))
        snap.resultRead = {
          kind: "absent",
          lookupRef,
          lookupSession: s.session,
          tx: s.request,
          walAware: true,
        };
      else gap("ambiguous-empty-result");
    } else if (tool.stored.length === 1) {
      const x = tool.stored[0];
      if (
        x.identityEventId !== selector ||
        x.identitySeq !== x.seq ||
        x.fetchSession !== s.session ||
        x.activeSession !== s.session ||
        x.decodedEventId !== selector ||
        (x.activeSeq !== null) !== membership(x.decodedEventId, x.seq) ||
        (x.activeSeq !== null && x.activeSeq !== x.identitySeq)
      ) {
        gap("result-read-chain-incomplete");
      } else {
        snap.resultRead = {
          kind: "decoded-message",
          tx: s.request,
          lookupRef,
          lookupSession: s.session,
          walAware: true,
          identityEventId: x.identityEventId,
          identitySeq: x.identitySeq,
          eventSeq: x.seq,
          fetchSession: x.fetchSession,
          decodedEventId: x.decodedEventId,
          eventRef: locator(sha, "tool.stored[0]"),
          activeSession: x.activeSession,
          activeSeq: x.activeSeq,
        };
        // Values actually decoded from the fetched payload, NEVER from w.lookup or matchesIds.
        if (
          x.role === "toolResult" &&
          x.tool === "message" &&
          x.isError === false &&
          x.storedRun &&
          x.storedCall &&
          x.storedReceiver &&
          digest(x.storedEnvelopeDigest)
        )
          rows.push({
            kind: "tool-result",
            key: x.decodedEventId,
            run: x.storedRun,
            call: x.storedCall,
            receiverId: x.storedReceiver,
            digest: x.storedEnvelopeDigest,
          });
        else gap("decoded-result-fields-unobserved");
      }
    } else gap("ambiguous-result");
    if (tool.sameCallCount > 1) gap("competing-call");
  } else if (stage === "fault" || stage === "final" || stage === "preReturn")
    omit(stage + ":result-selector-not-retained");
  snap.complete = complete;
  return snap;
}
export function openStorageRecords(initial: RecordScope, api: RecordOwners, signal: AbortSignal) {
  const scope = Object.freeze({ ...initial });
  // One QA attempt, one owner. Snapshot F, the checkpoint taken AFTER relief BEFORE R, and final
  // are distinct reads. No timer, background collector, fault, UI action, network or database write.
  const packets = new Map<Stage, SnapshotPacket>(),
    started = new Set<Stage>(),
    refs = new Set<string>(),
    failures = new Set<string>(),
    used = new Set<string>();
  let witness: FinishedWriterFile | undefined,
    writer: ReturnType<typeof mapWriterFile> | undefined,
    fSeal: string | undefined;
  let releaseDigest: string | undefined;
  let writerReserved = false;
  let gate: ReturnGate | undefined,
    consumed = false,
    busy = false;
  const views: StorageWindow["reads"] = {};
  const omit = (s: string) => {
    failures.add(s);
  };
  const known = new Map<string, { key: string; rpc?: string }>();
  const checkPlan = (p: LiveReaderPlan) => {
    for (const k of ["attempt", "agent", "key", "physical", "path", "mainFile"] as const)
      requireFact(p[k] === scope[k], "scope-drift");
    const next = new Map(known);
    for (const k of ["control", "fault", "fresh"] as const) {
      const prior = known.get(k),
        t = p[k];
      if (!t) {
        requireFact(!prior, "forgotten-observed-turn");
        continue;
      }
      if (t.rpc) requireFact(refId(t.rpc.sourceRef), "no-retained-mounted-send");
      const sel =
        t.rpc &&
        JSON.stringify([
          t.rpc.id,
          t.rpc.key,
          t.rpc.run,
          t.rpc.session,
          t.rpc.inputTextSha256,
          t.rpc.sourceRef,
        ]);
      requireFact(
        !prior || (prior.key === t.key && (!prior.rpc || prior.rpc === sel)),
        "changed-RPC-binding",
      );
      if (k === "fresh" && t.rpc) {
        requireFact(consumed && gate && t.rpc.afterSnapshot === gate.snapshot, "ungated-fresh-RPC");
        if (releaseDigest !== undefined) {
          const before = packets.get("preReturn")?.read;
          if (
            before?.kind !== "read" ||
            t.rpc.inputTextSha256 !== releaseDigest ||
            before.census.some(
              (x) => x.key === t.key || x.key === t.key + ":user" || x.run === t.rpc!.run,
            ) ||
            before.custody.some((x) => x.requestKey === t.key || x.run === t.rpc!.run) ||
            before.runFailures.some((x) => x.run === t.rpc!.run)
          ) {
            throw new Error("fresh-RPC-conflicts-with-retained-census");
          }
        }
      }
      next.set(k, { key: t.key, rpc: sel });
    }
    for (const [k, v] of next) known.set(k, v);
  };
  async function withReturnGate<T>(
    ticket: ReturnGate,
    dispatch: (preReturnSha256: string) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    requireFact(gate && ticket === gate && !consumed && !busy, "fresh-turn-not-released");
    consumed = true;
    return await dispatch(ticket.snapshot);
  }
  function report(): StorageRecords {
    const cr = packets.get("control"),
      br = packets.get("preReturn"),
      rr = packets.get("final");
    const history = cr && br && rr ? compareStorageReads(cr.read, br.read, rr.read) : undefined;
    const out: StorageRecords = {
      window: structuredClone({ ...writer?.window, reads: { ...views } }),
      native: structuredClone(writer?.native ?? []),
      ...(writer?.inventory &&
        fSeal && { fNativeCustody: structuredClone({ ...writer.inventory, sealSha256: fSeal }) }),
      omissions: [
        ...new Set([
          ...failures,
          ...(writer?.omissions ?? []),
          ...(!writer ? ["writer:not-finished-or-unavailable"] : []),
          "physical-io/error/rollback:controller-only",
          "commits:external-transaction-witness-required",
        ]),
      ],
      evidence: [...refs, ...(writer?.evidence ?? [])],
      preReturn: gate,
      history,
      dispatchEntry:
        consumed && gate
          ? { attempt: gate.attempt, session: gate.session, preReturnSha256: gate.snapshot }
          : undefined,
    };
    if (
      writer?.inventory &&
      fSeal &&
      out.fNativeCustody &&
      !out.omissions.some((x) => x.startsWith("writer:"))
    ) {
      issuedFReports().set(out, {
        custody: { ...writer.inventory, sealSha256: fSeal },
        native: writer.native,
        window: writer.window,
      });
    }
    return out;
  }
  return {
    // Supply ONLY the successful finish of the actual already-armed endpoint and original regular FD.
    async attachFinishedWriter(plan: LiveReaderPlan, done: CompletedWriter) {
      // Writer and checkpoint own different descriptors. Reserve before yielding. A snapshot
      // already started cannot be retroactively supplied with a late tool-result selector.
      if (writerReserved) {
        omit("writer:second-handoff");
        return false;
      }
      writerReserved = true;
      try {
        signal.throwIfAborted();
        checkPlan(plan);
        const k = done.descriptor.dev + ":" + done.descriptor.ino;
        requireFact(!used.has(k), "reused-evidence-file");
        used.add(k);
        const retainedSealSha256 = done.retainedSealSha256;
        const file = await writerFile({ ...done, retainedSealSha256 }, scope, api);
        signal.throwIfAborted();
        if (!file) throw new Error("incomplete");
        writer = mapWriterFile(plan, file, api);
        witness = file;
        fSeal = retainedSealSha256;
        refs.add("sha256:" + fSeal);
        return true; // attached bytes, not proof of a committed append
      } catch {
        omit("writer:finish-or-descriptor-unavailable");
        return false;
      }
    },
    async checkpoint(stage: Stage, plan: LiveReaderPlan): Promise<StorageRecords> {
      if (started.has(stage) || busy) {
        omit(stage + ":duplicate-or-overlapping");
        return report();
      }
      if (stage === "final" && !consumed) {
        omit("final:no-retained-return-release");
        return report();
      }
      busy = true;
      started.add(stage);
      try {
        signal.throwIfAborted();
        checkPlan(plan);
        const atStart = witness;
        const s = captureFromWriterEvidence(plan, stagePhase[stage], atStart).snapshot;
        const d = await api.emptyFile(stage);
        signal.throwIfAborted();
        const descriptor = d.dev + ":" + d.ino;
        requireFact(!used.has(descriptor), "reused-file");
        used.add(descriptor);
        const pin = { attempt: scope.attempt, mainFile: scope.mainFile, dev: d.dev, ino: d.ino };
        const before = placement(api, { ...pin, point: "before" });
        const sha = await retain(d, scope.mainFile, s);
        signal.throwIfAborted();
        const after = placement(api, { ...pin, point: "retained", sha256: sha }, before);
        refs.add(before.evidence);
        refs.add(after.evidence);
        const packet = { stage, hash: sha, read: s };
        packets.set(stage, packet);
        refs.add(locator(sha, "snapshot"));
        const view = normalize(packet, scope, api, refs, omit);
        if (view) views[stage] = view;
        if (stage === "preReturn") {
          const f = plan.fault?.rpc;
          // Losing the writer stream doesn't erase a genuine F terminal. Conversely a writer
          // error, late SELECT or empty read never mints a release. No transport EOF dependency.
          const z = s.kind === "read" ? s.terminal : null;
          const freshNotSubmitted =
            !plan.fresh?.rpc && s.kind === "read" && !s.fresh.rpcId && !s.fresh.inputs.length;
          if (
            f &&
            view &&
            s.kind === "read" &&
            z &&
            z.ended !== null &&
            z.entryEnded === z.ended &&
            z.activeRun === null &&
            z.lastRun === f.run &&
            z.nodeStatus === z.status &&
            z.windowStatus === z.status &&
            (z.status === "done" ||
              z.status === "failed" ||
              z.status === "timeout" ||
              z.status === "killed") &&
            z.matched &&
            s.fault.rpcId === f.id &&
            s.fault.key === f.key &&
            refId(f.sourceRef) &&
            s.fault.sourceRef === f.sourceRef &&
            freshNotSubmitted
          )
            gate = Object.freeze({
              attempt: s.attempt,
              session: s.session,
              faultRpc: f.id,
              faultRun: f.run,
              faultSendRef: f.sourceRef,
              snapshot: sha,
            });
          else omit("preReturn:no-matched-retained-terminal");
        }
        if (stage === "final") {
          if (
            !gate ||
            s.kind !== "read" ||
            !s.fresh.rpcId ||
            s.fresh.afterSnapshot !== gate.snapshot
          )
            omit("final:actual-fresh-RPC-does-not-reference-retained-checkpoint");
          if (
            s.kind === "read" &&
            s.terminal.lastRun === s.fresh.run &&
            !s.runFailures.some((x) => x.onBranch && x.run === s.fault.run)
          )
            omit("final:F-lifecycle-may-have-been-superseded;not-transplanted-from-preReturn");
        }
      } catch {
        omit(stage + ":scope/read/retention-unavailable");
      } finally {
        busy = false;
      }
      return report();
    },
    // No new SQL, no predicted K_R. Only the real pre-return read of this attempt can open this cut.
    prepareMountedReturn(input: string) {
      signal.throwIfAborted();
      const ticket = gate,
        packet = packets.get("preReturn"),
        view = views.preReturn;
      const data = packet?.read;
      if (
        !ticket ||
        !packet ||
        !view?.complete ||
        !view.activeBranch ||
        busy ||
        consumed ||
        !digest(input) ||
        data?.kind !== "read" ||
        data.phase !== "before-return" ||
        data.request !== view.tx ||
        data.session !== view.session ||
        data.attempt !== view.attempt ||
        ticket.snapshot !== packet.hash ||
        view.ref !== locator(packet.hash, "snapshot") ||
        hash(JSON.stringify(data)) !== packet.hash ||
        !Array.isArray(data.returnInputs)
      ) {
        throw new Error("missing-retained-return-census");
      }
      const markers = [
        ...data.returnInputs.map((row) => row.digest),
        ...data.custody.map((row) => row.inputDigest),
      ];
      if (markers.some((value) => !digest(value))) throw new Error("incomplete-return-census");
      const markerLookup = Object.freeze({
        ref: locator(packet.hash, "returnInputs:and:custody"),
        tx: view.tx,
        store: view.store,
        session: view.session,
        branch: view.branch,
        digest: input,
        count: markers.filter((value) => value === input).length,
        complete: true,
      });
      // Bind the normalized projection to the separately retained raw snapshot.
      const projection = JSON.stringify({ snapshot: view, markerLookup });
      return {
        markerLookup,
        async dispatch<T>(
          retained: { snapshot: View; markerLookup: typeof markerLookup },
          send: (rawSnapshotSha256: string) => Promise<T>,
        ) {
          if (
            markerLookup.count !== 0 ||
            JSON.stringify(retained) !== projection ||
            hash(JSON.stringify(data)) !== packet.hash
          ) {
            throw new Error("recovery-snapshot-conflict");
          }
          return await withReturnGate(ticket, async (raw) => {
            releaseDigest = input;
            return await send(raw);
          });
        },
      };
    },
    withReturnGate,
    report,
  };
}
