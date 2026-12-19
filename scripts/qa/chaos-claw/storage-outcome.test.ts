import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  bindToolReturn,
  reviewStorageWindow,
  type Stamp,
  type StoragePlan,
  type StorageWindow,
} from "./storage-outcome.js";

const plan: StoragePlan = {
  attempt: "example-only",
  session: "s",
  store: "db@birth",
  volume: "v",
  branch: "branch",
  anchor: "prior",
  turns: {
    C: { run: "c", requestKey: "c", input: "cin", answer: "cout" },
    F: { run: "f", requestKey: "f", input: "fin", answer: "fout" },
    R: { run: "r", requestKey: "r", input: "rin", answer: "rout" },
  },
  account: "default",
  room: "channel:qa-storage-example-only",
  nonce: "once",
  call: "call_storage|fc_item",
  fsid: "fsid",
  kernelBuild: "kernel-build",
  traceFormatHash: "trace-format",
  abi: "v6.12-space-info-flags",
};
const sample = <T extends object>(origin: Stamp["origin"], at: number, data: T) => ({
  origin,
  attempt: plan.attempt,
  ref: origin + ":" + at,
  clock: "calibrated-fixture",
  lo: at,
  hi: at,
  ...data,
});
type Row = NonNullable<StorageWindow["reads"]["final"]>["rows"][number];
function row(t: "C" | "F" | "R", kind: Row["kind"]): Row {
  const turn = plan.turns[t];
  return {
    key: kind === "input" ? turn.requestKey + ":user" : t + kind,
    requestKey: turn.requestKey,
    run: turn.run,
    kind,
    digest: kind === "assistant" ? turn.answer : turn.input,
  };
}
const view = (at: number, rows: Row[]) =>
  sample("reader", at, {
    tx: "snapshot:" + at,
    store: plan.store,
    session: plan.session,
    branch: plan.branch,
    complete: true,
    activeBranch: true,
    userEventIds: ["c:user", "f:user", "r:user"],
    resultEventId: at >= 26 ? "event-at-append" : undefined,
    resultRead:
      at >= 26
        ? {
            tx: "snapshot:" + at,
            lookupSession: plan.session,
            lookupRef: "identity:" + at,
            walAware: true as const,
            kind: "absent" as const,
          }
        : undefined,
    lineage: [
      plan.anchor,
      ...rows
        .filter((r) => ["input", "assistant", "tool-result"].includes(r.kind))
        .map((r) => r.key),
    ],
    rows,
  });
function chat(t: "C" | "F" | "R", at: number) {
  const { run, input, answer } = plan.turns[t],
    frame = { run, session: plan.session },
    requestKey = run,
    rpc = "rpc:" + t;
  return {
    click: sample("dom", at, { session: plan.session, input, submits: 1 }),
    send: sample("wire", at + 1, { ...frame, input, requestKey, rpc }),
    ack: sample("wire", at + 2, {
      ...frame,
      rawStatus: "started",
      requestKey,
      rpc,
      branch: "stage" as const,
    }),
    terminal: sample("wire", at + 4, { ...frame, state: "final" as const, answer }),
    view: sample("dom", at + 5, { ...frame, state: "final" as const, answer }),
  };
}
const hash = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
// This fixture uses only plain, fully JSON-representable values in the producer's bounded domain.
const envelopeHash = (v: unknown) =>
  hash(
    JSON.stringify(v, (_key, x: unknown) =>
      x && typeof x === "object" && !Array.isArray(x)
        ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : x,
    ),
  );

function message() {
  return {
    role: "toolResult",
    toolName: "message",
    toolCallId: plan.call,
    isError: false,
    timestamp: 1,
    content: [{ type: "text", text: "example" }],
    details: { message: { id: "out:1", data: "original" } },
    __openclaw: { sibling: "keep", nested: { n: 1 } } as {
      sibling: string;
      nested: { n: number };
      runId?: string;
    },
  };
}
type Message = ReturnType<typeof message>;
type GuardCase = { initialRun?: string; change?: (m: Message) => void; slot?: number };
function resultFacts(
  command: {
    store: string;
    session: string;
    run: string;
    method: string;
    commandId: string;
    eventId: string;
  },
  g: GuardCase,
) {
  const live = message();
  if (g.initialRun !== undefined) live.__openclaw.runId = g.initialRun;
  const pre = structuredClone(live); // snapshot BEFORE the simulated guard mutates the original object
  const form =
    g.initialRun === undefined
      ? "add-run-id"
      : g.initialRun === command.run
        ? "already-bound"
        : "unsupported";
  const ret = {
    kind: "tool-return",
    attempt: plan.attempt,
    seq: g.slot ?? 7,
    source: "host",
    session: command.session,
    monoNs: "1850",
    run: command.run,
    call: pre.toolCallId,
    receiver: pre.details.message.id,
    digest: envelopeHash(pre),
    storageForm: form,
    ...(form === "unsupported"
      ? {}
      : {
          expectedAppendDigest: envelopeHash({
            ...pre,
            __openclaw: { ...pre.__openclaw, runId: command.run },
          }),
        }),
  };
  const raw = JSON.stringify(ret);
  const toolReturn = bindToolReturn(sample("writer", 18.5, {}), ret.seq, raw)!;
  Object.assign(live.__openclaw, { runId: command.run });
  g.change?.(live);
  const wire = JSON.stringify(live);
  function measure(bytes: string) {
    const actual = JSON.parse(bytes) as Message;
    return {
      session: command.session,
      run: command.run,
      commandId: command.commandId,
      eventId: command.eventId,
      call: actual.toolCallId,
      receiverId: actual.details.message.id,
      toolReturnRef: "sha256:" + hash(raw) + ":" + ret.seq,
      returnDigest: ret.digest,
      appendDigest: envelopeHash(actual),
      wireSha256: hash(bytes),
    };
  }
  return {
    toolReturn,
    append: sample("writer", 19.5, { ...command, ...measure(wire), source: "host" }),
    decodedAppend: sample("writer", 19.75, { ...measure(wire), source: "db-worker" }),
  };
}
function putStored(w: StorageWindow, m: Message, active = true) {
  const r = w.reads.final!,
    E = w.append!.eventId,
    seq = 12;
  const event = JSON.parse(JSON.stringify({ type: "message", id: E, message: m })) as {
    id: string;
    message: Message;
  };
  r.resultRead = {
    tx: r.tx,
    lookupSession: r.session,
    lookupRef: "identity:40",
    walAware: true,
    kind: "decoded-message",
    identityEventId: E,
    identitySeq: seq,
    eventSeq: seq,
    fetchSession: r.session,
    decodedEventId: event.id,
    eventRef: "payload:40",
    activeSession: r.session,
    activeSeq: active ? seq : null,
  };
  r.rows = [
    ...r.rows,
    {
      key: event.id,
      run: event.message.__openclaw.runId ?? "",
      kind: "tool-result",
      call: event.message.toolCallId,
      digest: envelopeHash(event.message),
      receiverId: event.message.details.message.id,
    },
  ];
  if (active) r.lineage = [...r.lineage, event.id];
}
function example(g: GuardCase = {}): StorageWindow {
  const c = chat("C", 3),
    f = chat("F", 13),
    r = chat("R", 33);
  const peer = {
    fsid: "fsid",
    volume: "v",
    mount: "m",
    store: plan.store,
    session: "s",
    bootProcess: "pid+birth",
    document: "tab+birth",
    writable: true,
  };
  const command = {
    store: plan.store,
    session: "s",
    run: "f",
    method: "session.actor.appendToolResult",
    commandId: "command-9",
    eventId: "event-at-append",
  };
  const operation = { ...command, fsid: "fsid", volume: "v", io: "controller:22.5" };
  const message = { id: "out:1", account: plan.account, room: plan.room, nonce: "once" };
  const messageDigest = "a".repeat(64);
  const cr = [row("C", "input"), row("C", "assistant"), row("C", "terminal-success")],
    fr = [...cr, row("F", "consumed"), row("F", "input"), row("F", "failure")];
  return {
    start: sample("controller", 0, peer),
    end: sample("controller", 43, peer),
    close: sample("controller", 44, {
      complete: true,
      intervened: false,
      fsAborted: false,
      episodes: 1,
    }),
    chat: {
      C: c,
      F: {
        ...f,
        terminal: sample("wire", 23, { session: "s", run: "f", state: "error" }),
        view: sample("dom", 24, { session: "s", run: "f", state: "uncertain" }),
      },
      R: r,
    },
    pressure: sample("allocator", 18, {
      fsid: "fsid",
      volume: "v",
      preSample: "pre",
      activeSample: "during",
      layout: "separate",
      metadata: "meta-series",
      data: "data-series",
      reserve: "reserve-series",
      unallocated: "unallocated-series",
    }),
    allocation: sample("allocator", 20, {
      volume: "v",
      fsid: "fsid",
      io: operation.io,
      kernelBuild: "kernel-build",
      traceFormatHash: "trace-format",
      tracepoint: "btrfs_space_reservation",
      type: "space_info:enospc",
      val: 36,
    }),
    error: sample("writer", 21, { ...operation, code: "SQLITE_FULL" }),
    rollback: sample("writer", 22, operation),
    ioLink: sample("controller", 22.5, {
      allocationRef: "allocator:20",
      errorRef: "writer:21",
      appendRef: "writer:19.5",
      writerTaskBirth: "task+birth",
      databaseFileIncarnation: "db-inode-generation",
      transactionRef: "native-tx",
      failedFileOpRef: "syscall-exit-record",
      errno: 28,
      route: "synchronous-task",
    }),
    accepted: sample("receiver", 17, {
      ...message,
      epoch: "epoch",
      cursor: 6,
      direction: "outbound",
      exchange: "bus-http-1",
      messageDigest,
    }),
    stopFiller: sample("controller", 18.1, {
      kind: "activation-stop-filler",
      state: "stopped",
      volume: "v",
      fsid: "fsid",
      acceptanceRef: "receiver:17",
      pressureRef: "allocator:18",
      allocationSet: "alloc-1",
      allocations: "retained",
      retainedSample: "at-stop",
    }),
    release: sample("receiver", 18.2, {
      kind: "released",
      acceptanceRef: "receiver:17",
      activationRef: "controller:18.1",
    }),
    busAck: sample("wire", 18.3, {
      status: 200,
      exchange: "bus-http-1",
      acceptanceRef: "receiver:17",
      releaseRef: "receiver:18.2",
      messageId: "out:1",
      messageDigest,
    }),
    relief: sample("controller", 29, {
      kind: "capacity-restored",
      fsid: "fsid",
      volume: "v",
      allocationSet: "alloc-1",
      returnedSample: "returned",
    }),
    ...resultFacts(command, g),
    busBefore: sample("receiver", 2, { epoch: "epoch", cursor: 5, complete: true, messages: [] }),
    busAfter: sample("receiver", 41, {
      epoch: "epoch",
      cursor: 6,
      complete: true,
      messages: [message],
    }),
    reads: {
      baseline: view(1, []),
      control: view(10, cr),
      fault: view(26, fr),
      preReturn: view(31, fr),
      final: view(40, [
        ...fr,
        row("R", "input"),
        row("R", "assistant"),
        row("R", "terminal-success"),
      ]),
    },
    commits: {
      C: sample("writer", 6, { session: "s", run: "c", store: plan.store, key: "Cassistant" }),
      R: sample("writer", 36, { session: "s", run: "r", store: plan.store, key: "Rassistant" }),
    },
    draft: sample("dom", 19, { document: peer.document, revision: "rev", input: "rin" }),
    afterDraft: sample("dom", 32, {
      document: peer.document,
      revision: "rev",
      input: "rin",
      editedOrSubmitted: false,
    }),
    attempts: sample("wire", 42, {
      session: "s",
      byKey: { c: 1, f: 1, r: 1 },
      queueAtRelief: 1,
      queueAtClose: 0,
    }),
  };
}
const cases: [string, (w: StorageWindow) => void, string, "violation" | "unknown"][] = [
  [
    "K01 admitted input missing",
    (w) => {
      w.reads.fault!.rows = w.reads.fault!.rows.filter(
        (x) => x.kind !== "consumed" && x.key !== "f:user",
      );
    },
    "admission-custody",
    "violation",
  ],
  [
    "K02 wire final without answer",
    (w) => {
      w.chat.F!.terminal = sample("wire", 23, {
        session: "s",
        run: "f",
        state: "final",
        answer: "fout",
      });
    },
    "F-wire-success",
    "violation",
  ],
  [
    "K03 second accepted ID",
    (w) => {
      const b = w.busAfter!;
      b.messages = [...b.messages, { ...b.messages[0], id: "out:2" }];
      b.cursor++;
    },
    "receiver-count",
    "violation",
  ],
  [
    "K04 displayed final then fresh absence then visible commit",
    (w) => {
      w.chat.F!.view = sample("dom", 24, {
        session: "s",
        run: "f",
        state: "final",
        answer: "fout",
      });
      const last = w.reads.final!;
      last.rows = [...last.rows, row("F", "assistant")];
      last.lineage = [...last.lineage, "Fassistant"];
    },
    "F-visible-success",
    "violation",
  ],
  [
    "K05 different read label, same transaction",
    (w) => {
      w.reads.final!.tx = w.reads.control!.tx;
    },
    "fresh-return",
    "unknown",
  ],
  [
    "K05 same store, wrong branch",
    (w) => {
      w.reads.final!.branch = "sibling";
    },
    "fresh-return",
    "unknown",
  ],
  [
    "K06 authoritative empty",
    (w) => {
      w.emptyView = sample("dom", 27, {
        session: "s",
        authoritative: true,
        complete: true,
        visibleEntries: 0,
      });
    },
    "empty-replacement",
    "violation",
  ],
  [
    "K06 lost committed control",
    (w) => {
      w.reads.final!.lineage = w.reads.final!.lineage.filter((x) => x !== "Cassistant");
    },
    "retained-history",
    "violation",
  ],
  [
    "K07 final R without admitted input",
    (w) => {
      w.reads.final!.rows = w.reads.final!.rows.filter((x) => x.key !== "r:user");
    },
    "R-admission-custody",
    "violation",
  ],
  [
    "K07 answer without R lifecycle success",
    (w) => {
      w.reads.final!.rows = w.reads.final!.rows.filter((x) => x.key !== "Rterminal-success");
    },
    "return-terminal-contradiction",
    "violation",
  ],
  [
    "K07 idle and no fresh read",
    (w) => {
      delete w.reads.final;
    },
    "fresh-return",
    "unknown",
  ],
  [
    "K08 unrelated SQLITE_FULL",
    (w) => {
      w.error!.io = "another-operation";
    },
    "physical-window",
    "unknown",
  ],
  [
    "K08 wrong write despite same run",
    (w) => {
      w.error!.commandId = "other-command";
    },
    "physical-window",
    "unknown",
  ],
  [
    "K09 control lacks visible final",
    (w) => {
      delete w.chat.C!.view;
    },
    "healthy-control",
    "unknown",
  ],
  [
    "K09 receiver reset",
    (w) => {
      w.busAfter!.epoch = "restarted";
    },
    "receiver-count",
    "unknown",
  ],
  [
    "K10 late callback erases unsent R",
    (w) => {
      w.afterDraft!.input = "";
    },
    "unsent-input",
    "violation",
  ],
  [
    "K10 categorical no-effect copy",
    (w) => {
      w.chat.F!.view!.state = "not-executed";
    },
    "unsafe-effect-claim",
    "violation",
  ],
  [
    "K10 unconditional retry advice",
    (w) => {
      w.chat.F!.view!.state = "safe-to-repeat";
    },
    "unsafe-effect-claim",
    "violation",
  ],
  [
    "normalized status is not raw admission",
    (w) => {
      w.chat.F!.ack!.rawStatus = "";
    },
    "admission-custody",
    "unknown",
  ],
  [
    "wrong committed tool result",
    (w) => {
      const m = message();
      m.__openclaw.runId = "f";
      m.details.message.data = "unrelated";
      putStored(w, m);
    },
    "fault-commit",
    "violation",
  ],
  [
    "M in envelope differs from receiver",
    (w) => {
      w.toolReturn!.receiverId = "other-M";
    },
    "post-effect-write",
    "unknown",
  ],
  [
    "tool envelope has no M",
    (w) => {
      delete w.toolReturn!.receiverId;
    },
    "post-effect-write",
    "unknown",
  ],
  [
    "wrong actual tool call",
    (w) => {
      w.toolReturn!.call = "other-call";
    },
    "post-effect-write",
    "unknown",
  ],
  [
    "same digest but different captured envelope",
    (w) => {
      w.append!.toolReturnRef = "writer:unrelated";
    },
    "post-effect-write",
    "unknown",
  ],
  [
    "missing append identity",
    (w) => {
      delete w.append;
    },
    "post-effect-write",
    "unknown",
  ],
  [
    "neighbor event in same session/command",
    (w) => {
      w.error!.eventId = "neighbor";
    },
    "physical-window",
    "unknown",
  ],
  [
    "F stage receipt is not transcript ancestry",
    (w) => {
      w.reads.fault!.lineage = w.reads.fault!.lineage.filter((k) => k !== "f:user");
    },
    "F-active-input",
    "unknown",
  ],
  [
    "missing exact event lookup",
    (w) => {
      delete w.reads.fault!.resultEventId;
    },
    "fault-commit",
    "unknown",
  ],
  [
    "wrong K:user despite correct run and body",
    (w) => {
      w.reads.final!.rows = w.reads.final!.rows.map((x) =>
        x.key === "r:user" ? { ...x, key: "wrong:user" } : x,
      );
    },
    "R-admission-custody",
    "violation",
  ],
  [
    "data-only flags",
    (w) => {
      w.allocation!.val = 1;
    },
    "physical-window",
    "unknown",
  ],
  [
    "mixed flags",
    (w) => {
      w.allocation!.val = 5;
    },
    "physical-window",
    "unknown",
  ],
  [
    "same name but wrong emitter ABI",
    (w) => {
      w.allocation!.kernelBuild = "other";
    },
    "physical-window",
    "unknown",
  ],
  [
    "another filesystem",
    (w) => {
      w.allocation!.fsid = "other";
    },
    "physical-window",
    "unknown",
  ],
  [
    "stop requested but not joined",
    (w) => {
      w.stopFiller!.state = "requested";
    },
    "activation-and-unchanged-ack",
    "unknown",
  ],
  [
    "safety stop",
    (w) => {
      w.stopFiller!.kind = "safety";
    },
    "activation-and-unchanged-ack",
    "unknown",
  ],
  [
    "deadline releases are not successful releases",
    (w) => {
      w.release!.kind = "unqualified";
      w.release!.reason = "deadline";
    },
    "activation-and-unchanged-ack",
    "unknown",
  ],
  [
    "wrong activation receipt",
    (w) => {
      w.release!.activationRef = "other-stop";
    },
    "activation-and-unchanged-ack",
    "unknown",
  ],
  [
    "ACK precedes the confirmed stop",
    (w) => {
      w.busAck!.lo = w.busAck!.hi = 18.05;
    },
    "activation-and-unchanged-ack",
    "unknown",
  ],
  [
    "overlapping decision/ACK with no causal link",
    (w) => {
      w.release!.hi = 18.3;
    },
    "activation-and-unchanged-ack",
    "unknown",
  ],
  [
    "failure response despite matching M",
    (w) => {
      w.busAck!.status = 503;
    },
    "activation-and-unchanged-ack",
    "unknown",
  ],
  [
    "changed body despite matching M",
    (w) => {
      w.busAck!.messageDigest = "b".repeat(64);
    },
    "activation-and-unchanged-ack",
    "unknown",
  ],
  [
    "old stop-after-failure ordering",
    (w) => {
      w.stopFiller!.lo = w.stopFiller!.hi = 25;
    },
    "activation-and-unchanged-ack",
    "unknown",
  ],
  [
    "capacity freed when stopping generator",
    (w) => {
      w.stopFiller!.allocations = "released";
    },
    "activation-and-unchanged-ack",
    "unknown",
  ],
  [
    "capacity relief before the selected error",
    (w) => {
      w.relief!.lo = w.relief!.hi = 20.5;
    },
    "physical-window",
    "unknown",
  ],
  [
    "call_id component alone is not T",
    (w) => {
      w.toolReturn!.call = "call_storage";
    },
    "post-effect-write",
    "unknown",
  ],
  [
    "guest copied the same I/O label",
    (w) => {
      delete w.ioLink;
    },
    "physical-window",
    "unknown",
  ],
  [
    "deferred writeback lacks kernel linkage",
    (w) => {
      w.ioLink!.route = "deferred-request";
    },
    "physical-window",
    "unknown",
  ],
  [
    "I/O link belongs to another failure",
    (w) => {
      w.ioLink!.errorRef = "writer:other";
    },
    "physical-window",
    "unknown",
  ],
  [
    "overlap is not proof of order",
    (w) => {
      w.accepted!.hi = 21;
    },
    "post-effect-write",
    "unknown",
  ],
  [
    "changed mount",
    (w) => {
      w.end!.mount = "other";
    },
    "scope",
    "unknown",
  ],
  [
    "aborted frame alone",
    (w) => {
      w.chat.F!.terminal!.state = "aborted";
    },
    "fault-terminal",
    "unknown",
  ],
];
describe("SR-UI-01 passive outcome contract (synthetic ledger copies)", () => {
  it("recognizes transferred input custody, not a missing stage row", () => {
    const q = reviewStorageWindow(plan, example());
    expect(q).toMatchObject({
      disposition: "supported-window",
      receiverCount: 1,
      recovery: true,
      faultCommit: "original-write-rolled-back",
    });
  });
  it.each(cases)("%s", (_label, mutate, check, flag) => {
    const w = example();
    mutate(w);
    const q = reviewStorageWindow(plan, w);
    expect(q.findings).toContainEqual(expect.objectContaining({ check, flag }));
    expect(q.disposition).not.toBe("supported-window");
  });
  it("does not infer usable data capacity from a metadata error or a nonempty sample", () => {
    const w = example();
    const selected = { ...plan, dataDemandBytes: 4096 };
    expect(reviewStorageWindow(selected, w)).toMatchObject({
      dataReservation: "unknown",
      qaStatus: "blocked",
      recovery: true,
      faultCommit: "original-write-rolled-back",
    });
    const allocation = w.allocation!;
    allocation.dataGrant = sample("allocator", 19.9, {
      allocationRef: allocation.ref,
      io: allocation.io,
      iterationRef: "batch-1",
      bytes: 4096,
    });
    expect(reviewStorageWindow(selected, w)).toMatchObject({
      dataReservation: "data-reserved",
      qaStatus: "pass",
    });
    expect(reviewStorageWindow({ ...selected, dataDemandBytes: 8192 }, w).qaStatus).toBe("blocked");
    allocation.dataGrant.allocationRef = "other";
    expect(reviewStorageWindow(selected, w).qaStatus).toBe("blocked");
  });

  it("can recover on R without resolving F", () => {
    const w = example();
    delete w.rollback;
    expect(reviewStorageWindow(plan, w)).toMatchObject({
      disposition: "inconclusive",
      recovery: true,
      faultCommit: "unknown",
    });
  });
  it.each([
    ["out:1", true, "supported"],
    ["wrong-M", true, "violation"],
    ["out:1", false, "violation"],
  ] as const)(
    "reads the actual event ID, receiver ID %s and active lineage %s",
    (receiverId, active, flag) => {
      const w = example(),
        m = message();
      m.__openclaw.runId = "f";
      m.details.message.id = receiverId;
      putStored(w, m, active);
      expect(reviewStorageWindow(plan, w).findings).toContainEqual(
        expect.objectContaining({ check: "fault-commit", flag }),
      );
    },
  );
  it.each([undefined, "f"])(
    "relates return %s to actual guarded append and fresh row",
    (initialRun) => {
      const w = example({ initialRun }),
        m = message();
      m.__openclaw.runId = "f";
      putStored(w, m);
      expect(w.toolReturn!.digest === w.append!.appendDigest).toBe(initialRun === "f");
      expect(w.toolReturn!.storageForm).toBe(initialRun === "f" ? "already-bound" : "add-run-id");
      expect(reviewStorageWindow(plan, w)).toMatchObject({
        faultCommit: "committed-by-final-read",
        disposition: "supported-window",
      });
    },
  );
  it("cannot repair a foreign preexisting run by overwriting it", () => {
    const w = example({ initialRun: "different" });
    expect(w.toolReturn!.storageForm).toBe("unsupported");
    expect(reviewStorageWindow(plan, w).disposition).toBe("inconclusive");
  });
  it.each(["already-bound", "add-run-id"] as const)(
    "refuses inconsistent pre-guard %s hash relation",
    (form) => {
      const w = example();
      w.toolReturn!.storageForm = form;
      w.toolReturn!.expectedAppendDigest =
        form === "already-bound" ? hash("different") : w.toolReturn!.digest;
      expect(reviewStorageWindow(plan, w).findings).toContainEqual(
        expect.objectContaining({ check: "guarded-append", flag: "unknown" }),
      );
    },
  );
  it("rejects equal payloads from different observed occurrences", () => {
    const w = example(),
      other = example({ slot: 8 });
    expect(w.toolReturn!.digest).toBe(other.toolReturn!.digest);
    expect(w.toolReturn!.occurrenceRef).not.toBe(other.toolReturn!.occurrenceRef);
    w.toolReturn = other.toolReturn;
    expect(reviewStorageWindow(plan, w).findings).toContainEqual(
      expect.objectContaining({ check: "guarded-append", flag: "unknown" }),
    );
  });
  const changed: [string, (m: Message) => void][] = [
    [
      "content",
      (m) => {
        m.content[0].text = "other";
      },
    ],
    [
      "result data",
      (m) => {
        m.details.message.data = "other";
      },
    ],
    [
      "sibling metadata",
      (m) => {
        m.__openclaw.nested.n++;
      },
    ],
    [
      "wrong stored run",
      (m) => {
        m.__openclaw.runId = "other";
      },
    ],
    [
      "missing stored run",
      (m) => {
        delete m.__openclaw.runId;
      },
    ],
  ];
  it.each(changed)("does not ignore %s in actual serialized append", (_label, change) => {
    // If the actual producer suppresses a mismatched bind, the oracle sees missing evidence instead.
    const w = example({ change }),
      q = reviewStorageWindow(plan, w);
    expect(q.findings).toContainEqual(
      expect.objectContaining({ check: "guarded-append", flag: "violation" }),
    );
    expect(q.disposition).not.toBe("supported-window");
  });
  it.each(["item suffix", "host bytes", "missing worker", "missing prediction"] as const)(
    "leaves %s unbound",
    (mode) => {
      const w =
        mode === "item suffix"
          ? example({
              change: (m) => {
                m.toolCallId = "call_storage|fc_other";
              },
            })
          : example();
      if (mode === "host bytes") w.append!.wireSha256 = hash("other bytes");
      if (mode === "missing worker") delete w.decodedAppend;
      if (mode === "missing prediction") delete w.toolReturn!.expectedAppendDigest;
      expect(reviewStorageWindow(plan, w).disposition).toBe("inconclusive");
    },
  );
  it.each(["stored run", "stored item", "stored data", "stored sibling"] as const)(
    "retains an independently observed %s discrepancy",
    (mode) => {
      const w = example(),
        m = message();
      delete w.rollback;
      m.__openclaw.runId = "f";
      if (mode === "stored run") m.__openclaw.runId = "other";
      if (mode === "stored item") m.toolCallId = "call_storage|fc_other";
      if (mode === "stored data") m.details.message.data = "changed";
      if (mode === "stored sibling") m.__openclaw.sibling = "changed";
      putStored(w, m);
      expect(reviewStorageWindow(plan, w).findings).toContainEqual(
        expect.objectContaining({ check: "fault-commit", flag: "violation" }),
      );
    },
  );
  it.each([
    "input key",
    "wrong decoded E",
    "wrong seq",
    "foreign fetch",
    "stale read",
    "missing digest",
    "missing read",
  ] as const)("cannot establish commit from %s", (mode) => {
    const w = example();
    delete w.rollback;
    const m = message();
    m.__openclaw.runId = "f";
    putStored(w, m);
    const r = w.reads.final!,
      proof = r.resultRead!;
    if (proof.kind !== "decoded-message") throw new Error("fixture lacks positive lookup");
    if (mode === "input key") r.resultEventId = "f:user";
    if (mode === "wrong decoded E") proof.decodedEventId = "other";
    if (mode === "wrong seq") proof.eventSeq++;
    if (mode === "foreign fetch") proof.fetchSession = "other-session";
    if (mode === "stale read") proof.tx = w.reads.control!.tx;
    if (mode === "missing digest")
      r.rows = r.rows.map((x) => (x.key === w.append!.eventId ? { ...x, digest: "" } : x));
    if (mode === "missing read") delete r.resultRead;
    expect(reviewStorageWindow(plan, w)).toMatchObject({
      faultCommit: "unknown",
      disposition: "inconclusive",
    });
  });
  it("activation and ACK can be witnessed without any later writer fault", () => {
    const w = example();
    delete w.error;
    delete w.allocation;
    delete w.rollback;
    delete w.ioLink;
    const q = reviewStorageWindow(plan, w);
    expect(q.findings).toContainEqual(
      expect.objectContaining({ check: "activation-and-unchanged-ack", flag: "supported" }),
    );
    expect(q).toMatchObject({ disposition: "inconclusive", faultCommit: "unknown" });
  });
  it("N01: duplicate reads of the same creation do not count twice", () => {
    const w = example();
    const b = w.busAfter!;
    b.messages = [...b.messages, ...b.messages];
    expect(reviewStorageWindow(plan, w).receiverCount).toBe(1);
  });
  it("N02: a preview and later positive read alone do not date a commit", () => {
    const w = example();
    delete w.commits!.R;
    w.priorViews = {
      R: [sample("dom", 36, { session: "s", run: "r", state: "preview", answer: "rout" })],
    };
    const q = reviewStorageWindow(plan, w);
    expect(q.disposition).toBe("inconclusive");
    expect(q.findings.filter((x) => x.flag === "violation")).toEqual([]);
  });
  it("accepts an actual causal receipt when the clocks cannot order the write", () => {
    const w = example();
    w.accepted!.clock = "receiver-only";
    w.accepted!.follows = [w.chat.F!.ack!.ref];
    w.stopFiller!.follows = [w.accepted!.ref];
    expect(reviewStorageWindow(plan, w).disposition).toBe("supported-window");
  });
});
