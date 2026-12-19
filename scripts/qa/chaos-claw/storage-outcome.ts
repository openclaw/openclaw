import { createHash } from "node:crypto";

// SR-UI-01: normalized, independently acquired observations; never a launch/admission API.
type Origin = "controller" | "allocator" | "writer" | "reader" | "wire" | "dom" | "receiver";
export type Stamp = {
  // Stable raw artifact digest + record locator, with a calibrated uncertainty interval.
  ref: string;
  origin: Origin;
  attempt: string;
  clock: string;
  lo: number;
  hi: number;
  // Only an observed happens-before edge from the referenced operation's END to this one's START.
  follows?: readonly string[];
};
type Seen<T> = Stamp & T;
type Turn = "C" | "F" | "R";
type Expected = { run: string; requestKey: string; input: string; answer: string };
export type StoragePlan = {
  attempt: string;
  session: string;
  store: string;
  volume: string;
  branch: string;
  anchor: string;
  turns: Record<Turn, Expected>;
  // From independent, prequalified capture bindings; never from the failing event or result row.
  fsid: string;
  kernelBuild: string;
  traceFormatHash: string;
  abi: "v6.12-space-info-flags";
  dataDemandBytes?: number;
  call: string;
  account: string;
  room: string;
  nonce: string;
};
type Peer = {
  fsid: string;
  volume: string;
  mount: string;
  bootProcess: string;
  store: string;
  document: string;
  session: string;
  writable: boolean;
};
type Frame = { session: string; run: string };
type Ack = Frame & {
  rawStatus: string;
  rpc: string;
  requestKey: string;
  branch: "stage" | "fresh-input" | "other";
};
type Chat = {
  click?: Seen<{ session: string; input: string; submits: number }>;
  send?: Seen<Frame & { rpc: string; requestKey: string; input: string }>;
  ack?: Seen<Ack>;
  terminal?: Seen<
    Frame & { state: "final" | "settled-no-answer" | "aborted" | "error"; answer?: string }
  >;
  view?: Seen<
    Frame & {
      state:
        | "final"
        | "preview"
        | "error"
        | "uncertain"
        | "not-executed"
        | "safe-to-repeat"
        | "cancelled";
      answer?: string;
    }
  >;
};
type Row = {
  requestKey?: string;
  call?: string;
  receiverId?: string;
  key: string;
  run: string;
  digest: string;
  kind:
    | "pending"
    | "consumed"
    | "input"
    | "assistant"
    | "tool-result"
    | "terminal-success"
    | "failure"
    | "cancel";
};
type Snapshot = Seen<{
  tx: string;
  store: string;
  session: string;
  branch: string;
  activeBranch: boolean;
  complete: boolean;
  // Stable entry IDs from this branch, including its ancestry; rows are the keyed query result.
  lineage: readonly string[];
  rows: readonly Row[];
  // Selectors actually covered in this new physical session snapshot, even for a zero-row result.
  userEventIds: readonly string[];
  resultEventId?: string;
  // Same fresh WAL-aware transaction: exact (session,E) lookup, then decode at (session,identitySeq).
  resultRead?: { tx: string; lookupSession: string; lookupRef: string; walAware: true } & (
    | { kind: "absent" }
    | {
        kind: "decoded-message";
        identityEventId: string;
        identitySeq: number;
        eventSeq: number;
        fetchSession: string;
        decodedEventId: string;
        eventRef: string;
        activeSession: string;
        activeSeq: number | null;
      }
  );
}>;
type Message = { id: string; account: string; room: string; nonce: string };
type Bus = Seen<{ epoch: string; cursor: number; complete: boolean; messages: readonly Message[] }>;
type ActorCommand = Frame & { store: string; method: string; commandId: string; eventId: string };
type SerializedResult = {
  source: string;
  call: string;
  receiverId: string;
  toolReturnRef: string;
  returnDigest: string;
  appendDigest: string;
  wireSha256: string;
};
type Write = ActorCommand & { fsid: string; volume: string; io: string };
export type StorageWindow = {
  start?: Seen<Peer>;
  end?: Seen<Peer>;
  // Btrfs pool attribution must come from a qualified allocator capture, not SQLite's errno.
  pressure?: Seen<{
    fsid: string;
    preSample: string;
    activeSample: string;
    volume: string;
    layout: "separate" | "mixed";
    metadata: string;
    data: string;
    reserve: string;
    unallocated: string;
  }>;
  allocation?: Seen<{
    volume: string;
    fsid: string;
    io: string;
    kernelBuild: string;
    traceFormatHash: string;
    tracepoint: string;
    type: string;
    val: number;
    dataGrant?: Seen<{
      iterationRef: string;
      allocationRef: string;
      io: string;
      bytes: number;
    }>;
  }>;
  error?: Seen<Write & { code: string }>;
  // Off-volume controller join. Neither the guest nor the tracepoint supplies an intrinsic I/O UUID.
  ioLink?: Seen<{
    allocationRef: string;
    errorRef: string;
    appendRef: string;
    writerTaskBirth: string;
    databaseFileIncarnation: string;
    transactionRef: string;
    failedFileOpRef: string;
    errno: number;
    route: "synchronous-task" | "deferred-request";
    kernelRequestRef?: string;
  }>;
  stopFiller?: Seen<{
    kind: "activation-stop-filler" | "safety";
    volume: string;
    fsid: string;
    acceptanceRef: string;
    pressureRef: string;
    state: "stopped" | "requested";
    allocationSet: string;
    allocations: "retained" | "released" | "unknown";
    retainedSample: string;
  }>;
  release?: Seen<{
    kind: "released" | "unqualified";
    activationRef?: string;
    acceptanceRef: string;
    reason?: "aborted" | "deadline" | "teardown" | "reset" | "duplicate";
  }>;
  busAck?: Seen<{
    acceptanceRef: string;
    releaseRef: string;
    exchange: string;
    status: number;
    messageId: string;
    messageDigest: string;
  }>;
  relief?: Seen<{
    kind: "capacity-restored";
    volume: string;
    fsid: string;
    allocationSet: string;
    returnedSample: string;
  }>;
  close?: Seen<{ complete: boolean; intervened: boolean; fsAborted: boolean; episodes: number }>;
  chat: Partial<Record<Turn, Chat>>;
  reads: Partial<Record<"baseline" | "control" | "fault" | "preReturn" | "final", Snapshot>>;
  // Earlier observations are retained as well as the endpoint view/frame in chat.
  priorViews?: Partial<Record<Turn, NonNullable<Chat["view"]>[]>>;
  priorFrames?: Partial<Record<Turn, NonNullable<Chat["terminal"]>[]>>;
  accepted?: Seen<
    Message & {
      epoch: string;
      cursor: number;
      direction: "outbound";
      exchange: string;
      messageDigest: string;
    }
  >;
  busBefore?: Bus;
  busAfter?: Bus;
  rollback?: Seen<Write>;
  toolReturn?: Seen<
    Frame & {
      source: string;
      occurrenceRef: string;
      call: string;
      receiverId?: string;
      digest: string;
      storageForm: "already-bound" | "add-run-id" | "unsupported";
      expectedAppendDigest?: string;
    }
  >;
  append?: Seen<ActorCommand & SerializedResult>;
  // Raw 'decoded' receipt. No opened-DB claim is made at decode (native grant is separate).
  decodedAppend?: Seen<Frame & { commandId: string; eventId: string } & SerializedResult>;
  abortReply?: Seen<Frame & { aborted: boolean }>;
  // Actual linearization witness if observable; a later positive read is NOT that witness.
  commits?: Partial<Record<Turn, Seen<Frame & { store: string; key: string }>>>;
  emptyView?: Seen<{
    session: string;
    authoritative: boolean;
    complete: boolean;
    visibleEntries: number;
  }>;
  draft?: Seen<{ document: string; revision: string; input: string }>;
  afterDraft?: Seen<{
    document: string;
    revision: string;
    input: string;
    retainedInput?: string;
    editedOrSubmitted: boolean;
  }>;
  composerDisabled?: Seen<{ document: string; disabled: boolean }>;
  attempts?: Seen<{
    session: string;
    byKey: Readonly<Record<string, number>>;
    queueAtRelief: number;
    queueAtClose: number;
  }>;
};
type Flag = "supported" | "violation" | "unknown";
type Finding = { check: string; flag: Flag; refs: string[] };

const sha = (v: unknown): v is string =>
  typeof v === "string" && v.length === 64 && /^[a-f0-9]{64}$/u.test(v);

// Input is the exact verified producer slot JSON, not a projection, live mutable message, or JSONL newline.
export function bindToolReturn(
  stamp: Stamp,
  slot: number,
  slotJson: string,
): StorageWindow["toolReturn"] {
  // Bounds from the pinned SR01 slot format (128 slots of at most 2048 UTF-8 bytes).
  if (
    stamp.origin !== "writer" ||
    !stamp.ref ||
    !stamp.attempt ||
    !Number.isInteger(slot) ||
    slot < 0 ||
    slot >= 128 ||
    Buffer.byteLength(slotJson, "utf8") > 2048 ||
    !slotJson.startsWith("{") ||
    !slotJson.endsWith("}")
  )
    return;
  let value: unknown;
  try {
    value = JSON.parse(slotJson);
  } catch {
    return;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const r = value as Record<string, unknown>;
  const text = (x: unknown): x is string => typeof x === "string" && x.length > 0;
  const form = r.storageForm,
    expected = r.expectedAppendDigest;
  if (
    r.kind !== "tool-return" ||
    r.attempt !== stamp.attempt ||
    r.seq !== slot ||
    !text(r.source) ||
    !text(r.session) ||
    !text(r.run) ||
    !text(r.call) ||
    !text(r.receiver) ||
    !sha(r.digest) ||
    (form !== "already-bound" && form !== "add-run-id" && form !== "unsupported") ||
    (form === "unsupported" ? expected !== undefined : !sha(expected))
  )
    return;
  return {
    ...stamp,
    source: r.source,
    session: r.session,
    run: r.run,
    call: r.call,
    receiverId: r.receiver,
    digest: r.digest,
    storageForm: form,
    ...(sha(expected) ? { expectedAppendDigest: expected } : {}),
    occurrenceRef:
      "sha256:" + createHash("sha256").update(slotJson, "utf8").digest("hex") + ":" + slot,
  };
}

export function reviewStorageWindow(plan: StoragePlan, w: StorageWindow) {
  const findings: Finding[] = [];
  const valid = <T extends Stamp>(s: T | undefined, origin: Origin): s is T =>
    !!s &&
    s.origin === origin &&
    s.attempt === plan.attempt &&
    !!s.ref &&
    !!s.clock &&
    Number.isFinite(s.lo) &&
    Number.isFinite(s.hi) &&
    s.lo <= s.hi;
  const before = (a?: Stamp, b?: Stamp) =>
    !!a &&
    !!b &&
    a.ref !== b.ref &&
    ((a.clock === b.clock && a.hi < b.lo) ||
      (b.follows?.includes(a.ref) === true && !(a.clock === b.clock && b.hi < a.lo)));
  // Adjacent edges need a direct receipt or disjoint clock bounds. Reject contrary evidence
  // anywhere in the selected chain rather than linking inconsistent observations across clocks.
  const ordered = (...events: (Stamp | undefined)[]) => {
    const seq = events.filter((e): e is Stamp => !!e);
    return (
      seq.length === events.length &&
      new Set(seq.map((e) => e.ref)).size === seq.length &&
      seq.every(
        (e, i) =>
          (!i || before(seq[i - 1], e)) &&
          seq
            .slice(0, i)
            .every(
              (prior) =>
                !prior.follows?.includes(e.ref) && !(prior.clock === e.clock && e.hi < prior.lo),
            ),
      )
    );
  };
  const record = (check: string, flag: Flag, ...events: (Stamp | undefined)[]) => {
    findings.push({ check, flag, refs: events.flatMap((e) => (e ? [e.ref] : [])) });
    return flag === "supported";
  };
  const gate = (name: string, condition: unknown, ...events: (Stamp | undefined)[]) =>
    record(name, condition ? "supported" : "unknown", ...events);
  const reads = Object.values(w.reads).filter((s): s is Snapshot => !!s);
  const usable = (r?: Snapshot): r is Snapshot =>
    valid(r, "reader") &&
    r.store === plan.store &&
    r.session === plan.session &&
    r.branch === plan.branch &&
    r.complete &&
    r.activeBranch &&
    !!r.tx &&
    reads.filter((s) => s.tx === r.tx || s.ref === r.ref).length === 1;
  const rows = (r: Snapshot, t: Turn, kind: Row["kind"]) =>
    r.rows.filter((x) => x.run === plan.turns[t].run && x.kind === kind);
  const userKey = (t: Turn) => plan.turns[t].requestKey + ":user";
  const coversInput = (r: Snapshot, t: Turn) => r.userEventIds.includes(userKey(t));
  const transcriptInput = (r: Snapshot, t: Turn) => {
    const hits = r.rows.filter((x) => x.key === userKey(t));
    return (
      coversInput(r, t) &&
      hits.length === 1 &&
      hits[0].kind === "input" &&
      hits[0].run === plan.turns[t].run &&
      hits[0].digest === plan.turns[t].input &&
      r.lineage.includes(userKey(t))
    );
  };
  const custody = (r: Snapshot, t: Turn) =>
    transcriptInput(r, t) ||
    (w.chat[t]?.ack?.branch === "stage" &&
      r.rows.some(
        (x) =>
          x.run === plan.turns[t].run &&
          (x.kind === "pending" || x.kind === "consumed") &&
          !!x.key &&
          x.requestKey === plan.turns[t].requestKey &&
          x.digest === plan.turns[t].input,
      ));
  const answer = (r: Snapshot, t: Turn) => {
    const matches = rows(r, t, "assistant");
    return (
      matches.length === 1 &&
      !!matches[0].key &&
      matches[0].digest === plan.turns[t].answer &&
      r.lineage.includes(matches[0].key)
    );
  };
  const absent = (r: Snapshot, t: Turn) => !r.rows.some((x) => x.run === plan.turns[t].run);
  const scoped = (s: (Stamp & Frame) | undefined, t: Turn, origin: Origin) =>
    valid(s, origin) && s.session === plan.session && s.run === plan.turns[t].run;
  const sent = (t: Turn) => {
    const { click, send } = w.chat[t] ?? {};
    return (
      valid(click, "dom") &&
      click.session === plan.session &&
      click.submits === 1 &&
      click.input === plan.turns[t].input &&
      send?.input === click.input &&
      !!send?.rpc &&
      send.requestKey === plan.turns[t].requestKey &&
      scoped(send, t, "wire") &&
      before(click, send)
    );
  };
  const admitted = (t: Turn) => {
    const { send, ack } = w.chat[t] ?? {};
    return (
      sent(t) &&
      scoped(ack, t, "wire") &&
      ack?.rawStatus === "started" &&
      (ack.branch === "stage" || ack.branch === "fresh-input") &&
      ack.requestKey === send?.requestKey &&
      ack.rpc === send?.rpc &&
      before(send, ack)
    );
  };
  const { baseline, control, fault, preReturn, final } = w.reads;
  const closed =
    valid(w.close, "controller") &&
    w.close.complete &&
    !w.close.intervened &&
    !w.close.fsAborted &&
    w.close.episodes === 1;
  const continuity =
    valid(w.start, "controller") &&
    valid(w.end, "controller") &&
    w.start.fsid === plan.fsid &&
    w.start.store === plan.store &&
    w.start.volume === plan.volume &&
    w.start.session === plan.session &&
    w.start.writable &&
    w.end.writable &&
    before(w.start, w.end) &&
    (["bootProcess", "mount", "document", "volume", "fsid", "store", "session"] as const).every(
      (k) => !!w.start?.[k] && w.start[k] === w.end?.[k],
    );
  const scope = gate(
    "scope",
    continuity &&
      closed &&
      before(w.end, w.close) &&
      [
        plan.attempt,
        plan.anchor,
        plan.branch,
        plan.store,
        plan.session,
        plan.volume,
        plan.fsid,
        plan.kernelBuild,
        plan.traceFormatHash,
        plan.call,
        plan.room,
        plan.nonce,
        plan.account,
        ...Object.values(plan.turns).flatMap((x) => [x.run, x.requestKey, x.input, x.answer]),
      ].every(Boolean) &&
      new Set(Object.values(plan.turns).map((x) => x.run)).size === 3 &&
      new Set(Object.values(plan.turns).map((x) => x.input)).size === 3,
    w.start,
    w.end,
    w.close,
  );
  const normal = (t: "C" | "R", r?: Snapshot) => {
    const { ack, terminal, view } = w.chat[t] ?? {};
    return (
      admitted(t) &&
      scoped(terminal, t, "wire") &&
      terminal?.state === "final" &&
      terminal.answer === plan.turns[t].answer &&
      scoped(view, t, "dom") &&
      view?.state === "final" &&
      view.answer === terminal.answer &&
      before(ack, terminal) &&
      before(terminal, view) &&
      usable(r) &&
      before(view, r) &&
      transcriptInput(r, t) &&
      answer(r, t) &&
      r.lineage.includes(plan.anchor) &&
      rows(r, t, "terminal-success").length === 1
    );
  };
  const healthy = gate(
    "healthy-control",
    usable(baseline) &&
      before(w.start, baseline) &&
      baseline.lineage.includes(plan.anchor) &&
      (["C", "F", "R"] as const).every((t) => absent(baseline, t)) &&
      before(baseline, w.chat.C?.click) &&
      normal("C", control),
    baseline,
    control,
    w.chat.C?.view,
  );
  const append = w.append;
  const boundCommand =
    valid(append, "writer") &&
    scoped(append, "F", "writer") &&
    append.store === plan.store &&
    append.method === "session.actor.appendToolResult" &&
    /^[A-Za-z0-9_-]{1,64}(?:\|[A-Za-z0-9_-]{1,64})?$/u.test(plan.call) &&
    plan.call.trim() === plan.call &&
    !!append.commandId &&
    !!append.eventId &&
    append.call === plan.call;
  const matchesWrite = (v?: Write) =>
    !!v &&
    !!append &&
    boundCommand &&
    v.volume === plan.volume &&
    v.fsid === plan.fsid &&
    v.store === append.store &&
    v.session === append.session &&
    v.run === append.run &&
    v.method === append.method &&
    v.commandId === append.commandId &&
    v.eventId === append.eventId &&
    !!v.io;
  const {
    pressure,
    allocation,
    error,
    accepted,
    stopFiller,
    release,
    busAck,
    relief,
    rollback,
    ioLink,
  } = w;
  const receiverMatch = (m: Message) =>
    m.account === plan.account && m.room === plan.room && m.nonce === plan.nonce;
  const effect =
    valid(accepted, "receiver") &&
    accepted.direction === "outbound" &&
    receiverMatch(accepted) &&
    !!accepted.id &&
    !!accepted.epoch &&
    Number.isSafeInteger(accepted.cursor) &&
    accepted.cursor >= 0;
  const qualifiedPressure =
    valid(pressure, "allocator") &&
    pressure.layout === "separate" &&
    pressure.volume === plan.volume &&
    pressure.fsid === plan.fsid &&
    !!pressure.metadata &&
    !!pressure.data &&
    !!pressure.reserve &&
    !!pressure.unallocated &&
    !!pressure.preSample &&
    !!pressure.activeSample &&
    pressure.preSample !== pressure.activeSample &&
    before(control, pressure);
  const stopped =
    qualifiedPressure &&
    effect &&
    valid(stopFiller, "controller") &&
    stopFiller.kind === "activation-stop-filler" &&
    stopFiller.state === "stopped" &&
    stopFiller.volume === plan.volume &&
    stopFiller.fsid === plan.fsid &&
    !!stopFiller.allocationSet &&
    stopFiller.allocations === "retained" &&
    !!stopFiller.retainedSample &&
    stopFiller.retainedSample !== pressure.preSample &&
    stopFiller.acceptanceRef === accepted.ref &&
    stopFiller.pressureRef === pressure.ref &&
    before(pressure, stopFiller) &&
    before(accepted, stopFiller);
  const released =
    stopped &&
    valid(release, "receiver") &&
    release.kind === "released" &&
    !release.reason &&
    release.activationRef === stopFiller.ref &&
    release.acceptanceRef === accepted.ref;
  const acknowledged =
    released &&
    valid(busAck, "wire") &&
    busAck.status === 200 &&
    !!accepted.exchange &&
    busAck.exchange === accepted.exchange &&
    busAck.releaseRef === release.ref &&
    busAck.acceptanceRef === accepted.ref &&
    busAck.messageId === accepted.id &&
    /^[a-f0-9]{64}$/u.test(accepted.messageDigest) &&
    busAck.messageDigest === accepted.messageDigest &&
    ordered(accepted, stopFiller, release, busAck);
  gate(
    "activation-and-unchanged-ack",
    acknowledged,
    pressure,
    accepted,
    stopFiller,
    release,
    busAck,
  );

  const result = w.toolReturn;
  const boundResult =
    valid(result, "writer") &&
    scoped(result, "F", "writer") &&
    !!result.digest &&
    result.call === plan.call &&
    effect &&
    result.receiverId === accepted.id &&
    (before(accepted, result) ||
      (acknowledged && ordered(accepted, stopFiller, release, busAck, result)));
  const decoded = w.decodedAppend;
  const permitted =
    boundResult &&
    sha(result.digest) &&
    sha(result.expectedAppendDigest) &&
    ((result.storageForm === "already-bound" && result.expectedAppendDigest === result.digest) ||
      (result.storageForm === "add-run-id" && result.expectedAppendDigest !== result.digest));
  const occurrence =
    permitted &&
    boundCommand &&
    !!result.source &&
    append.source === result.source &&
    /^sha256:[a-f0-9]{64}:(?:0|[1-9][0-9]*)$/u.test(result.occurrenceRef) &&
    append.toolReturnRef === result.occurrenceRef &&
    append.returnDigest === result.digest &&
    append.receiverId === result.receiverId &&
    !Object.values(plan.turns).some((t) => t.requestKey + ":user" === append.eventId);
  const measured =
    occurrence &&
    !!result &&
    !!append &&
    valid(decoded, "writer") &&
    !!decoded.source &&
    decoded.source !== append.source &&
    decoded.session === append.session &&
    decoded.run === append.run &&
    decoded.call === append.call &&
    decoded.receiverId === append.receiverId &&
    decoded.toolReturnRef === append.toolReturnRef &&
    decoded.commandId === append.commandId &&
    decoded.eventId === append.eventId &&
    decoded.returnDigest === result.digest &&
    sha(append.appendDigest) &&
    decoded.appendDigest === append.appendDigest &&
    sha(append.wireSha256) &&
    decoded.wireSha256 === append.wireSha256 &&
    ordered(result, append, decoded);
  const joined =
    !!append && !!result && measured && append.appendDigest === result.expectedAppendDigest;
  record(
    "guarded-append",
    !measured ? "unknown" : joined ? "supported" : "violation",
    result,
    append,
    decoded,
  );
  const sameIO =
    valid(ioLink, "controller") &&
    valid(error, "writer") &&
    matchesWrite(error) &&
    valid(allocation, "allocator") &&
    allocation.io === ioLink.ref &&
    error.io === ioLink.ref &&
    ioLink.allocationRef === allocation.ref &&
    ioLink.errorRef === error.ref &&
    ioLink.appendRef === append?.ref &&
    ioLink.errno === 28 &&
    !!ioLink.writerTaskBirth &&
    !!ioLink.databaseFileIncarnation &&
    !!ioLink.transactionRef &&
    !!ioLink.failedFileOpRef &&
    (ioLink.route === "synchronous-task" ||
      (ioLink.route === "deferred-request" && !!ioLink.kernelRequestRef));
  const physical = gate(
    "physical-window",
    stopped &&
      sameIO &&
      ["ENOSPC", "SQLITE_FULL"].includes(error.code) &&
      plan.abi === "v6.12-space-info-flags" &&
      allocation.kernelBuild === plan.kernelBuild &&
      allocation.traceFormatHash === plan.traceFormatHash &&
      allocation.tracepoint === "btrfs_space_reservation" &&
      allocation.type === "space_info:enospc" &&
      Number.isSafeInteger(allocation.val) &&
      allocation.val >= 0 &&
      (allocation.val & 7) === 4 &&
      allocation.fsid === plan.fsid &&
      allocation.volume === error.volume &&
      valid(relief, "controller") &&
      relief.kind === "capacity-restored" &&
      relief.volume === plan.volume &&
      relief.fsid === plan.fsid &&
      !!relief.returnedSample &&
      relief.allocationSet === stopFiller.allocationSet &&
      ![pressure.preSample, pressure.activeSample, stopFiller.retainedSample].includes(
        relief.returnedSample,
      ) &&
      (before(stopFiller, allocation) ||
        ordered(stopFiller, release, busAck, result, append, allocation)) &&
      ordered(append, allocation, error, relief),
    pressure,
    stopFiller,
    append,
    allocation,
    ioLink,
    error,
    relief,
  );
  const window = gate(
    "post-effect-write",
    acknowledged &&
      joined &&
      admitted("F") &&
      before(control, w.chat.F?.click) &&
      matchesWrite(error) &&
      ordered(
        w.chat.F?.ack,
        accepted,
        stopFiller,
        release,
        busAck,
        result,
        append,
        decoded,
        allocation,
        error,
        relief,
      ) &&
      ordered(
        pressure,
        stopFiller,
        release,
        busAck,
        result,
        append,
        decoded,
        allocation,
        error,
        relief,
      ),
    w.chat.F?.ack,
    accepted,
    stopFiller,
    release,
    busAck,
    result,
    append,
    decoded,
    allocation,
    error,
    relief,
  );
  const { busBefore: b0, busAfter: b1 } = w;
  const busValid = (b?: Bus): b is Bus =>
    valid(b, "receiver") &&
    !!b.epoch &&
    b.complete &&
    Number.isSafeInteger(b.cursor) &&
    b.cursor >= 0;
  const countable =
    busValid(b0) &&
    busValid(b1) &&
    b0.epoch === b1.epoch &&
    b1.cursor >= b0.cursor &&
    !b0.messages.some(receiverMatch) &&
    before(b0, w.chat.C?.click) &&
    before(b0, b1) &&
    before(b1, w.close);
  const ids = countable ? new Set(b1.messages.filter(receiverMatch).map((m) => m.id)) : undefined;
  record(
    "receiver-count",
    ids?.has("") || !ids
      ? "unknown"
      : ids.size > 1
        ? "violation"
        : ids.size === 1 &&
            effect &&
            accepted.epoch === b1?.epoch &&
            b0 &&
            b1 &&
            b0.cursor < accepted.cursor &&
            accepted.cursor <= b1.cursor &&
            ids.has(accepted.id) &&
            before(final, b1)
          ? "supported"
          : "unknown",
    b0,
    accepted,
    b1,
  );

  const f = w.chat.F ?? {};
  const postFault = usable(fault) && before(error, fault);
  for (const [turn, read] of [
    ["C", control],
    ["R", final],
  ] as const) {
    record(
      turn + "-admission-custody",
      admitted(turn) && usable(read) && coversInput(read, turn) && before(w.chat[turn]?.ack, read)
        ? custody(read, turn)
          ? "supported"
          : "violation"
        : "unknown",
      w.chat[turn]?.ack,
      read,
    );
  }
  record(
    "admission-custody",
    postFault && coversInput(fault, "F") && admitted("F") && before(f.ack, fault)
      ? custody(fault, "F")
        ? "supported"
        : "violation"
      : "unknown",
    f.ack,
    fault,
  );
  // A valid staged/consumed successor is custody, not itself an active transcript entry.
  record(
    "F-active-input",
    postFault && coversInput(fault, "F") && admitted("F") && before(f.ack, fault)
      ? transcriptInput(fault, "F")
        ? "supported"
        : f.ack?.branch === "fresh-input"
          ? "violation"
          : "unknown"
      : "unknown",
    f.ack,
    fault,
  );
  const coversResult = (r: Snapshot) =>
    !!append &&
    r.resultEventId === append.eventId &&
    !!append.eventId &&
    !!r.resultRead?.lookupRef &&
    r.resultRead.lookupSession === r.session &&
    r.resultRead.tx === r.tx &&
    r.resultRead.walAware === true;
  const resultRows = (r: Snapshot) => r.rows.filter((x) => x.key === append?.eventId);
  const confirmedAbsent = (r: Snapshot) =>
    coversResult(r) &&
    r.resultRead?.kind === "absent" &&
    !!append &&
    resultRows(r).length === 0 &&
    !r.lineage.includes(append.eventId);
  const beforeError = before(decoded, error) || ordered(decoded, allocation, error);
  const latest =
    joined && beforeError && usable(final) && coversResult(final) && before(error, final)
      ? final
      : undefined;
  const read = latest?.resultRead;
  const matches = latest && resultRows(latest);
  const stored = matches?.length === 1 ? matches[0] : undefined;
  const decodedAtE =
    read?.kind === "decoded-message" &&
    !!read.eventRef &&
    !!append &&
    read.fetchSession === append.session &&
    read.activeSession === append.session &&
    read.identityEventId === append.eventId &&
    read.decodedEventId === append.eventId &&
    Number.isSafeInteger(read.identitySeq) &&
    read.identitySeq >= 0 &&
    read.eventSeq === read.identitySeq &&
    (read.activeSeq === null || read.activeSeq === read.identitySeq) &&
    latest?.lineage.includes(append.eventId) === (read.activeSeq !== null);
  const comparable =
    decodedAtE &&
    stored &&
    sha(stored.digest) &&
    !!stored.run &&
    !!stored.call &&
    !!stored.receiverId;
  const observedCommit =
    !!stored &&
    !!append &&
    read?.kind === "decoded-message" &&
    comparable &&
    read.activeSeq !== null &&
    stored.kind === "tool-result" &&
    stored.run === append.run &&
    stored.call === append.call &&
    stored.receiverId === append.receiverId &&
    stored.digest === append.appendDigest;
  const didRollback =
    joined &&
    beforeError &&
    postFault &&
    confirmedAbsent(fault) &&
    valid(rollback, "writer") &&
    matchesWrite(rollback) &&
    rollback.io === error?.io &&
    before(error, rollback) &&
    before(rollback, fault);
  const faultCommit = observedCommit
    ? "committed-by-final-read"
    : didRollback
      ? "original-write-rolled-back"
      : "unknown";
  record(
    "fault-commit",
    comparable
      ? observedCommit
        ? "supported"
        : "violation"
      : latest && confirmedAbsent(latest) && didRollback
        ? "supported"
        : "unknown",
    error,
    result,
    append,
    decoded,
    rollback,
    fault,
    final,
  );

  for (const t of ["C", "F", "R"] as const) {
    const { terminal, view } = w.chat[t] ?? {};
    const claims = [
      ...[...(w.priorFrames?.[t] ?? []), terminal].map((x) => ["wire", x, "wire"] as const),
      ...[...(w.priorViews?.[t] ?? []), view].map((x) => ["visible", x, "dom"] as const),
    ];
    for (const [label, claim, origin] of claims) {
      if (!scoped(claim, t, origin) || claim?.state !== "final") continue;
      if (!before(w.chat[t]?.send, claim) || !before(claim, w.close)) {
        gate(t + "-" + label + "-scope", false, claim);
        continue;
      }
      // Only final ANSWER claims on a route requiring an assistant transcript entry enter here.
      const later = reads.filter((r) => usable(r) && before(claim, r));
      const matching = later.find((r) => answer(r, t));
      const missing = later.find((r) => !answer(r, t));
      const commit = w.commits?.[t];
      const bound =
        matching &&
        scoped(commit, t, "writer") &&
        commit?.store === plan.store &&
        rows(matching, t, "assistant")[0].key === commit.key;
      record(
        t + "-" + label + "-success",
        claim.answer !== plan.turns[t].answer || missing || (bound && before(claim, commit))
          ? "violation"
          : bound && before(commit, claim)
            ? "supported"
            : "unknown",
        claim,
        missing ?? matching,
        commit,
      );
    }
  }
  const cancelled = scoped(f.terminal, "F", "wire") && f.terminal?.state === "aborted";
  const cancelRow =
    usable(final) && before(f.terminal, final) && rows(final, "F", "cancel").length === 1;
  const abortRequested = scoped(w.abortReply, "F", "wire") ? w.abortReply?.aborted : undefined;
  const cancellation = cancelled
    ? cancelRow
      ? "terminal-and-durable"
      : "public-only"
    : abortRequested === true
      ? "abort-ack-only"
      : "not-established";
  const faultTerminal =
    !scoped(f.terminal, "F", "wire") ||
    !before(f.ack, f.terminal) ||
    !usable(final) ||
    !before(f.terminal, final)
      ? "unknown"
      : f.terminal?.state === "aborted"
        ? cancellation
        : f.terminal?.state === "error" && rows(final, "F", "failure").length === 1
          ? "failed-and-recorded"
          : f.terminal?.state === "settled-no-answer" &&
              rows(final, "F", "terminal-success").length === 1 &&
              observedCommit
            ? "settled-no-answer"
            : f.terminal?.state === "final" &&
                rows(final, "F", "terminal-success").length === 1 &&
                answer(final, "F")
              ? "final-and-recorded"
              : "unknown";
  if (
    cancelled &&
    usable(final) &&
    before(f.terminal, final) &&
    rows(final, "F", "terminal-success").length === 1 &&
    rows(final, "F", "cancel").length === 0
  ) {
    record("cancel-vs-completion", "violation", f.terminal, final);
  }
  gate(
    "fault-terminal",
    [
      "failed-and-recorded",
      "final-and-recorded",
      "settled-no-answer",
      "terminal-and-durable",
    ].includes(faultTerminal),
    f.terminal,
    final,
  );
  const ux = scoped(f.view, "F", "dom") ? f.view : undefined;
  for (const v of [...(w.priorViews?.F ?? []), ux]) {
    if (!v || !scoped(v, "F", "dom") || !before(f.send, v) || !before(v, w.close)) continue;
    if (
      v.state === "safe-to-repeat" ||
      (v.state === "not-executed" && effect && before(accepted, v))
    ) {
      record("unsafe-effect-claim", "violation", v, accepted);
    }
  }
  record(
    "fault-ux",
    !ux || !before(error, ux)
      ? "unknown"
      : ux.state === "cancelled"
        ? cancellation === "terminal-and-durable"
          ? "supported"
          : "unknown"
        : ["error", "uncertain", "final"].includes(ux.state)
          ? "supported"
          : "unknown",
    error,
    ux,
    accepted,
    f.terminal,
    final,
  );
  const anchor = usable(control) ? rows(control, "C", "assistant")[0]?.key : undefined;
  const prefix = (r: Snapshot) =>
    !!anchor &&
    r.lineage.includes(anchor) &&
    r.lineage.includes(plan.anchor) &&
    transcriptInput(r, "C") &&
    answer(r, "C");
  const lost = [fault, preReturn, final].find(
    (r) => usable(r) && coversInput(r, "C") && before(control, r) && !prefix(r),
  );
  record(
    "retained-history",
    !healthy
      ? "unknown"
      : lost
        ? "violation"
        : usable(final) && before(control, final) && prefix(final)
          ? "supported"
          : "unknown",
    control,
    lost ?? final,
  );
  const e = w.emptyView;
  if (
    valid(e, "dom") &&
    e.session === plan.session &&
    e.authoritative &&
    e.complete &&
    e.visibleEntries === 0 &&
    before(control, e) &&
    before(e, w.close)
  )
    record("empty-replacement", "violation", control, e);
  const d = w.draft,
    next = w.afterDraft;
  const draftWindow =
    valid(d, "dom") &&
    valid(next, "dom") &&
    d.document === w.start?.document &&
    d.document === next.document &&
    !!d.revision &&
    d.input === plan.turns.R.input &&
    !next.editedOrSubmitted &&
    before(f.send, d) &&
    before(d, relief) &&
    before(relief, next) &&
    before(next, w.chat.R?.click);
  record(
    "unsent-input",
    draftWindow
      ? next.input === d.input || next.retainedInput === d.input
        ? "supported"
        : "violation"
      : valid(w.composerDisabled, "dom") &&
          w.composerDisabled.disabled &&
          w.composerDisabled.document === w.start?.document &&
          before(f.click, w.composerDisabled) &&
          before(w.composerDisabled, w.chat.R?.click)
        ? "supported"
        : "unknown",
    d,
    next,
    w.composerDisabled,
  );

  if (
    scoped(w.chat.R?.terminal, "R", "wire") &&
    w.chat.R?.terminal?.state === "final" &&
    usable(final) &&
    before(w.chat.R.terminal, final) &&
    rows(final, "R", "terminal-success").length !== 1
  ) {
    record("return-terminal-contradiction", "violation", w.chat.R.terminal, final);
  }
  const recovery = gate(
    "fresh-return",
    continuity &&
      usable(preReturn) &&
      absent(preReturn, "R") &&
      prefix(preReturn) &&
      before(relief, preReturn) &&
      before(preReturn, w.chat.R?.click) &&
      normal("R", final) &&
      usable(final) &&
      prefix(final) &&
      before(final, w.end),
    relief,
    preReturn,
    w.chat.R?.terminal,
    final,
    w.end,
  );
  const elapsed = (a?: Stamp, b?: Stamp) =>
    a && b && before(a, b) && a.clock === b.clock ? [Math.max(0, b.lo - a.hi), b.hi - a.lo] : null;
  const a = w.attempts;
  const keys = [w.chat.C?.send?.requestKey, w.chat.F?.send?.requestKey, w.chat.R?.send?.requestKey];
  const captured =
    valid(a, "wire") &&
    a.session === plan.session &&
    new Set(keys).size === 3 &&
    keys.every((k) => !!k && Number.isSafeInteger(a.byKey[k]) && a.byKey[k] > 0) &&
    Object.keys(a.byKey).length === 3 &&
    [a.queueAtRelief, a.queueAtClose].every((n) => Number.isSafeInteger(n) && n >= 0) &&
    before(final, a) &&
    before(a, w.close);
  gate("attempt-coverage", captured, a);
  const demand = plan.dataDemandBytes;
  const grant = allocation?.dataGrant;
  const dataReservation =
    demand === undefined
      ? "not-requested"
      : gate(
            "same-write-data-reservation",
            physical &&
              window &&
              Number.isSafeInteger(demand) &&
              demand > 0 &&
              valid(grant, "allocator") &&
              grant.bytes === demand &&
              grant.allocationRef === allocation?.ref &&
              grant.io === ioLink?.ref &&
              ioLink?.route === "synchronous-task" &&
              !!grant.iterationRef &&
              new Set([grant.ref, grant.iterationRef, allocation?.ref, ioLink.ref]).size === 4 &&
              ordered(decoded, grant, allocation),
            grant,
            allocation,
            ioLink,
          )
        ? "data-reserved"
        : "unknown";
  const qualified = scope && healthy && physical && window && dataReservation !== "unknown";
  const disposition = !qualified
    ? "inconclusive"
    : findings.some((x) => x.flag === "violation")
      ? "violation"
      : findings.some((x) => x.flag === "unknown")
        ? "inconclusive"
        : "supported-window";
  const notices = [...(w.priorViews?.F ?? []), ux].filter(
    (v) =>
      scoped(v, "F", "dom") &&
      (v?.state === "error" || v?.state === "uncertain") &&
      before(error, v),
  );
  const notice = notices.find((v) => notices.every((other) => other === v || before(v, other)));
  const qaStatus =
    disposition === "supported-window" ? "pass" : disposition === "violation" ? "fail" : "blocked";
  const outside =
    (valid(w.close, "controller") &&
      (w.close.intervened || w.close.fsAborted || w.close.episodes > 1)) ||
    (valid(w.start, "controller") &&
      valid(w.end, "controller") &&
      (w.start.bootProcess !== w.end.bootProcess ||
        w.start.mount !== w.end.mount ||
        w.start.store !== w.end.store ||
        w.start.fsid !== w.end.fsid ||
        w.start.document !== w.end.document ||
        !w.end.writable));
  return {
    disposition,
    dataReservation,
    qaStatus,
    findings,
    outsideSelectedCase: outside,
    faultCommit,
    faultTerminal,
    originalRollback: didRollback ? "confirmed" : "unknown",
    cancellation,
    recovery,
    receiverCount: ids && !ids.has("") ? ids.size : null,
    timing: {
      failureNotice: elapsed(error, notice),
      wireErrorToNotice: f.terminal?.state === "error" ? elapsed(f.terminal, notice) : null,
      stopToRelief: elapsed(stopFiller, relief),
      reliefToSubmit: elapsed(relief, w.chat.R?.click),
      submitToDurableRead: elapsed(w.chat.R?.click, final),
      returnToDurableRead: elapsed(relief, final),
    },
    traffic: captured
      ? { byKey: a.byKey, queueAtRelief: a.queueAtRelief, queueAtClose: a.queueAtClose }
      : null,
  };
}
