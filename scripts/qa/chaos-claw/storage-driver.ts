import { createHash } from "node:crypto";
import { open, readFile, realpath, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { isAbsolute, join } from "node:path";
import { readByteStreamWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import type { Page } from "playwright";
import { authenticateControlUi } from "../../../extensions/qa-lab/src/control-ui-gateway.e2e.test-support.ts";
import { createQaGatewayChild } from "../../../extensions/qa-lab/src/gateway-child.ts";
import { startQaLabServer } from "../../../extensions/qa-lab/src/lab-server.ts";
import { hasToolDefinition } from "../../../extensions/qa-lab/src/providers/mock-openai/mock-openai-directives.ts";
import { buildAssistantEvents } from "../../../extensions/qa-lab/src/providers/mock-openai/mock-openai-events.ts";
import {
  extractLastUserText,
  normalizeResponsesInput,
  splitMockConversationContext,
} from "../../../extensions/qa-lab/src/providers/mock-openai/mock-openai-input.ts";
import { MockResponseStream } from "../../../extensions/qa-lab/src/providers/mock-openai/mock-openai-stream.ts";
import { createQaChannelTransport } from "../../../extensions/qa-lab/src/qa-channel-transport.ts";
import { buildControlUiSessionEntryUrl } from "../../../src/gateway/control-ui-session-entry-path.ts";
import { startOpenAiResponsesModelServer } from "../../../test/helpers/openai-responses-model-fixture.ts";
import { waitForControlUiGatewayReady } from "../../../ui/src/test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../../../ui/src/test-helpers/control-ui-e2e-session-urls.ts";
import {
  continueAfterVerifiedC,
  nominateStorage,
  type EligibleChoice,
  type LiveCheckpoint,
  type Nomination,
} from "./healthy-storage-nomination.ts";
import {
  rankForward,
  type DecisionInput,
  type Support,
  type TransitionWitness,
} from "./lineage-planner.js";
import { sendFields } from "./mounted-chat.ts";
import { runMountedControlTurn } from "./mounted-control-turn.ts";
import { captureMountedInputs } from "./mounted-storage-inputs.ts";
import { captureOriginalPost, type PostScope } from "./original-post-transport.ts";
import {
  AdmissionGap,
  selectReleasedStorage,
  type ProspectiveAuthority,
  type W3Handoff,
  type ChoiceAudit,
} from "./prospective-storage-admission.ts";
import { captureReceiverInputs } from "./receiver-storage-inputs.ts";
import { controlPath, projectPhases, storageAdmissionBranches } from "./storage-admission.js";
import type { LiveReaderPlan } from "./storage-fresh-reader.js";
import { createStorageGatewayLink, type WriterLinkOptions } from "./storage-gateway-link.js";
import { observe, type Capture } from "./storage-input-stamp.ts";
import { bridgeFStorageIo, type ExternalStorageIo, type FSettlement } from "./storage-io-native.js";
import { projectStorageIo } from "./storage-io.js";
import {
  reviewStorageWindow,
  type Stamp,
  type StoragePlan,
  type StorageWindow,
} from "./storage-outcome.ts";
import type { StorageRecords } from "./storage-records.js";
import {
  openStorageRecords,
  observedBackendTurn,
  type CompletedWriter,
  type RecordOwners,
  type RecordScope,
} from "./storage-records.js";

class DriverIssue extends Error {}
const hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");

export type StorageOffer =
  | Readonly<{ op: "read"; alias: string; shape: "keyed" }>
  | Readonly<{ op: "append"; alias: string; shape: "tip" | "away" }>
  | Readonly<{ op: "navigate"; alias: string; shape: "ancestor" | "other-branch" }>;
type StorageActor = "store";
type StorageOperand = Pick<StorageOffer, "op" | "alias">;
type PriorChoice = { actor: StorageActor; from: string; chosen: StorageOffer };

export const storageOperand = (x: StorageOperand) => JSON.stringify([x.op, x.alias]);
export const storageGroup = (x: StorageOffer) => JSON.stringify([x.op, x.shape]);

// The adapter owns legality; the planner receives no physical IDs, reader results or target path.
export function storageDecisionInput(
  seed: string,
  step: number,
  from: "tip" | "away",
  offers: readonly StorageOffer[],
  history: readonly PriorChoice[],
  remaining: number,
  witnesses: readonly TransitionWitness[],
  supports: readonly Support[],
): DecisionInput {
  return {
    seed,
    step,
    state: from,
    remaining,
    menu: offers.map((x) => ({
      id: storageOperand(x),
      group: storageGroup(x),
      safe: true,
      cost: 1,
      ...(x.op === "read" ? { observes: x.alias } : {}),
    })),
    history: history.map((x) => ({
      state: x.from,
      id: storageOperand(x.chosen),
      group: storageGroup(x.chosen),
    })),
    witnesses: [...witnesses],
    supports: [...supports],
  };
}

export function selectStorageChoice(
  input: DecisionInput,
  offers: readonly StorageOffer[],
  replay?: StorageOperand,
  newReceipt?: string,
) {
  const { step, state } = input;
  const operand = replay && storageOperand(replay);
  const live = rankForward(input, operand);
  const minus = !operand && newReceipt ? newReceipt : null;
  if (minus && input.supports.filter((s) => s.receipt === minus).length !== 1)
    throw new DriverIssue("Unbound support comparison");
  const baseline = minus
    ? rankForward({ ...input, supports: input.supports.filter((s) => s.receipt !== minus) })
    : null;
  const chosen = offers.find((o) => storageOperand(o) === live.chosen);
  if (!chosen) throw new DriverIssue("Selected operand not offered");
  return {
    actor: "store" as const,
    step,
    from: state,
    ranks: live.ranks,
    chosen,
    live,
    baseline,
    minus,
  };
}

const turns = ["C", "F", "R"] as const;
type Turn = (typeof turns)[number];
type Cut = keyof StorageWindow["reads"];
type Read = NonNullable<StorageWindow["reads"][Cut]>;
type Link = ReturnType<typeof createStorageGatewayLink>;
type WriterTurn = Parameters<Link["readyAfterControl"]>[0];
type Phases = ReturnType<Link["phaseRows"]>;
type PhaseCut = { ref: string; rows: Phases };
type GW = Parameters<ReturnType<typeof createQaGatewayChild>["start"]>[0];
type Branch = NonNullable<
  Parameters<ReturnType<typeof captureMountedInputs>["project"]>[1]
>[number];
type Hold = NonNullable<Awaited<ReturnType<typeof startQaLabServer>>["storageReply"]>;
type Received = NonNullable<Awaited<Hold["accepted"]>>;
type CommitEvidence = Awaited<ReturnType<Link["projectAfterClose"]>>;
type BackendFields = Pick<StorageWindow, "toolReturn" | "append" | "decodedAppend">;
type ControllerFields = Pick<
  StorageWindow,
  "start" | "end" | "pressure" | "stopFiller" | "relief" | "close"
>;
type Scope = {
  attempt: string;
  session: string;
  key: string;
  document: string;
  store: string;
  branch: string;
  volume: string;
  fsid: string;
  pid: number;
  call: string;
  room: string;
  nonce: string;
  anchor: string;
};
type Wire = {
  turn: Turn;
  epoch: number;
  rpc: string;
  key: string;
  ref: string;
  run?: string;
  status?: string;
  replyRun?: string;
  replyOk?: boolean;
  replyRef?: string;
};
type ObservedSend = NonNullable<NonNullable<StorageWindow["chat"]["C"]>["send"]>;
type EvidenceRead = {
  snapshot?: Read;
  // The independent physical() receipt already used to normalize THIS snapshot, not the expected store.
  readerFile?: NonNullable<ReturnType<RecordOwners["physical"]>>;
  // Query by preregistered input digest; K_R is not known before the mounted click.
  markerLookup?: {
    ref: string;
    tx: string;
    store: string;
    session: string;
    branch: string;
    digest: string;
    count: number;
    complete: boolean;
  };
};
// No future browser ID may be guessed or filled in from a later read.
export function readPlanAtCut(
  scope: RecordScope,
  wire: readonly Wire[],
  sends: ReadonlyMap<string, ObservedSend>,
  markers: ReturnType<typeof storageTurnInputs>["digests"],
  afterSnapshot?: string,
) {
  const plan: LiveReaderPlan = { ...scope };
  const seen = new Set<string>(),
    pairs = new Set<string>();
  const roles = { C: "control", F: "fault", R: "fresh" } as const;
  for (const [i, w] of wire.entries()) {
    const msg = sends.get(w.ref),
      pair = JSON.stringify([w.epoch, w.rpc]);
    if (
      w.turn !== turns[i] ||
      !Number.isSafeInteger(w.epoch) ||
      !msg ||
      msg.ref !== w.ref ||
      msg.rpc !== w.rpc ||
      seen.has(w.key) ||
      pairs.has(pair) ||
      msg.requestKey !== w.key ||
      msg.input !== markers[w.turn].input ||
      (w.run !== undefined && w.run !== w.key) ||
      (w.replyRun !== undefined && w.replyRun !== w.key) ||
      (w.turn === "R" && !afterSnapshot)
    )
      throw new DriverIssue("Ambiguous mounted send prefix");
    seen.add(w.key);
    pairs.add(pair);
    plan[roles[w.turn]] = observedBackendTurn(
      scope,
      msg,
      markers[w.turn].answer,
      w.turn === "R" ? afterSnapshot : undefined,
    );
  }
  return plan;
}
type Coverage = {
  attempt: string;
  session: string;
  pid: number;
  sourceRef: string;
  bootProcess: string;
  digest: string;
  closed: boolean;
};
// A live observation is a reference to a candidate syscall, never a verdict.
// The controller is already observing before the held ACK is released.
export type LiveCut = Stamp & {
  traceRef: string;
  stopRef: string;
  releaseRef: string;
  exitRef: string;
};
type FrozenTrace = {
  cutRef: string;
  reliefRef: string;
  manifestRef: string;
  external: ExternalStorageIo;
};
type IoReceipt = { sources: readonly string[]; settlement?: FSettlement; omitted?: string };

function inRun(x: Stamp, attempt: string) {
  return (
    x.origin === "controller" &&
    x.attempt === attempt &&
    !!x.ref &&
    !!x.clock &&
    Number.isFinite(x.lo) &&
    Number.isFinite(x.hi) &&
    x.lo <= x.hi
  );
}
export function validLiveCut(
  begin: Stamp,
  stop: NonNullable<StorageWindow["stopFiller"]>,
  release: string,
  cut: LiveCut,
) {
  return (
    !!release &&
    !!cut.exitRef &&
    !!stop.attempt &&
    [begin, stop, cut].every((x) => inRun(x, stop.attempt) && x.clock === begin.clock) &&
    begin.hi < stop.lo &&
    stop.hi < cut.lo &&
    cut.traceRef === begin.ref &&
    cut.releaseRef === release &&
    cut.stopRef === stop.ref &&
    new Set([begin.ref, stop.ref, release, cut.ref, cut.exitRef]).size === 5
  );
}
export function sameTraceCut(
  begin: Stamp,
  cut: LiveCut,
  relief: NonNullable<StorageWindow["relief"]>,
  packet: FrozenTrace,
) {
  const t = packet.external.trace;
  const matches = t.operations.filter((op) => op.exit.ref === cut.exitRef);
  const match = matches[0];
  return (
    matches.length === 1 &&
    !!match &&
    match.rc === -28 &&
    inRun(match.exit, cut.attempt) &&
    match.exit.clock === cut.clock &&
    match.exit.hi < cut.lo &&
    !!packet.manifestRef &&
    packet.cutRef === cut.ref &&
    packet.reliefRef === relief.ref &&
    relief.kind === "capacity-restored" &&
    inRun(relief, cut.attempt) &&
    [t.begin, t.end, relief].every((x) => inRun(x, cut.attempt) && x.clock === cut.clock) &&
    t.begin.ref === cut.traceRef &&
    t.begin.ref === begin.ref &&
    t.begin.lo === begin.lo &&
    t.begin.hi === begin.hi &&
    cut.hi < relief.lo &&
    cut.hi < t.end.lo &&
    t.complete === true &&
    t.dropped === 0 &&
    new Set([
      begin.ref,
      cut.ref,
      cut.exitRef,
      cut.releaseRef,
      cut.stopRef,
      packet.manifestRef,
      relief.ref,
      t.end.ref,
    ]).size === 8
  );
}

// Do not infer a transaction result from errno. Only the original writer
// owner can corroborate outer rollback of this specific failed operation.
function bindPhysicalCut(
  plan: StoragePlan,
  w: StorageWindow,
  r: StorageRecords,
  begin: Stamp,
  cut: LiveCut,
  packet: FrozenTrace,
): IoReceipt {
  const { stopFiller: stop, relief, release } = w;
  if (
    !stop ||
    !release ||
    !relief ||
    release.kind !== "released" ||
    release.activationRef !== stop.ref ||
    !validLiveCut(begin, stop, release.ref, cut) ||
    !sameTraceCut(begin, cut, relief, packet)
  ) {
    const native = bridgeFStorageIo(plan, r);
    return {
      omitted: "unbound-live-window",
      sources: native.sources,
      settlement: native.settlement,
    };
  }
  const h = bridgeFStorageIo(plan, r, packet.external);
  const base = { sources: h.sources, settlement: h.settlement };
  if ("omitted" in h) return { ...base, omitted: h.omitted };
  const p = projectStorageIo(plan, r.window, h.capture);
  if ("omitted" in p) return { ...base, omitted: p.omitted };
  const { error, allocation, ioLink } = p.fields;
  if (
    ioLink.ref !== cut.exitRef ||
    ioLink.hi >= cut.lo ||
    error.hi >= relief.lo ||
    allocation.lo <= stop.hi ||
    w.append?.ref !== ioLink.appendRef ||
    w.decodedAppend?.ref !== h.capture.decoded.ref
  )
    return { ...base, omitted: "selected-file-operation-not-in-cut" };
  const sources = [
    ...new Set([...p.sources, ...h.sources, cut.ref, packet.manifestRef, relief.ref]),
  ];
  const state = h.settlement;
  if ("rollback" in state) {
    const b = state.rollback,
      x = b.confirmation;
    if (
      b.failedLeaveRef === error.ref &&
      b.transaction === h.capture.grant.transaction &&
      b.source === h.capture.grant.source &&
      b.commandId === error.commandId &&
      b.eventId === error.eventId &&
      x.origin === "writer" &&
      x.attempt === plan.attempt &&
      x.clock === error.clock &&
      x.ref === b.recoveryRef &&
      !!x.ref &&
      error.hi < x.lo &&
      x.lo <= x.hi &&
      Number.isFinite(x.hi)
    ) {
      w.rollback = {
        ...x,
        session: error.session,
        run: error.run,
        store: error.store,
        method: error.method,
        commandId: error.commandId,
        eventId: error.eventId,
        volume: error.volume,
        fsid: error.fsid,
        io: error.io,
      };
    }
  }
  w.error = error;
  w.allocation = allocation;
  w.ioLink = ioLink;
  return { sources, settlement: state };
}
export type StorageDriverController = {
  readonly prospective?: ProspectiveAuthority;
  identity: (
    scope: Scope,
    cut: "start" | "before-return" | "end",
    signal: AbortSignal,
  ) => Promise<NonNullable<StorageWindow["start"]>>;
  activateAndStop: (
    handoff: W3Handoff,
    scope: Scope,
    acceptance: Received,
    acceptanceRef: string,
    request: Readonly<Wire>,
    signal: AbortSignal,
  ) => Promise<Required<Pick<ControllerFields, "pressure" | "stopFiller">> & { traceBegin: Stamp }>;
  observeReleased: (
    scope: Scope,
    releaseRef: string,
    deadline: number,
    signal: AbortSignal,
  ) => Promise<LiveCut>;
  // Only after relief. Read the sealed external trace on healthy storage.
  // No writer outcomes, joins, qualified fields or mutable guest paths as input.
  retainedTrace: (
    scope: Scope,
    cutRef: string,
    reliefRef: string,
    signal: AbortSignal,
  ) => Promise<FrozenTrace>;
  relieve: (
    scope: Scope,
    stop: NonNullable<StorageWindow["stopFiller"]>,
    signal: AbortSignal,
  ) => Promise<NonNullable<StorageWindow["relief"]>>;
  // Idempotent owner cleanup: cancel/join in-flight generator and restore/dispose its exact owned resources,
  // including a partially failed activation or relief. Never projected as normal relief.
  cleanup: (signal: AbortSignal, normalReliefRef?: string) => Promise<void>;
};
type PlanBase = Pick<
  StoragePlan,
  | "attempt"
  | "session"
  | "store"
  | "branch"
  | "anchor"
  | "volume"
  | "fsid"
  | "kernelBuild"
  | "traceFormatHash"
  | "abi"
>;
export type StorageDriverOptions = {
  page: Page;
  repoRoot: string;
  stateDir: string;
  outputDir: string;
  key: string;
  plan: PlanBase & { dataDemandBytes: number };
  capture: Capture;
  // Only the direct source launch is supported. Never accept a wrapper, foreign dist or additional preload.
  command?: GW["command"];
  runtimePreloads?: never;
  writer: Omit<
    WriterLinkOptions,
    | "attempt"
    | "nonce"
    | "fullCall"
    | "callIdentityRef"
    | "signal"
    | "observePhases"
    | "answerCommitDigests"
  >;
  recordOwners: RecordOwners;
  // Independent, retained attestation of the actual listener and its loss coverage.
  phaseCoverage: (cut: Readonly<Coverage>) => (Coverage & { evidence: string }) | undefined;
  controller: StorageDriverController;
  readLiveCheckpoint?: () => LiveCheckpoint | undefined;
  eligibleObservations?: readonly EligibleChoice[];
  // Absolute performance.now() deadlines on this fixture process; no renewed timeout on retry/cleanup.
  deadlines: { work: number; fault: number; returnView: number; cleanup: number };
  signal: AbortSignal;
  maxModelRequestBytes: number; // admitted fixture budget, no new storage-fault threshold
  // Independently retained continuity, closure, queue depth, HTTP/clock/coverage evidence, not granted by this driver.
  postScope?: (scope: Scope) => PostScope | undefined;
  noResetRef?: () => string | undefined;
  close?: () => StorageWindow["close"];
  attempts?: () => StorageWindow["attempts"];
  wireLag?: Parameters<typeof captureMountedInputs>[6];
};
export function storageTurnInputs(attempt: string) {
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(attempt) || attempt.trim() !== attempt)
    throw new DriverIssue("Invalid synthetic attempt");
  const suffix = hash(attempt).slice(0, 24);
  const markers = Object.fromEntries(
    turns.map((t) => [
      t,
      { input: "SR01-" + t + "-input-" + suffix, answer: "SR01-" + t + "-answer-" + suffix },
    ]),
  ) as Record<Turn, { input: string; answer: string }>;
  const digests = Object.fromEntries(
    turns.map((t) => [t, { input: hash(markers[t].input), answer: hash(markers[t].answer) }]),
  ) as typeof markers;
  return {
    markers,
    digests,
    room: "channel:qa-storage-" + attempt,
    nonce: "N-" + suffix,
    callId: "call_" + suffix,
    itemId: "fc_" + suffix,
  };
}
const remaining = (d: number) => {
  const n = Math.floor(d - performance.now());
  if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647)
    throw new DriverIssue("SR01 deadline unavailable");
  return n;
};
const signalUntil = (d: number, signal?: AbortSignal) => {
  const s = AbortSignal.timeout(remaining(d));
  return signal ? AbortSignal.any([signal, s]) : s;
};
// Bound observation only. Racing a completion promise is NOT cancellation or a join; the owner
// still receives its original signal/deadline, and outstanding owner operations are joined in finally.
function notification<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("SR01 observation cutoff"));
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
function loopback(value: string) {
  const u = new URL(value);
  if (
    u.protocol !== "http:" ||
    !["127.0.0.1", "[::1]"].includes(u.hostname) ||
    !u.port ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    throw new DriverIssue("Non-fixture endpoint");
  return u;
}
function samePeer(s: StorageWindow["start"], base: StorageWindow["start"], scope: Scope) {
  return (
    !!s &&
    !!base &&
    s.attempt === scope.attempt &&
    s.origin === "controller" &&
    !!s.ref &&
    s.writable &&
    base.writable &&
    !!base.bootProcess &&
    !!base.mount &&
    s.bootProcess === base.bootProcess &&
    s.mount === base.mount &&
    s.document === scope.document &&
    s.session === scope.session &&
    s.store === scope.store &&
    s.volume === scope.volume &&
    s.fsid === scope.fsid
  );
}
function validRead(r: Read | undefined, s: Scope) {
  return (
    !!r &&
    r.origin === "reader" &&
    r.attempt === s.attempt &&
    !!r.tx &&
    !!r.ref &&
    r.store === s.store &&
    r.session === s.session &&
    r.branch === s.branch &&
    r.complete &&
    r.activeBranch &&
    r.lineage.includes(s.anchor)
  );
}
function controlAnchor(r: Read, wire: Wire, control: { input: string; answer: string }) {
  const ins = r.rows.filter((x) => x.key === wire.key + ":user"),
    answers = r.rows.filter((x) => x.run === wire.run && x.kind === "assistant");
  return ins.length === 1 &&
    ins[0].run === wire.run &&
    ins[0].kind === "input" &&
    ins[0].digest === control.input &&
    r.userEventIds.includes(ins[0].key) &&
    r.lineage.includes(ins[0].key) &&
    answers.length === 1 &&
    answers[0].digest === control.answer &&
    r.lineage.includes(answers[0].key) &&
    r.rows.filter((x) => x.run === wire.run && x.kind === "terminal-success").length === 1
    ? answers[0].key
    : undefined;
}
export function validActivation(
  scope: Scope,
  accepted: Stamp | undefined,
  pressure: NonNullable<StorageWindow["pressure"]>,
  stop: NonNullable<StorageWindow["stopFiller"]>,
) {
  return (
    !!accepted?.ref &&
    accepted.origin === "receiver" &&
    accepted.attempt === scope.attempt &&
    (stop.follows?.includes(accepted.ref) ||
      (accepted.clock === stop.clock && accepted.hi < stop.lo)) &&
    !(stop.clock === accepted.clock && stop.hi < accepted.lo) &&
    !!scope.attempt &&
    !!scope.store &&
    !!scope.fsid &&
    !!scope.volume &&
    stop.origin === "controller" &&
    stop.attempt === scope.attempt &&
    stop.volume === scope.volume &&
    stop.fsid === scope.fsid &&
    !!stop.ref &&
    !!stop.allocationSet &&
    !!stop.retainedSample &&
    stop.ref !== pressure.ref &&
    stop.ref !== accepted.ref &&
    pressure.origin === "allocator" &&
    pressure.attempt === scope.attempt &&
    !!pressure.ref &&
    pressure.volume === scope.volume &&
    pressure.fsid === scope.fsid &&
    pressure.layout === "separate" &&
    [
      pressure.preSample,
      pressure.activeSample,
      pressure.metadata,
      pressure.data,
      pressure.reserve,
      pressure.unallocated,
    ].every(Boolean) &&
    pressure.preSample !== pressure.activeSample &&
    stop.retainedSample !== pressure.preSample &&
    stop.kind === "activation-stop-filler" &&
    stop.state === "stopped" &&
    stop.allocations === "retained" &&
    stop.pressureRef === pressure.ref &&
    stop.acceptanceRef === accepted.ref &&
    (stop.follows?.includes(pressure.ref) ||
      (pressure.clock === stop.clock && pressure.hi < stop.lo)) &&
    !(pressure.clock === stop.clock && stop.hi < pressure.lo)
  );
}
export function requirePreReturn(
  q: EvidenceRead,
  s: Scope,
  cKey: string,
  cWire: Wire,
  c: { input: string; answer: string },
  rDigest: string,
  used: readonly Read[],
  relief: NonNullable<StorageWindow["relief"]>,
) {
  const r = q.snapshot,
    m = q.markerLookup;
  if (
    !r ||
    !validRead(r, s) ||
    relief.kind !== "capacity-restored" ||
    relief.attempt !== s.attempt ||
    relief.volume !== s.volume ||
    relief.fsid !== s.fsid ||
    relief.origin !== "controller" ||
    !relief.ref ||
    !used.length ||
    used.some((x) => x.tx === r.tx || x.ref === r.ref) ||
    controlAnchor(r, cWire, c) !== cKey ||
    !m?.complete ||
    !m.ref ||
    m.tx !== r.tx ||
    m.session !== s.session ||
    m.store !== s.store ||
    m.branch !== s.branch ||
    m.digest !== rDigest ||
    m.count !== 0 ||
    !r.rows.every(
      (row) => !(["input", "pending", "consumed"].includes(row.kind) && row.digest === rDigest),
    ) ||
    !(r.follows?.includes(relief.ref) || (r.clock === relief.clock && relief.hi < r.lo)) ||
    (r.clock === relief.clock && r.hi < relief.lo)
  )
    throw new DriverIssue("Pre-return observation is unbound/incomplete");
  return r;
}

// Immutable cut on the already-designated healthy artifact volume. No mutable DB read after R can replace it.
export async function retainBeforeReturn(
  dir: string,
  cut: { snapshot: Read; markerLookup: NonNullable<EvidenceRead["markerLookup"]> },
  capture: Capture,
  reliefRef: string,
) {
  const bytes = Buffer.from(JSON.stringify(cut) + "\n"),
    sha256 = hash(bytes),
    name = "storage-pre-return.json";
  const file = await open(join(dir, name), "wx", 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  const parent = await open(dir, "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
  const readback = await readFile(join(dir, name));
  if (!bytes.equals(readback)) throw new DriverIssue("Pre-return readback differs");
  const retained = JSON.parse(readback.toString("utf8")) as typeof cut;
  const now = performance.now(),
    seal = observe(
      capture,
      "retained-pre-R",
      "controller",
      { clock: capture.nodeClock, lo: now, hi: now },
      {
        name,
        sha256,
        readRef: cut.snapshot.ref,
        tx: cut.snapshot.tx,
        markerRef: cut.markerLookup.ref,
        reliefRef,
      },
      [cut.snapshot.ref],
    );
  if (!seal) throw new DriverIssue("No pre-R seal");
  return { seal, retained };
}

// Construct once. The two wire encodings represent the same completed Response; neither is an emission receipt.
export async function designateWriterResponse(
  selection: ReturnType<typeof storageTurnInputs>,
  cap: Capture,
  directory: string,
) {
  const { callId, itemId, room, nonce } = selection,
    stream = new MockResponseStream("resp_" + itemId);
  stream.tool({
    type: "function_call",
    id: itemId,
    call_id: callId,
    name: "message",
    arguments: JSON.stringify({
      action: "send",
      channel: "qa-channel",
      accountId: "default",
      target: room,
      message: nonce,
    }),
  });
  const events = stream.complete(16),
    completed = events.find((e) => e.type === "response.completed")?.response;
  const item = completed?.output[0];
  if (
    !completed ||
    completed.output.length !== 1 ||
    item?.type !== "function_call" ||
    item.id !== itemId ||
    item.call_id !== callId
  )
    throw new DriverIssue("Missing immutable F response");
  const json = JSON.stringify(completed),
    sse = events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("");
  const fullCall = item.call_id + "|" + item.id,
    jsonHash = hash(json),
    sseHash = hash(sse);
  // Only fixed synthetic fixture bytes; no request, transcript, environment, auth, or actual chat text.
  const name = "storage-mock-response-designation.json",
    payload = Buffer.from(JSON.stringify({ json, sse }) + "\n");
  const file = await open(join(directory, name), "wx", 0o600);
  try {
    await file.writeFile(payload);
    await file.sync();
  } finally {
    await file.close();
  }
  const dir = await open(directory, "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
  if (!payload.equals(await readFile(join(directory, name))))
    throw new DriverIssue("F designation readback differs");
  const at = performance.now(),
    ref = observe(
      cap,
      "mock-F-response-designation",
      "controller",
      { clock: cap.nodeClock, lo: at, hi: at },
      { name, fileSha256: hash(payload), responseId: completed.id, fullCall, jsonHash, sseHash },
    )?.ref;
  if (!ref) throw new DriverIssue("F response designation not retained");
  return Object.freeze({ json, sse, fullCall, jsonHash, sseHash, responseId: completed.id, ref });
}
type Designation = Awaited<ReturnType<typeof designateWriterResponse>>;
type Emission = { started: number; finished: number; refs: string[]; lost: boolean };
export function sendDesignated(
  res: ServerResponse,
  sel: Designation,
  sse: boolean,
  cap: Capture,
  em: Emission,
) {
  // Only this fixture's real original onRequest path calls this. Count attempts even if the sink or transport fails.
  const ordinal = ++em.started,
    bytes = sse ? sel.sse : sel.json,
    lo = performance.now();
  const onClose = () => {
    if (!res.writableFinished) em.lost = true;
  };
  res.once("close", onClose);
  res.once("finish", () => {
    res.off("close", onClose);
    try {
      const digest = hash(bytes);
      if (
        digest !== (sse ? sel.sseHash : sel.jsonHash) ||
        !res.writableFinished ||
        res.statusCode !== 200
      ) {
        em.lost = true;
        return;
      }
      const at = observe(
        cap,
        "mock-F-response-finished",
        "wire",
        { clock: cap.nodeClock, lo, hi: performance.now() },
        {
          ordinal,
          status: res.statusCode,
          encoding: sse ? "sse" : "json",
          bytes: Buffer.byteLength(bytes),
          digest,
          designationRef: sel.ref,
          responseId: sel.responseId,
          fullCall: sel.fullCall,
        },
        [sel.ref],
      );
      em.finished++;
      if (!at || ordinal !== 1) em.lost = true;
      else em.refs.push(at.ref);
    } catch {
      em.lost = true;
    }
  });
  res.writeHead(200, { "content-type": sse ? "text/event-stream" : "application/json" }).end(bytes);
}
export function directWriterLaunch(root: string, cmd: GW["command"], extra?: readonly string[]) {
  if (
    !isAbsolute(root) ||
    extra?.length ||
    (cmd &&
      (cmd.processBoundary ||
        cmd.usePackagedPlugins ||
        cmd.executablePath !== process.execPath ||
        (cmd.cwd !== undefined && cmd.cwd !== root) ||
        cmd.argsSuffix?.length ||
        cmd.argsPrefix?.length !== 1 ||
        cmd.argsPrefix[0] !== join(root, "dist", "index.js")))
  )
    throw new DriverIssue("Not the direct source mock launch");
}
type TerminalFact = {
  turn: Turn;
  session: string;
  run: string;
  epoch: number;
  seq: number;
  ref: string;
  state: string;
  answer: string | null;
  entry: string | null;
  sendRef: string;
};
export function writerTurn(
  session: string,
  turn: "C" | "R",
  w: Wire | undefined,
  rows: readonly TerminalFact[],
  answer: string,
): WriterTurn {
  const e = rows.length === 1 ? rows[0] : undefined;
  if (
    !w ||
    w.turn !== turn ||
    w.run !== w.key ||
    !e ||
    e.turn !== turn ||
    e.session !== session ||
    e.epoch !== w.epoch ||
    e.run !== w.key ||
    e.sendRef !== w.ref ||
    e.state !== "final" ||
    e.answer !== answer ||
    !w.ref ||
    !e.ref ||
    w.ref === e.ref
  )
    throw new DriverIssue("No unique original send and final pair");
  return { session, run: e.run, sendRef: w.ref, terminalRef: e.ref };
}
function bindReaderFile(
  s: Scope,
  r: EvidenceRead,
  armed: Awaited<ReturnType<Link["armAfterResolve"]>>,
) {
  const file = r.readerFile,
    snap = r.snapshot;
  if (
    !snap ||
    !validRead(snap, s) ||
    !file ||
    !file.evidence ||
    file.sourceRef !== snap.ref ||
    file.attempt !== s.attempt ||
    file.session !== s.session ||
    file.agentKey !== s.key ||
    file.branch !== s.branch ||
    file.store !== snap.store ||
    file.mainFile !== armed.mainFile ||
    armed.session !== s.session ||
    armed.attempt !== s.attempt
  )
    throw new DriverIssue("No independent same-session reader/file binding");
}
async function modelFixture(
  selection: ReturnType<typeof storageTurnInputs>,
  maxBytes: number,
  designated: Designation,
  cap: Capture,
  em: Emission,
) {
  const { markers, callId, itemId } = selection;
  return startOpenAiResponsesModelServer({
    modelId: "gpt-5.6-luna",
    bindError: "SR01 provider unavailable",
    async onRequest(req, res) {
      const bytes = await readByteStreamWithLimit(req, { maxBytes });
      const b = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>,
        input = normalizeResponsesInput(b.input);
      const current = splitMockConversationContext(extractLastUserText(input)).current;
      const last = current.trimEnd().split(/\r?\n/u).at(-1)?.trim() ?? "";
      const matches = turns.filter(
        (t) => last === markers[t].input || last.endsWith(" " + markers[t].input),
      );
      const t = matches.length === 1 ? matches[0] : undefined;
      const returned = input.some((x) => x.type === "function_call_output" && x.call_id === callId);
      if (t === "F" && !returned && hasToolDefinition(b, "message")) {
        sendDesignated(res, designated, b.stream === true, cap, em);
        return;
      }
      const answer = t === "C" || t === "R" ? markers[t].answer : returned ? markers.F.answer : "";
      const events = buildAssistantEvents([
        {
          id: "msg_" + (t ?? "continuation") + "_" + itemId,
          text: answer,
          streamDeltas: answer ? [answer] : [],
        },
      ]);
      if (b.stream === true)
        res
          .writeHead(200, { "content-type": "text/event-stream" })
          .end(events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""));
      else
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(events.find((e) => e.type === "response.completed")?.response));
    },
  });
}

// The only commit producer is the closed native feed. Bind its sends again after
// detachment: a later send/rebind or a second producer cannot silently win a spread.
export function bindAnswerTiming(
  plan: StoragePlan,
  w: StorageWindow,
  observed: StorageWindow["chat"],
  feed: CommitEvidence,
  wire: readonly Wire[],
) {
  const commits: NonNullable<StorageWindow["commits"]> = {};
  const missing: string[] = [];
  const refs = turns.map((t) => feed.commits[t]?.ref).filter(Boolean);
  for (const t of turns) {
    const old = observed[t]?.send,
      send = w.chat[t]?.send,
      row = feed.commits[t],
      p = plan.turns[t];
    const sent = wire.filter((x) => x.turn === t);
    const claimed =
      t !== "F" ||
      [
        w.chat.F?.terminal,
        w.chat.F?.view,
        ...(w.priorFrames?.F ?? []),
        ...(w.priorViews?.F ?? []),
      ].some((v) => v?.state === "final");
    if (w.commits?.[t] !== undefined) {
      missing.push(t + ":competing answer timing producer");
      continue;
    }
    if (!row) {
      if (claimed) missing.push(t + ":answer commit timing unavailable");
      continue;
    }
    if (
      !old ||
      !send ||
      sent.length !== 1 ||
      sent[0].ref !== old.ref ||
      sent[0].key !== p.requestKey ||
      sent[0].rpc !== old.rpc ||
      old.ref !== send.ref ||
      old.rpc !== send.rpc ||
      ![old, send].every(
        (x) =>
          x.origin === "wire" &&
          x.attempt === plan.attempt &&
          x.session === plan.session &&
          x.run === p.run &&
          x.requestKey === p.requestKey &&
          x.input === p.input,
      ) ||
      row.attempt !== plan.attempt ||
      row.session !== plan.session ||
      row.run !== p.run ||
      row.store !== plan.store ||
      row.origin !== "writer" ||
      !row.key ||
      !row.clock ||
      !row.ref ||
      !Number.isFinite(row.lo) ||
      !Number.isFinite(row.hi) ||
      row.lo > row.hi ||
      refs.filter((r) => r === row.ref).length !== 1 ||
      !feed.support[t]?.includes(row.ref)
    ) {
      missing.push(t + ":closed send/commit binding incomplete");
      continue;
    }
    commits[t] = row;
  }
  return { commits, missing };
}

export type StorageCOnlyOptions = Readonly<{ mode: "c-only" }>;
type COnlyReturn = ReturnType<typeof import("./healthy-c-owner.mts").runMountedCOnly>;
export function runStorageDriver(o: StorageCOnlyOptions): COnlyReturn;
export function runStorageDriver(
  o: StorageDriverOptions,
): ReturnType<typeof runIndependentStorageDriver>;
export function runStorageDriver(o: StorageDriverOptions | StorageCOnlyOptions) {
  if ("mode" in o) {
    if (o.mode !== "c-only" || Reflect.ownKeys(o).length !== 1)
      throw new DriverIssue("Invalid C-only options");
    return import("./healthy-c-owner.mts").then(({ runMountedCOnly }) => runMountedCOnly());
  }
  return runIndependentStorageDriver(o);
}

async function runIndependentStorageDriver(o: StorageDriverOptions) {
  const { attempt, session, dataDemandBytes } = o.plan,
    sel = storageTurnInputs(attempt),
    { markers, digests } = sel;
  const call = sel.callId + "|" + sel.itemId,
    wire: Wire[] = [],
    missing = new Set<string>(),
    cuts: StorageWindow["reads"] = {};
  const branches: Branch[] = [];
  const backend: BackendFields = {},
    phys: ControllerFields = {};
  const times = o.deadlines;
  const controller = o.controller;
  let nomination: Nomination | null = null;
  let submitted: W3Handoff | undefined;
  let choiceAudit: ChoiceAudit | undefined;
  if (
    !(
      times.fault < times.returnView &&
      times.returnView < times.work &&
      times.work < times.cleanup
    ) ||
    !Number.isSafeInteger(dataDemandBytes) ||
    dataDemandBytes <= 0 ||
    !Number.isSafeInteger(o.maxModelRequestBytes) ||
    o.maxModelRequestBytes <= 0 ||
    o.page.url() !== "about:blank" ||
    o.capture.attempt !== attempt ||
    !/^agent:qa:/u.test(o.key) ||
    !session
  )
    throw new DriverIssue("Invalid SR01 fixture scope");
  const limit = signalUntil(times.work, o.signal),
    faultSignal = signalUntil(times.fault, limit),
    cleanupLimit = signalUntil(times.cleanup);
  limit.throwIfAborted();
  directWriterLaunch(o.repoRoot, o.command, o.runtimePreloads);
  const stateDir = await realpath(o.stateDir),
    out = await realpath(o.outputDir);
  if ((await realpath(o.repoRoot)) !== o.repoRoot)
    throw new DriverIssue("Need canonical qualified source checkout");
  if ((await stat(stateDir, { bigint: true })).dev === (await stat(out, { bigint: true })).dev)
    throw new DriverIssue("Evidence shares state device");
  const final = Object.fromEntries(
    turns.map((t) => [
      t,
      Promise.withResolvers<{
        run: string;
        entry: string | null;
        answer: string | null;
        state: string;
      }>(),
    ]),
  ) as Record<
    Turn,
    ReturnType<
      typeof Promise.withResolvers<{
        run: string;
        entry: string | null;
        answer: string | null;
        state: string;
      }>
    >
  >;
  let preSeal: Stamp | undefined,
    rLink: Stamp | undefined,
    rArmed = false,
    rawPreReturnSha256: string | undefined;
  const sends = new Map<string, ObservedSend>();
  const readerFiles = new Map<string, NonNullable<EvidenceRead["readerFile"]>>();
  let recordScope: RecordScope | undefined,
    records: ReturnType<typeof openStorageRecords> | undefined;
  const reports = () => {
    if (!records) throw new DriverIssue("Writer file not armed");
    return records;
  };
  const currentPlan = () => {
    if (!recordScope) throw new DriverIssue("Missing record scope");
    return readPlanAtCut(recordScope, wire, sends, digests, rawPreReturnSha256);
  };
  let observeFAdmission: (() => void) | undefined;
  type Fact = Parameters<Parameters<typeof import("./mounted-chat.ts").watchChatSocket>[5]>[2];
  let link: Link | undefined,
    closedWriter = false;
  let writerReady: Awaited<ReturnType<Link["readyAfterControl"]>> | undefined,
    writerClose: Awaited<ReturnType<Link["closeAfterReturn"]>> | undefined;
  let writerJoin: Awaited<ReturnType<Link["join"]>> | undefined,
    writerFinishedRef: string | undefined,
    parentAttached = false;
  const emission: Emission = { started: 0, finished: 0, refs: [], lost: false };
  const endpoints: Record<Turn, TerminalFact[]> = { C: [], F: [], R: [] };
  const phaseCuts: Partial<Record<"C" | "R" | "end", PhaseCut>> = {};
  const publicAnswers: Partial<
    Record<"C" | "R", WriterTurn & { viewRef: string; domEntry: string; wireEntry: string | null }>
  > = {};
  const domAnswer = new Map<string, { document: string; entry: string; turn: "C" | "R" }>();
  const acceptStamps = new Map<string, Stamp>();
  const acceptNative = new Map<string, Readonly<{ clock: string; hi: number }>>();
  const cap: Capture = {
    ...o.capture,
    retain(record) {
      const ref = o.capture.retain(record);
      if (ref && record.kind === "receiver-creation") {
        acceptNative.set(ref, Object.freeze({ clock: record.native.clock, hi: record.native.hi }));
        acceptStamps.set(ref, {
          attempt,
          ref,
          origin: record.origin,
          ...record.mapped,
          follows: record.follows,
        });
      }
      if (ref && record.kind === "pane-sample") {
        type View = Awaited<
          ReturnType<Awaited<ReturnType<typeof import("./mounted-chat.ts").bindChatPane>>["sample"]>
        >["value"];
        const v = record.value as { document: string; cut: string; value: View },
          t = v.cut === "C-view" ? "C" : v.cut === "R-view" ? "R" : undefined;
        if (t && v.value.key === o.key) {
          const rows = v.value.rows.filter(
            (r) => r.role === "answer" && r.turn === t && r.digest === digests[t].answer,
          );
          if (rows.length === 1 && !rows[0].streaming && rows[0].entry)
            domAnswer.set(ref, { document: v.document, entry: rows[0].entry, turn: t });
        }
      }
      if (!ref || record.kind !== "ws") return ref;
      const { epoch, fact } = record.value as { epoch: number; fact: Fact };
      if (fact.kind === "send" && fact.req.sessionKey === o.key && fact.req.sessionId === session) {
        const r = fact.req;
        if (r.input !== digests[r.turn].input) {
          missing.add("wire marker mismatch");
          return ref;
        }
        const fields = sendFields(r, session);
        if (!fields || sends.has(ref) || record.attempt !== attempt || record.origin !== "wire") {
          missing.add("browser capture gap");
          return ref;
        }
        sends.set(ref, {
          ...record.mapped,
          origin: "wire",
          attempt,
          ref,
          follows: record.follows,
          ...fields,
        });
        wire.push({ turn: r.turn, key: r.key, rpc: r.rpc, epoch, ref });
        if (r.turn === "R" && rArmed && preSeal && !rLink) {
          rLink = observe(
            o.capture,
            "R-original-dispatch",
            "wire",
            record.native,
            {
              sendRef: ref,
              rpc: r.rpc,
              epoch,
              key: r.key,
              preReturnSeal: preSeal.ref,
              rawPreReturnSha256,
            },
            [preSeal.ref],
          );
        }
      }
      if (fact.kind === "reply") {
        const rows = wire.filter(
          (x) =>
            x.epoch === epoch &&
            x.rpc === fact.req.rpc &&
            x.turn === fact.req.turn &&
            x.key === fact.req.key,
        );
        if (rows.length === 1 && fact.req.sessionId === session && fact.req.sessionKey === o.key) {
          const r = rows[0];
          if (r.replyRef) {
            missing.add("duplicate reply");
            return ref;
          }
          r.replyRef = ref;
          r.replyOk = fact.reply.ok;
          r.status = fact.reply.status ?? undefined;
          r.replyRun = fact.reply.run ?? undefined;
          if (fact.reply.run && fact.reply.run !== r.key)
            missing.add("raw reply run differs from original request key");
          if (fact.reply.ok && fact.reply.run === r.key) {
            r.run = fact.reply.run;
            // Tighten the absence interval only if M genuinely does not exist at this fresh sample.
            if (r.turn === "F" && r.status === "started")
              try {
                observeFAdmission?.();
              } catch {
                missing.add("receiver sample at raw admission unavailable");
              }
          }
        }
      }
      if (
        fact.kind === "event" &&
        fact.event.session === session &&
        fact.event.sessionKey === o.key
      ) {
        const e = fact.event,
          rows = wire.filter((x) => x.epoch === epoch && x.turn === e.turn && x.key === e.run);
        if (rows.length === 1) {
          rows[0].run = e.run; // actual event, NOT a replacement started ACK
          if (!e.yielded && ["final", "error", "aborted"].includes(e.state)) {
            const list = endpoints[e.turn];
            if (list.length < 2) list.push({ ...e, epoch, ref, sendRef: rows[0].ref });
            final[e.turn].resolve(e);
          }
        }
      }
      if (fact.kind === "capture-gap") missing.add("browser capture gap");
      return ref;
    },
  };
  const http = captureOriginalPost(cap, sel.nonce),
    owner = createQaGatewayChild();
  let model: Awaited<ReturnType<typeof modelFixture>> | undefined,
    lab: Awaited<ReturnType<typeof startQaLabServer>> | undefined;
  let ui: ReturnType<typeof captureMountedInputs> | undefined,
    rx: ReturnType<typeof captureReceiverInputs> | undefined;
  let beforeRef: string | undefined,
    afterRef: string | undefined,
    epoch: string | undefined,
    scope: Scope | undefined;
  let activationAttempted = false,
    gatewayStarted = false,
    stage = "setup",
    cleanupFailed = false;
  let answerEvidence: CommitEvidence | undefined;
  let observedSends: StorageWindow["chat"] | undefined;
  function originalPlan(): StoragePlan | undefined {
    // Expected run identity on the ordinary send path is the original idempotency key (sendFields).
    // wire.run stays absent unless the caller or public event corroborated it. A plan is not an admission receipt.
    const expected = Object.fromEntries(
      turns.flatMap((t) => {
        const w = unique(t);
        return w ? [[t, { ...digests[t], run: w.key, requestKey: w.key }]] : [];
      }),
    );
    return turns.every((t) => expected[t]) && new Set(wire.map((w) => w.key)).size === 3
      ? {
          ...o.plan,
          dataDemandBytes,
          turns: expected as StoragePlan["turns"],
          account: "default",
          room: sel.room,
          nonce: sel.nonce,
          call,
        }
      : undefined;
  }
  const unique = (turn: Turn) => {
    const rows = wire.filter((w) => w.turn === turn);
    return rows.length === 1 ? rows[0] : undefined;
  };
  const phaseCut = (label: "C" | "R" | "end") => {
    if (!link) return;
    const lo = performance.now(),
      rows = link.phaseRows(),
      hi = performance.now();
    const receipt = observe(
      cap,
      "writer-request-phases",
      "controller",
      { clock: cap.nodeClock, lo, hi },
      { label, ...rows },
    );
    if (!receipt) {
      missing.add(label + ": phase capture not retained");
      return;
    }
    if (rows.overflow) missing.add(label + ": phase capture reported loss");
    return (phaseCuts[label] = { ref: receipt.ref, rows });
  };
  const phaseProofs: string[] = [];
  const phaseInput = (cut: PhaseCut | undefined, closed: boolean) => {
    const bootProcess = phys.start?.bootProcess;
    if (!cut || !scope || !bootProcess || cut.rows.closed !== closed || cut.rows.overflow) return;
    const q = Object.freeze({
      attempt,
      session,
      pid: scope.pid,
      sourceRef: cut.ref,
      bootProcess,
      digest: hash(JSON.stringify(cut.rows)),
      closed,
    });
    const proof = o.phaseCoverage(q);
    if (
      !proof?.evidence ||
      proof.evidence === q.sourceRef ||
      proof.closed !== closed ||
      proof.digest !== q.digest ||
      proof.sourceRef !== q.sourceRef ||
      proof.bootProcess !== bootProcess ||
      proof.attempt !== attempt ||
      proof.pid !== q.pid ||
      proof.session !== session
    )
      return;
    phaseProofs.push(proof.evidence);
    return projectPhases({ attempt, session, bootProcess }, cut.rows);
  };
  const read = async (cut: Cut, signal: AbortSignal, deadline: number) => {
    signal.throwIfAborted();
    remaining(deadline);
    const result = await reports().checkpoint(cut, currentPlan());
    const snapshot = result.window.reads[cut];
    const q: EvidenceRead = { snapshot, readerFile: snapshot && readerFiles.get(snapshot.ref) };
    remaining(deadline);
    signal.throwIfAborted();
    if (q.snapshot) {
      if (
        !validRead(q.snapshot, scope!) ||
        Object.values(cuts).some((x) => x && (x.tx === q.snapshot!.tx || x.ref === q.snapshot!.ref))
      )
        throw new DriverIssue("Invalid/reused backend checkpoint");
      cuts[cut] = q.snapshot;
    } else missing.add("missing " + cut + " read");
    return q;
  };
  const cleanupProblems: string[] = [];
  let writerFinish: Promise<CompletedWriter> | undefined, handoff: Promise<void> | undefined;
  function startWriterFinish() {
    if (!link || writerFinish || !writerReady)
      throw new DriverIssue("Writer finish without a unique ready owner");
    // Called once AFTER the independent observation window, never to release the held HTTP ACK.
    writerFinish = link.finishWriter();
    handoff = writerFinish.then(async (done) => {
      const now = performance.now();
      writerFinishedRef = observe(
        cap,
        "writer-finish-returned",
        "controller",
        { clock: cap.nodeClock, lo: now, hi: now },
        { sealSha256: done.retainedSealSha256, dev: done.descriptor.dev, ino: done.descriptor.ino },
      )?.ref;
      if (!writerFinishedRef) missing.add("writer finish receipt not retained");
      if (!writerFinishedRef) return;
      const plan = currentPlan();
      if (!plan.fault?.rpc) throw new DriverIssue("No original F request for writer");
      parentAttached = await reports().attachFinishedWriter(plan, done);
      if (!parentAttached) missing.add("Joined writer file not independently retained");
    });
    void handoff.catch(() => {
      missing.add("writer finish/records attachment incomplete");
    });
    return handoff;
  }
  let safetyTask: Promise<void> | undefined;
  function safety() {
    if (!activationAttempted || safetyTask) return safetyTask;
    // Start exactly once even if the work signal fires while a controller operation is pending.
    safetyTask = Promise.resolve()
      .then(() => o.controller.cleanup(cleanupLimit, phys.relief?.ref))
      .catch(() => {
        cleanupFailed = true;
        cleanupProblems.push("controller safety cleanup");
      });
    return safetyTask;
  }
  let observationJoin: ReturnType<StorageDriverController["observeReleased"]> | undefined;
  let traceBegin: Stamp | undefined, liveCut: LiveCut | undefined, frozen: FrozenTrace | undefined;
  let traceRead: Promise<FrozenTrace> | undefined;
  let normalRelease = false;
  let reliefTask: Promise<NonNullable<StorageWindow["relief"]>> | undefined;
  const beginRelief = () => {
    if (reliefTask) return reliefTask;
    const s = scope,
      stop = phys.stopFiller;
    if (!normalRelease || safetyTask || !s || !stop)
      throw new DriverIssue("No qualifying relief path");
    reliefTask = Promise.resolve().then(() => o.controller.relieve(s, stop, limit));
    return reliefTask;
  };
  const onCancel = () => {
    try {
      lab?.storageReply?.abort();
    } catch {
      missing.add("receiver safety-stop receipt unavailable");
    } finally {
      void safety();
    }
  };
  const onFaultCutoff = () => {
    if (!activationAttempted || reliefTask) return;
    if (!normalRelease || limit.aborted || safetyTask) {
      onCancel();
      return;
    }
    missing.add("fault observation censored at cutoff");
    void beginRelief().catch(() => {
      void safety();
    });
  };
  faultSignal.addEventListener("abort", onFaultCutoff, { once: true });
  limit.addEventListener("abort", onCancel, { once: true });
  const clean = async (label: string, act: () => Promise<unknown>) => {
    try {
      await act();
    } catch {
      cleanupFailed = true;
      cleanupProblems.push(label);
    }
  };
  try {
    limit.throwIfAborted();
    lab = await startQaLabServer({
      repoRoot: o.repoRoot,
      host: "127.0.0.1",
      port: 0,
      embeddedGateway: "disabled",
      sendKickoffOnStart: false,
      storageReply: {
        scenarioId: "control-ui-btrfs-metadata-return",
        providerMode: "mock-openai",
        invocationId: attempt,
        actionNonce: sel.nonce,
        onOriginalPost: http.onServerPost,
      },
    });
    const hold = lab.storageReply;
    if (!hold) throw new DriverIssue("Missing mounted receiver");
    rx = captureReceiverInputs(
      lab,
      { attempt, account: "default", room: sel.room, nonce: sel.nonce },
      cap,
    );
    observeFAdmission = () => {
      rx?.observeHold();
    };
    const designated = await designateWriterResponse(sel, cap, out);
    if (designated.fullCall !== call) throw new DriverIssue("Designated selector changed");
    // Its bounded join uses endNs even upon cancellation. Do not admit a horizon beyond the existing cleanup cutoff.
    const h0 = process.hrtime.bigint(),
      leftNs = Math.floor((times.cleanup - performance.now()) * 1e6);
    if (
      !Number.isSafeInteger(leftNs) ||
      leftNs <= 0 ||
      !/^\d{1,20}$/u.test(o.writer.endNs) ||
      BigInt(o.writer.endNs) <= h0 ||
      BigInt(o.writer.endNs) > h0 + BigInt(leftNs)
    )
      throw new DriverIssue("Writer horizon exceeds fixture scope");
    link = createStorageGatewayLink({
      ...o.writer,
      attempt,
      nonce: sel.nonce,
      fullCall: designated.fullCall,
      callIdentityRef: designated.ref,
      observePhases: true,
      signal: limit,
      answerCommitDigests: { C: digests.C.answer, F: digests.F.answer, R: digests.R.answer },
    });
    const active = link;
    active.signal.addEventListener("abort", onCancel, { once: true });
    link.signal.throwIfAborted();
    model = await modelFixture(sel, o.maxModelRequestBytes, designated, cap, emission);
    const modelRef = "mock-openai/gpt-5.6-luna";
    const gateway = await owner.start({
      repoRoot: o.repoRoot,
      command: o.command,
      storageWriter: link.fixtureOption,
      providerMode: "mock-openai",
      providerBaseUrl: loopback(model.baseUrl).origin + "/v1",
      primaryModel: modelRef,
      alternateModel: modelRef,
      forcedRuntime: "openclaw",
      runtimeSelection: "configured",
      controlUiEnabled: true,
      transport: createQaChannelTransport(lab.state),
      transportBaseUrl: lab.listenUrl,
      storageHttp: http.gateway(Number(loopback(lab.listenUrl).port)),
      runtimeEnvPatch: { OPENCLAW_STATE_DIR: stateDir, NODE_OPTIONS: undefined },
      // Scope this new private fixture agent to its one intended tool. Keep existing channel/authority policies.
      mutateConfig: (cfg) => ({
        ...cfg,
        agents: {
          ...cfg.agents,
          entries: {
            ...cfg.agents?.entries,
            qa: { ...cfg.agents?.entries?.qa, tools: { profile: "messaging", allow: ["message"] } },
          },
        },
      }),
    });
    gatewayStarted = true;
    limit.throwIfAborted();
    if (
      !gateway.pid ||
      gateway.runtimeEnv.NODE_OPTIONS?.trim() ||
      gateway.runtimeEnv.OPENCLAW_BUILD_PRIVATE_QA !== "1" ||
      gateway.runtimeEnv.OPENCLAW_NO_RESPAWN !== "1" ||
      gateway.runtimeEnv.OPENCLAW_DEV_SOURCE_ROOT !== o.repoRoot ||
      gateway.runtimeEnv.OPENCLAW_STATE_DIR !== stateDir ||
      !(await stat(gateway.tempRoot, { bigint: true })).isDirectory() ||
      (await stat(gateway.tempRoot, { bigint: true })).dev ===
        (await stat(stateDir, { bigint: true })).dev
    )
      throw new DriverIssue("Unqualified process, state or healthy temp root");
    const pid = gateway.pid,
      url = loopback(gateway.baseUrl).origin;
    const resolved = (await gateway.call(
      "sessions.resolve",
      { agentId: "qa", sessionId: session },
      { timeoutMs: remaining(times.work) },
    )) as { ok?: boolean; key?: string; agentId?: string } | null;
    if (resolved?.ok !== true || resolved.key !== o.key || resolved.agentId !== "qa")
      throw new DriverIssue("Pre-existing session did not resolve");
    // Consume the original object once; gateway-child binds the original resolve request/reply to its owned process.
    const armed = await link.armAfterResolve(resolved);
    if (
      armed.callIdentityRef !== designated.ref ||
      !armed.registeredPhases ||
      armed.attempt !== attempt ||
      armed.session !== session
    )
      throw new DriverIssue("Original resolve did not arm the scoped writer");
    const ce = o.writer.controlEvidence;
    if (
      !o.writer.existing ||
      o.writer.existing.key !== o.key ||
      o.writer.existing.sessionId !== session ||
      ce.capture !== o.capture ||
      ce.anchor !== o.plan.anchor ||
      ce.inputSha256 !== digests.C.input ||
      ce.answerSha256 !== digests.C.answer
    )
      throw new DriverIssue("Control and reader scope differ");
    recordScope = Object.freeze({
      attempt,
      agent: "qa",
      key: o.key,
      physical: session,
      path: ce.parentPath,
      mainFile: armed.mainFile,
    });
    const api = o.recordOwners;
    records = openStorageRecords(
      recordScope,
      {
        emptyFile: (stage) => api.emptyFile(stage),
        calibration: (q) => api.calibration(q),
        retention: (q) =>
          q.dev === o.writer.data.dev && q.ino === o.writer.data.ino
            ? active.retention(q)
            : api.retention(q),
        physical(q) {
          const file = api.physical(q);
          if (file && q.readerHandle) {
            if (readerFiles.has(q.sourceRef)) throw new DriverIssue("Reused file observation");
            readerFiles.set(q.sourceRef, Object.freeze({ ...file }));
          }
          return file;
        },
      },
      limit,
    );
    ui = captureMountedInputs(o.page, gateway.wsUrl, o.key, session, markers, cap, o.wireLag);
    await authenticateControlUi(o.page, gateway);
    // A direct chat GET is the public document, not the authenticated Control UI.
    const chatUrl = new URL(controlUiSessionUrl(url, o.key));
    const entryUrl = new URL(buildControlUiSessionEntryUrl(chatUrl.pathname, ""), chatUrl);
    if (entryUrl.origin !== url) throw new DriverIssue("Wrong private chat origin");
    const response = await o.page.goto(entryUrl.href, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(remaining(times.work), 30_000),
    });
    if (
      !response ||
      new URL(response.url()).origin !== url ||
      response.status() !== 200 ||
      (await o.page.locator("openclaw-app").count()) !== 1
    )
      throw new DriverIssue("Unverified private chat document");
    await waitForControlUiGatewayReady(o.page, remaining(times.work));
    const mountedSession = await o.page.waitForFunction(
      (expected) => {
        const ui = window.openclawControlUi?.snapshot();
        return (
          ui?.gatewayPhase === "connected" && ui.routeReady === true && ui.sessionKey === expected
        );
      },
      o.key,
      { timeout: remaining(times.work) },
    );
    await mountedSession.dispose();
    const document = await ui.mount();
    scope = { ...o.plan, key: o.key, document, pid, call, room: sel.room, nonce: sel.nonce };
    const s = scope;
    phys.start = await o.controller.identity(s, "start", limit);
    if (!samePeer(phys.start, phys.start, s))
      throw new DriverIssue("Unqualified starting identity");
    beforeRef = rx.sample("before");
    stage = "baseline";
    const p0 = await read("baseline", limit, times.work);
    bindReaderFile(s, p0, armed);
    if (
      !p0.snapshot ||
      p0.snapshot.rows.some((row) =>
        turns.some((t) => row.digest === digests[t].input || row.digest === digests[t].answer),
      )
    )
      throw new DriverIssue("No clean baseline for selected markers");
    const roots = await o.page
      .locator("section.chat[data-chat-session-key]:visible")
      .elementHandles();
    if (roots.length !== 1) {
      await Promise.all(roots.map((x) => x.dispose()));
      throw new DriverIssue("Ambiguous mounted chat pane");
    }
    const pane = roots[0];
    try {
      const checkPane = async () => {
        limit.throwIfAborted();
        if (
          gateway.pid !== pid ||
          !(await pane.evaluate(
            (el, k) => el.isConnected && el.getAttribute("data-chat-session-key") === k,
            o.key,
          ))
        )
          throw new DriverIssue("Original pane or Gateway changed");
      };
      const box = await pane.waitForSelector(".agent-chat__composer-combobox textarea", {
        state: "visible",
        timeout: remaining(times.work),
      });
      if (!box) throw new DriverIssue("No composer");
      const liveClick = (t: Turn) => {
        active.signal.throwIfAborted();
        limit.throwIfAborted();
        if (t === "F") {
          faultSignal.throwIfAborted();
          const h = hold.observation(),
            cw = unique("C");
          const c = writerTurn(session, "C", cw, endpoints.C, digests.C.answer);
          if (
            !phaseCuts.C ||
            phaseCuts.C.rows.overflow ||
            missing.has("browser capture gap") ||
            missing.has("duplicate reply") ||
            !writerReady ||
            writerReady.session !== c.session ||
            writerReady.run !== c.run ||
            writerReady.sendRef !== c.sendRef ||
            writerReady.terminalRef !== c.terminalRef ||
            writerReady.mainFile !== armed.mainFile ||
            h.decision ||
            h.acceptance ||
            safetyTask ||
            emission.started ||
            wire.some((w) => w.turn === "F")
          )
            throw new DriverIssue("F disabled: control, link, hold or occurrence changed");
        }
      };
      const click = async (t: "F" | "R") => {
        const d = t === "F" ? times.fault : times.work;
        liveClick(t);
        await checkPane();
        if ((await box.inputValue()) !== markers[t].input)
          throw new DriverIssue("Draft changed before click");
        await pane.waitForSelector("button.chat-send-btn--stop", {
          state: "hidden",
          timeout: remaining(t === "F" ? times.fault : times.work),
        });
        const send = await pane.waitForSelector(
          'button.chat-send-btn--send[aria-label="Send message"]:not(.chat-send-btn--dictation-commit):not([aria-busy="true"]):not(:disabled)',
          { state: "visible", timeout: remaining(d) },
        );
        if (!send) throw new DriverIssue("No original send button");
        try {
          liveClick(t);
          await send.click({ timeout: remaining(d) });
        } finally {
          await send.dispose();
        }
      };
      const answerCut = async (t: "C" | "R", deadline: number) => {
        const e = await notification(final[t].promise, signalUntil(deadline, limit));
        if (e.state !== "final" || e.answer !== digests[t].answer)
          throw new DriverIssue("No scoped public answer");
        // server-chat-live-text.projectChatTerminalMessage need not supply __openclaw.id.
        // Compare an actual DOM id against the independent DB answer; never add id to the captured frame.
        // Markers are generated ASCII strings; compare the visible text, role and actual entry, not a conversation substring.
        const text = await pane.waitForSelector(
          '.chat-group.assistant:not(.chat-group--peer,.chat-group--forwarded):not([data-chat-streaming="true"]) .chat-bubble[data-message-id][data-entry-id] .chat-text:text-is("' +
            markers[t].answer +
            '")',
          { state: "visible", timeout: remaining(deadline) },
        );
        if (!text) throw new DriverIssue("No visible answer");
        try {
          const shotRef = await ui!.sample(t === "C" ? "C-view" : "R-view"),
            row = domAnswer.get(shotRef);
          if (
            !row ||
            row.turn !== t ||
            row.document !== document ||
            (e.entry !== null && row.entry !== e.entry)
          )
            throw new DriverIssue("No uniquely rendered scoped answer");
          const pair = writerTurn(session, t, unique(t), endpoints[t], digests[t].answer);
          publicAnswers[t] = Object.freeze({
            ...pair,
            viewRef: shotRef,
            domEntry: row.entry,
            wireEntry: e.entry,
          });
          return { shotRef, entry: row.entry };
        } finally {
          await text.dispose();
        }
      };
      stage = "control";
      const mounted = o.page.locator("section.chat[data-chat-session-key]:visible");
      const cShot = await runMountedControlTurn({
        pane: mounted,
        key: s.key,
        prompt: markers.C.input,
        answer: markers.C.answer,
        onlyAnswer: false,
        belongsToOriginal: (button) =>
          button.evaluate(
            (el, original) => el.isConnected && el.closest("section.chat") === original,
            pane,
          ),
        bound: <V>(promise: Promise<V>) => notification(promise, limit),
        sendMs: () => remaining(times.work),
        answerMs: () => remaining(times.fault),
        prepare: async () => {
          await ui!.sample();
          liveClick("C");
          await checkPane();
        },
        beforeDispatch: () => liveClick("C"),
        returned: () => {},
        rendering: () => {},
        terminal: async () => {
          const e = await notification(final.C.promise, signalUntil(times.fault, limit));
          if (e.state !== "final" || e.answer !== digests.C.answer)
            throw new DriverIssue("No scoped public C answer");
          return e;
        },
      });
      await checkPane();
      const shotRef = await ui.sample("C-view"),
        row = domAnswer.get(shotRef),
        e = cShot.terminal;
      if (
        !row ||
        row.turn !== "C" ||
        row.document !== document ||
        row.entry !== cShot.rendered.entry ||
        (e.entry !== null && row.entry !== e.entry)
      )
        throw new DriverIssue("Unbound C terminal/view");
      const cPair = writerTurn(session, "C", unique("C"), endpoints.C, digests.C.answer);
      publicAnswers.C = Object.freeze({
        ...cPair,
        viewRef: shotRef,
        domEntry: row.entry,
        wireEntry: e.entry,
      });
      const controlView = { shotRef, entry: row.entry };
      const prefix = phaseCut("C"),
        inputs = phaseInput(prefix, false);
      const provisional = prefix && inputs && controlPath(session, inputs, prefix.ref, wire);
      if (!provisional) throw new DriverIssue("No retained raw control admission path");
      branches.push(provisional);

      const cResult = await read("control", limit, times.work),
        cWire = unique("C");
      if (
        !controlView ||
        !cResult.snapshot ||
        !cWire ||
        cWire.replyOk !== true ||
        cWire.status !== "started" ||
        !cWire.run ||
        cWire.replyRun !== cWire.run ||
        cWire.run !== cWire.key ||
        branches.filter(
          (b) =>
            b.replyRef === cWire.replyRef &&
            b.key === cWire.key &&
            b.session === session &&
            b.run === cWire.run &&
            !!b.ownerRef &&
            b.ownerRef !== cWire.replyRef &&
            (b.branch === "stage" || b.branch === "fresh-input"),
        ).length !== 1
      )
        throw new DriverIssue("Healthy input/ACK/read control unproven");
      const cKey = controlAnchor(cResult.snapshot, cWire, digests.C);
      bindReaderFile(s, cResult, armed);
      if (!cKey || controlView.entry !== cKey)
        throw new DriverIssue("Control view does not match fresh branch answer");
      const cu = writerTurn(session, "C", cWire, endpoints.C, digests.C.answer),
        at = performance.now();
      if (
        !observe(
          cap,
          "C-independent-answer-join",
          "controller",
          { clock: cap.nodeClock, lo: at, hi: at },
          {
            ...cu,
            viewRef: controlView.shotRef,
            actualEntry: cKey,
            readRef: cResult.snapshot.ref,
            tx: cResult.snapshot.tx,
            fileRef: cResult.readerFile!.evidence,
            mainFile: armed.mainFile,
            phasePrefix: phaseCuts.C?.ref,
          },
        )
      )
        throw new DriverIssue("Control observations not retained");
      writerReady = await active.readyAfterControl(cu);
      if (
        writerReady.answerEventId !== cKey ||
        writerReady.wireEntry !== publicAnswers.C?.wireEntry ||
        !writerReady.commandId ||
        !writerReady.placementRef
      )
        throw new DriverIssue("Decoded control append does not bind to mounted control entry");
      const pre = phys.start;
      if (
        !pre ||
        !samePeer(pre, pre, s) ||
        writerReady.attempt !== attempt ||
        writerReady.session !== session ||
        writerReady.mainFile !== armed.mainFile ||
        !writerReady.source ||
        !writerReady.generation ||
        !armed.fileInventoryRef ||
        unique("F") ||
        hold.observation().acceptance ||
        hold.observation().decision
      )
        throw new DriverIssue("missing fresh pre-selection target or receiver already occupied");
      const checkpoint = o.readLiveCheckpoint?.();
      if (!checkpoint || checkpoint.pins.trial !== attempt)
        throw new DriverIssue("missing current live checkpoint");
      const proposed = nominateStorage(checkpoint, o.eligibleObservations ?? []).nomination;
      const decision = continueAfterVerifiedC(
        proposed,
        {
          ready: checkpoint.pins.readySha256,
          report: checkpoint.pins.reportSha256,
          observation: checkpoint.pins.observationSha256,
          visibleEvent: controlView.entry,
          durableEvent: cKey,
          control: {
            attempt,
            revision: checkpoint.pins.revision,
            session,
            key: s.key,
            run: cWire.run,
            rpc: cWire.rpc,
            epoch: cWire.epoch,
            event: writerReady.answerEventId,
            command: writerReady.commandId,
            pid: s.pid,
            birth: writerReady.processBirth,
            source: writerReady.source,
            generation: writerReady.generation,
            mainFile: armed.mainFile,
            fsid: pre.fsid,
          },
        },
        (verified) => {
          nomination = verified;
          const authority = controller.prospective;
          if (!authority) return;
          const spendFor = selectReleasedStorage(
            authority,
            verified,
            {
              attempt,
              session,
              key: s.key,
              store: s.store,
              volume: pre.volume,
              fsid: pre.fsid,
              pid: s.pid,
              processBirth: writerReady.processBirth,
              bootProcess: pre.bootProcess,
              mount: pre.mount,
              mainFile: armed.mainFile,
              writer: writerReady.source,
              generation: writerReady.generation,
              inventory: armed.fileInventoryRef,
              call: s.call,
              nonce: s.nonce,
            },
            cap.nodeClock,
            performance.now(),
            (entry) => {
              choiceAudit = entry;
            },
          );
          return { authority, spendFor };
        },
      );
      nomination = decision.nomination;
      if (decision.decision === "INSPECTED_CLOSE")
        throw new DriverIssue("inspected close; no independent release owner");
      const { authority, spendFor } = decision.prepared;
      liveClick("F");
      stage = "fault-admission";
      if ((await box.inputValue()) !== "") throw new DriverIssue("Unsent input before F");
      faultSignal.throwIfAborted();
      await box.fill(markers.F.input, { timeout: remaining(times.fault) });
      await click("F");
      const acceptance = await notification(hold.accepted, faultSignal);
      if (
        !acceptance ||
        !unique("F") ||
        acceptance.invocationId !== attempt ||
        acceptance.actionNonce !== sel.nonce ||
        acceptance.destination !== sel.room ||
        acceptance.direction !== "outbound"
      )
        throw new DriverIssue("No unique selected creation");
      const held = rx.observeHold();
      epoch = held.epoch;
      if (
        !held.acceptanceRef ||
        held.epoch !== acceptance.epoch ||
        hold.observation().acceptance !== acceptance ||
        hold.observation().decision
      )
        throw new DriverIssue("No pending retained acceptance");
      active.signal.throwIfAborted();
      if (
        emission.lost ||
        emission.started !== 1 ||
        emission.finished !== 1 ||
        emission.refs.length !== 1
      )
        throw new DriverIssue("Missing or ambiguous actual model response emission");
      stage = "prospective-handoff";
      // Receiver observes its default 10s hold on this same fixture clock. Never extend it or use it as the POST deadline.
      const activationLimit = signalUntil(
        Math.min(times.fault, acceptance.observedAtMs + 10_000),
        faultSignal,
      );
      activationLimit.addEventListener("abort", onCancel, { once: true });
      let activated: Awaited<ReturnType<StorageDriverController["activateAndStop"]>>;
      try {
        activationLimit.throwIfAborted();
        const request = unique("F"),
          creation = acceptStamps.get(held.acceptanceRef),
          native = acceptNative.get(held.acceptanceRef);
        if (
          !request ||
          request.turn !== "F" ||
          acceptance.accountId !== "default" ||
          !creation ||
          creation.attempt !== attempt ||
          creation.origin !== "receiver" ||
          !native ||
          native.clock !== cap.nodeClock ||
          native.hi !== acceptance.observedAtMs ||
          hold.observation().acceptance !== acceptance ||
          hold.observation().decision ||
          controller !== o.controller ||
          authority !== controller.prospective
        )
          throw new DriverIssue("missing original request/receiver or changed admission owner");
        const handoff = spendFor(
          {
            receiverRef: held.acceptanceRef,
            receiverEpoch: acceptance.epoch,
            cursor: acceptance.cursor,
            message: acceptance.messageId,
            account: acceptance.accountId,
            room: acceptance.destination,
            rpc: request.rpc,
            requestKey: request.key,
            requestRef: request.ref,
            wireEpoch: request.epoch,
          },
          {
            clock: native.clock,
            attempt,
            ref: held.acceptanceRef,
            nativeHi: native.hi,
            observedAt: acceptance.observedAtMs,
            state: "original-pending",
          },
          performance.now(),
        );
        activationLimit.throwIfAborted();
        if (
          performance.now() >= handoff.claim.notAfter ||
          hold.observation().acceptance !== acceptance ||
          hold.observation().decision ||
          unique("F") !== request
        )
          throw new DriverIssue("spent choice expired or receiver no longer pending");
        stage = "activation";
        activationAttempted = true;
        submitted = handoff;
        activated = await controller.activateAndStop(
          handoff,
          s,
          acceptance,
          held.acceptanceRef,
          Object.freeze({ ...request }),
          activationLimit,
        );
      } finally {
        activationLimit.removeEventListener("abort", onCancel);
      }
      const stop = activated.stopFiller;
      phys.stopFiller = stop;
      phys.pressure = activated.pressure;
      traceBegin = structuredClone(activated.traceBegin);
      if (
        !traceBegin ||
        !inRun(traceBegin, attempt) ||
        traceBegin.clock !== stop.clock ||
        traceBegin.ref === stop.ref ||
        !(traceBegin.hi < stop.lo)
      )
        throw new DriverIssue("Trace not armed before release");
      activationLimit.throwIfAborted();
      if (!validActivation(s, acceptStamps.get(held.acceptanceRef), activated.pressure, stop))
        throw new DriverIssue("Not a bound stopped-with-pressure-retained receipt");
      active.signal.throwIfAborted();
      rx.observeHold();
      if (
        !hold.release(acceptance, {
          kind: "activation-stop-filler",
          invocationId: attempt,
          actionNonce: sel.nonce,
          ref: stop.ref,
        })
      )
        throw new DriverIssue("Original hold no longer releasable");
      const released = rx.observeHold();
      if (!released.releaseRef) throw new DriverIssue("Release decision unobserved");
      normalRelease = true;
      stage = "bounded-writer-window";
      // Drain a previously armed capture immediately; UI sampling is not its start clock.
      try {
        observationJoin = o.controller.observeReleased(
          s,
          released.releaseRef,
          times.fault,
          faultSignal,
        );
        void observationJoin.catch(() => {});
      } catch {
        missing.add("fault observer unavailable");
      }
      let drafted = false;
      if (!faultSignal.aborted && (await box.isEditable()) && (await box.inputValue()) === "") {
        await box.fill(markers.R.input, { timeout: remaining(times.fault) });
        drafted = true;
      }
      if (!faultSignal.aborted) await ui.sample("draft-under-pressure");
      try {
        if (observationJoin) {
          const candidate = await notification(observationJoin, faultSignal);
          remaining(times.fault);
          if (validLiveCut(traceBegin, stop, released.releaseRef, candidate))
            liveCut = structuredClone(candidate);
        }
      } catch {
        missing.add("fault observation incomplete");
      }
      // End of the controller's observational window. Never wait for the final ioLink, writer seal, or HTTP EOF here.
      // On an early incomplete observation, start normal relief NOW. Later data cannot move the cutoff back.
      if (!liveCut || faultSignal.aborted || reliefTask) {
        liveCut = undefined;
        missing.add("F live cut not observed before relief");
        limit.throwIfAborted();
        void beginRelief().catch(() => {
          void safety();
        });
      }
      active.signal.throwIfAborted();
      startWriterFinish(); // never await seal/consumer under pressure; capture whatever is available at the real cut
      // Neither the fault read nor the controller may wait for a future receipt. A later cut can consume the completed writer.
      try {
        if (!faultSignal.aborted && !reliefTask) {
          await ui.sample("F-view");
          await read("fault", faultSignal, times.fault);
        } else missing.add("F cut censored at fixed observation deadline");
      } catch {
        missing.add("missing F cut/read");
      }
      stage = "relief";
      limit.throwIfAborted();
      phys.relief = await beginRelief();
      if (
        phys.relief.ref === stop.ref ||
        phys.relief.returnedSample === stop.retainedSample ||
        phys.relief.returnedSample === activated.pressure.activeSample ||
        phys.relief.returnedSample === activated.pressure.preSample ||
        !(
          phys.relief.follows?.includes(stop.ref) ||
          (phys.relief.clock === stop.clock && stop.hi < phys.relief.lo)
        ) ||
        phys.relief.kind !== "capacity-restored" ||
        phys.relief.origin !== "controller" ||
        phys.relief.fsid !== s.fsid ||
        phys.relief.volume !== s.volume ||
        phys.relief.allocationSet !== stop.allocationSet ||
        !phys.relief.returnedSample ||
        phys.relief.attempt !== attempt ||
        !phys.relief.ref
      )
        throw new DriverIssue("Relief not established");
      await ui.sample("draft-after-relief");
      stage = "pre-return";
      const peer = await o.controller.identity(s, "before-return", limit);
      if (!samePeer(peer, phys.start, s) || peer.ref === phys.start?.ref)
        throw new DriverIssue("Recovery changed process, document or mount");
      const used = Object.values(cuts).filter((v): v is Read => !!v);
      const dbCut = await read("preReturn", limit, times.work);
      const recovery = reports().prepareMountedReturn(digests.R.input);
      const q = { ...dbCut, markerLookup: recovery.markerLookup };
      const r = requirePreReturn(q, s, cKey, cWire, digests.C, digests.R.input, used, phys.relief);
      const kept = await retainBeforeReturn(
        out,
        { snapshot: r, markerLookup: q.markerLookup! },
        cap,
        phys.relief.ref,
      );
      preSeal = kept.seal;
      cuts.preReturn = kept.retained.snapshot; // never a post-R read or a backend-owned mutable alias
      if (wire.some((x) => x.turn === "R"))
        throw new DriverIssue("R already on wire before its cut");
      stage = "return";
      const draft = await box.inputValue();
      if (drafted && draft !== markers.R.input)
        throw new DriverIssue("Prepared R draft no longer visible");
      if (!draft) await box.fill(markers.R.input, { timeout: remaining(times.work) });
      else if (draft !== markers.R.input) throw new DriverIssue("Would overwrite unrelated draft");
      await recovery.dispatch(kept.retained, async (raw) => {
        limit.throwIfAborted();
        if (wire.some((x) => x.turn === "R")) throw new DriverIssue("R sent before release");
        rawPreReturnSha256 = raw;
        rArmed = true;
        await click("R");
      });
      try {
        await answerCut("R", times.returnView);
      } catch {
        missing.add("R terminal/render not independently bound before cut");
      }
      if (!rLink || !unique("R") || wire.some((x) => x.turn !== "R" && x.key === unique("R")?.key))
        missing.add("R dispatch not uniquely bound to retained pre-R cut");
      phaseCut("R");
      await read("final", limit, times.work);
      const rt = writerTurn(session, "R", unique("R"), endpoints.R, digests.R.answer);
      if (!rLink || !writerFinish)
        throw new DriverIssue("No bound original return or finish invocation");
      await notification(writerFinish, limit); // no HTTP EOF or R-dependent writer/parent callback here
      writerClose = await active.closeAfterReturn(rt);
      closedWriter = writerClose.writerIO === "joined" && writerClose.listener === "detached";
      if (!closedWriter) throw new DriverIssue("Writer/phase detach not confirmed");
    } finally {
      await pane.dispose();
    }
    stage = "close-observations";
    afterRef = rx.sample("after");
    phys.end = await o.controller.identity(s, "end", limit);
    if (!samePeer(phys.end, phys.start, s) || phys.end.ref === phys.start?.ref)
      throw new DriverIssue("End continuity unproven");
    phys.close = o.close?.();
    // The R close sealed the answer stream, not the earlier F tool-result file. Read back
    // only while the admitted owner still holds the journal and before joining its I/O.
    // This must never postpone pressure relief or grant time out of the cleanup allowance.
    const bound = originalPlan();
    if (bound && closedWriter && !limit.aborted) {
      try {
        const chat = ui.project(bound).fields.chat;
        const candidate = await active.projectAfterClose(
          bound,
          { chat, reads: cuts },
          o.recordOwners,
          cap.calibrations,
        );
        limit.throwIfAborted();
        remaining(times.work);
        observedSends = chat;
        answerEvidence = candidate;
      } catch {
        missing.add("answer timing readback unavailable under work deadline");
      }
    }
    if (
      scope &&
      liveCut &&
      traceBegin &&
      phys.relief &&
      closedWriter &&
      handoff &&
      !limit.aborted
    ) {
      try {
        // The snapshot never delays relief or the original return turn. Retain by
        // value before controller cleanup; capture loss cannot erase R.
        remaining(times.work);
        traceRead = o.controller.retainedTrace(scope, liveCut.ref, phys.relief.ref, limit);
        void traceRead.catch(() => {});
        const raw = structuredClone(await notification(traceRead, limit));
        await notification(handoff, limit);
        limit.throwIfAborted();
        remaining(times.work);
        if (parentAttached && sameTraceCut(traceBegin, liveCut, phys.relief, raw)) frozen = raw;
      } catch {
        missing.add("post-relief capture unavailable under work deadline");
      }
    }
    stage = "observed";
  } catch (cause) {
    missing.add(
      stage +
        ": " +
        (cause instanceof DriverIssue || cause instanceof AdmissionGap
          ? cause.message
          : "fixture/owner observation incomplete"),
    );
  } finally {
    faultSignal.removeEventListener("abort", onFaultCutoff);
    limit.removeEventListener("abort", onCancel);
    observeFAdmission = undefined;
    const restoring = safety(); // start immediately, independent of link/FD/HTTP teardown
    if (link) {
      link.signal.removeEventListener("abort", onCancel);
      if (!closedWriter) link.cancel();
      await clean("Gateway writer join", async () => {
        writerJoin = await link!.join();
        if (
          !closedWriter ||
          writerJoin.parentIO !== "joined" ||
          writerJoin.childIO !== "joined" ||
          writerJoin.link !== "closed"
        )
          throw new DriverIssue("Link cleanup not fully confirmed");
      });
      await clean("writer phase capture", async () => {
        phaseCut("end");
      });
    }
    await restoring;
    if (lab?.storageReply)
      await clean("receiver pending hold", async () => {
        if (!lab!.storageReply!.observation().decision) lab!.storageReply!.abort();
      });
    if (ui) await clean("pane detach", () => ui.detach());
    // The caller gives this driver its dedicated disposable page, never a shared Team page.
    await clean("page close", () => o.page.close());
    await clean("Gateway stop", async () => {
      const stopped = await owner.stop();
      if (stopped.errors.length || (gatewayStarted && stopped.process !== "confirmed-stopped"))
        throw new DriverIssue("Unconfirmed stop");
    });
    if (model) await clean("model stop", () => model.close());
    if (lab) await clean("lab stop", () => lab.stop());
    if (handoff) await clean("writer consumer join", () => notification(handoff!, cleanupLimit));
    if (traceRead)
      await clean("retained trace settlement", () =>
        notification(
          traceRead!.then(
            () => {},
            () => {},
          ),
          cleanupLimit,
        ),
      );
    if (observationJoin)
      await clean("writer-window observer settlement", () =>
        notification(
          observationJoin!.then(
            () => {},
            () => {},
          ),
          cleanupLimit,
        ),
      );
  }

  const plan = originalPlan();
  function evidence<T>(what: string, fn: () => T): T | undefined {
    try {
      return fn();
    } catch {
      missing.add(what + " evidence unavailable");
    }
  }
  // Recheck the prefix after detach. Never score on the earlier sample alone.
  const closedPaths = evidence("closed phase join", () => {
    const end = phaseCuts.end,
      c = phaseCuts.C,
      boot = phys.start?.bootProcess;
    const raw = plan && ui?.project(plan);
    const phases = phaseInput(end, true);
    if (
      !plan ||
      !boot ||
      !raw ||
      !phases ||
      !end ||
      !closedWriter ||
      !c ||
      JSON.stringify(end.rows.observations.slice(0, c.rows.observations.length)) !==
        JSON.stringify(c.rows.observations)
    )
      return;
    const result = storageAdmissionBranches(plan, boot, raw, phases, end.ref);
    const first = branches[0];
    if (
      !first ||
      !result.some(
        (r) => r.key === first.key && r.replyRef === first.replyRef && r.branch === first.branch,
      )
    )
      return;
    return result;
  });
  if (!closedPaths) missing.add("C admission prefix not corroborated at close");
  // Corroboration belongs only to the closed view projection, never to admission.
  // Preserve the actual DOM time and a missing wire ID. A later read is not a commit timestamp.
  const browser = evidence(
    "mounted projection",
    () => plan && ui?.project(plan, closedPaths ?? [], { publicAnswers, cuts }),
  );
  const recordReport = records?.report();
  if (recordReport) {
    const { toolReturn, append, decodedAppend } = recordReport.window;
    if (parentAttached && writerFinishedRef)
      Object.assign(backend, { toolReturn, append, decodedAppend });
    if (
      !rawPreReturnSha256 ||
      recordReport.dispatchEntry?.preReturnSha256 !== rawPreReturnSha256 ||
      recordReport.history?.kind !== "observations" ||
      !recordReport.history.freshRpcReferencesBeforeRead ||
      !recordReport.history.controlPrefixAfterReturn ||
      !recordReport.history.controlPrefixAtFault
    )
      missing.add("Return/control lineage not confirmed by retained reads");
  }
  const noResetRef = evidence("receiver continuity", () => o.noResetRef?.()),
    postScope = evidence("HTTP scope", () => scope && o.postScope?.(scope));
  const coverage =
    epoch && beforeRef && afterRef && noResetRef
      ? { attempt, epoch, beforeRef, afterRef, noResetRef }
      : undefined;
  const receiver = evidence(
    "receiver projection",
    () =>
      rx &&
      (postScope
        ? rx.projectOriginal(http, postScope, coverage)
        : rx.project(undefined, undefined, coverage)),
  );
  const window: StorageWindow = {
    ...phys,
    ...backend,
    ...browser?.fields,
    ...receiver?.fields,
    chat: browser?.fields.chat ?? {},
    reads: cuts,
    attempts: evidence("admission counts", () => o.attempts?.()),
  };
  const joined =
    closedWriter &&
    writerJoin?.parentIO === "joined" &&
    writerJoin.childIO === "joined" &&
    writerJoin.link === "closed";
  // Source records are already sealed; no controller access in scoring.
  delete window.allocation;
  delete window.error;
  delete window.ioLink;
  delete window.rollback;
  const physical = evidence("synchronous writer I/O", () => {
    if (!parentAttached || !writerFinishedRef || !recordReport) return undefined;
    if (plan && joined && traceBegin && liveCut && frozen)
      return bindPhysicalCut(plan, window, recordReport, traceBegin, liveCut, frozen);
    // A completed original F file may exist even if the physical window or R
    // was missed. Report only its writer-side observation, never a physical
    // rollback or a qualified recovery. Never synthesize a request key.
    const f = unique("F");
    if (!f?.key || (f.run !== undefined && f.run !== f.key)) return undefined;
    const h = bridgeFStorageIo(
      { attempt, session, store: o.plan.store, call, turns: { F: { run: f.key } } },
      recordReport,
    );
    return {
      sources: h.sources,
      settlement: h.settlement,
      omitted: "omitted" in h ? h.omitted : "missing-complete-physical-window",
    };
  });
  if (!physical || physical.omitted)
    missing.add(physical?.omitted ?? "physical operation not established");
  const timing =
    plan && joined && observedSends && answerEvidence
      ? bindAnswerTiming(plan, window, observedSends, answerEvidence, wire)
      : undefined;
  // A missing F assistant answer is normal on the selected error path. Keep all omissions
  // for diagnosis, but require F timing only when a final answer was actually claimed.
  delete window.commits;
  if (timing) {
    window.commits = timing.commits;
    for (const issue of timing.missing) missing.add(issue);
  } else missing.add("no closed answer timing feed");
  const review = plan ? reviewStorageWindow(plan, window) : undefined;
  if (!plan) missing.add("not all three original unique wire request keys are bound");
  if (!receiver?.fields.busAck)
    missing.add("original client ACK unqualified; creation remains independent");
  if (!rLink) missing.add("no bound pre-R dispatch");
  if (!parentAttached || !writerFinishedRef || !closedWriter || !writerJoin)
    missing.add("writer or records handoff incomplete");
  if (
    emission.started !== 1 ||
    emission.finished !== 1 ||
    emission.refs.length !== 1 ||
    emission.lost
  )
    missing.add("model emission unqualified");
  if (!phaseCuts.end?.rows.closed || phaseCuts.end.rows.overflow)
    missing.add("phase listener closure incomplete");
  for (const e of cleanupProblems) missing.add("cleanup: " + e);
  // Being observed is not a pass. Keep the raw oracle and capture gaps; don't promote a partial trace.
  const unresolved = [
    ...missing,
    ...(receiver?.missing ?? []),
    ...(browser?.missing ?? []).filter(
      (reason) => !(reason.startsWith("attempts.queueAtRelief/queueAtClose:") && window.attempts),
    ),
  ];
  return {
    prospective: submitted
      ? { decision: "HANDED_OFF", admittedMenu: [submitted.claim.step.id], handoff: submitted }
      : { decision: "INSPECTED_CLOSE", admittedMenu: [], nomination, choiceAudit },
    captureState:
      stage === "observed" && !cleanupFailed && !unresolved.length
        ? ("acquired" as const)
        : ("incomplete" as const),
    stage,
    plan,
    window,
    review,
    wire,
    recordReport,
    phaseProofs,
    rawPreReturnSha256,
    io: { traceBegin, liveCut, manifestRef: frozen?.manifestRef, physical },
    writer: {
      ready: writerReady,
      emission,
      finishRef: writerFinishedRef,
      parentAttached,
      close: writerClose,
      join: writerJoin,
      phaseCuts,
      publicAnswers,
      answerEvidence,
    },
    preReturnRef: preSeal?.ref,
    rDispatchRef: rLink?.ref,
    missing: [...new Set(unresolved)],
    browserGaps: browser?.missing,
    receiverGaps: receiver?.missing,
    cleanupFailed,
  };
}
