import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  nominateStorage,
  type LiveCheckpoint,
  type Nomination,
} from "./healthy-storage-nomination.ts";
import { structuralCuts } from "./lineage-planner.ts";
import {
  selectReleasedStorage,
  type ProspectiveAuthority,
  type Target,
} from "./prospective-storage-admission.ts";

const hash = (x: Uint8Array | string) => createHash("sha256").update(x).digest("hex");
const enc = (x: unknown) => Buffer.from(JSON.stringify(x));
const one = "store/main",
  two = "volume/state",
  trial = "fixture-trial",
  revision = "a".repeat(40);
const choices = [
  { id: "inspect-file", member: one },
  { id: "inspect-volume", member: two },
];

function checkpoint(
  only = one,
  replace?: (docs: Record<string, Record<string, unknown>>) => void,
): LiveCheckpoint {
  const scope = {
    attempt: trial,
    pin: revision,
    session: "s",
    key: "session-key",
    pid: 12,
    mainFile: "41:17",
  };
  const origin = { source: "worker", readySlot: 1, attempt: trial };
  const op = {
    ...origin,
    session: "s",
    key: "session-key",
    mainFile: "41:17",
    run: "c-run",
    event: "e",
    command: "cmd",
    actor: 2,
    request: 7,
    turn: "C",
    digest: hash("answer"),
    messageDigest: hash("message"),
  };
  const tx = { ...op, transaction: "tx", generation: "gen" };
  const opened = { boot: "boot", pidNs: "pid-ns", mountNs: "mnt-ns" };
  const rows = [
    {
      kind: "ready",
      seq: 0,
      attempt: trial,
      source: "host",
      role: "gateway",
      pid: 12,
      processBirth: "51",
      ...opened,
    },
    {
      kind: "ready",
      seq: 1,
      attempt: trial,
      source: "worker",
      role: "thread",
      pid: 12,
      processBirth: "51",
      ...opened,
    },
    {
      ...origin,
      kind: "endpoint-target",
      seq: 2,
      operation: "creation-replace",
      key: "session-key",
      session: "s",
      mainFile: "41:17",
      actor: 2,
      request: 5,
    },
    { ...op, kind: "candidate", seq: 3 },
    { ...tx, kind: "granted", seq: 4, openedRole: "main" },
    { ...tx, kind: "fresh", seq: 5, appended: 1 },
    { ...tx, kind: "native-commit", seq: 6, hiNs: "55" },
    { ...tx, kind: "installed", seq: 7, nativeSlot: 6 },
    { ...tx, kind: "end", seq: 8, installed: 1, executeReturned: 1, bad: 0, outcome: "committed" },
  ];
  const arm = {
    ...scope,
    schema: "healthy-answer-arm-v1",
    source: "worker",
    processBirth: "51",
    readySlot: 1,
    routeSlot: 2,
    count: 3,
    prefix: hash(enc(rows.slice(0, 3))),
  };
  const read = { session: "s", sessionKey: "session-key", mainFile: "41:17", leaf: "e" };
  const o = {
    ...scope,
    schema: "one-chat-observation-v2",
    run: "c-run",
    rpc: "c-rpc",
    epoch: 1,
    stateDev: "41",
    domEntry: "e",
    read,
    send: { run: "c-run", session: "s", rpc: "c-rpc", key: "session-key" },
    answerWriter: {
      schema: "healthy-answer-seal-v1",
      scope: "retrospective",
      complete: true,
      count: rows.length,
      rows,
      rowsSha256: hash(enc(rows)),
      armSha256: hash(enc(arm)),
      pid: 12,
      processBirth: "51",
      read: { ...read, run: "c-run", event: "e" },
    },
  };
  const observationSha256 = hash(enc(o));
  const ready = {
    ...scope,
    schema: "cc-healthy-live-ready-v1",
    run: "c-run",
    rpc: "c-rpc",
    startTicks: "51",
    clickState: "returned",
    untilNs: "5000",
    admittedMenu: [],
    observationSha256,
    opening: { domEntry: "e", read },
  };
  const readySha256 = hash(enc(ready)),
    fsid = "10101010-2020-4030-8040-505050505050";
  const store = {
    ...opened,
    attempt: trial,
    revision,
    observationSha256,
    readySha256,
    pid: 12,
    startTicks: "51",
    mainFile: "41:17",
    fsid,
    writeHandles: 1,
    begin: 90,
    end: 100,
  };
  const docs: Record<string, Record<string, unknown>> = {
    "writer-arm.json": arm,
    "observation.json": o,
    "live-ready.json": ready,
    "store-live.json": store,
    "storage.json": { fsid, stateDev: "41" },
  };
  replace?.(docs);
  const members = Object.fromEntries(Object.entries(docs).map(([k, v]) => [k, enc(v)]));
  const family = [[one, two], [only]];
  const report = enc({
    schema: "sr01-live-healthy-known-cuts-v1",
    phase: "provisional-before-close",
    commit: revision,
    trial,
    readySha256,
    observationSha256,
    membersSha256: Object.fromEntries(Object.entries(members).map(([k, b]) => [k, hash(b)])),
    missingJoins: [],
    admittedMenu: [],
    knownSupports: family,
    structure: structuralCuts(family, false),
    witnesses: {
      [one]: { sources: ["store-live.json#/mainFile"] },
      [two]: { sources: ["storage.json#/fsid"] },
    },
    healthyWriterJoin: {
      writerSource: "worker",
      generation: "gen",
      readySlot: 1,
      routeSlot: 2,
      actor: 2,
      request: 7,
      command: "cmd",
      event: "e",
      transaction: "tx",
      pendingAtLiveCut: "not-established",
      laterOpenSampleBeginNs: "90",
      armSha256: hash(enc(arm)),
      slotsSha256: hash(enc(rows)),
    },
  });
  return {
    pins: {
      trial,
      revision,
      reportSha256: hash(report),
      observationSha256,
      readySha256,
      supervisorNowNs: "101",
    },
    report,
    members,
  };
}
function nominated() {
  const d = nominateStorage(checkpoint(), choices);
  expect(d.decision).toBe("INSPECTED_CLOSE");
  expect(d.admittedMenu).toEqual([]);
  expect(d.nomination).not.toBeNull();
  return d.nomination!;
}

// In-memory receipt book only. No Gateway, browser, clock read, physical controller or actuator.
function book(n: Nomination) {
  const c = n.control,
    target: Target = {
      attempt: trial,
      session: c.session,
      key: c.key,
      store: "store",
      volume: "volume",
      fsid: c.fsid,
      pid: c.pid,
      processBirth: c.birth,
      bootProcess: "boot/51",
      mount: "mount",
      mainFile: c.mainFile,
      writer: c.source,
      generation: c.generation,
      inventory: "inventory",
      call: "call",
      nonce: "nonce",
    };
  const step = { id: n.choice, maxMs: 1, maxDataBytes: 1, maxMetadataBytes: 1, maxBackingBytes: 1 },
    clock = "fixture";
  const offer = {
    ref: hash("offer"),
    kind: "W3",
    cut: n.cut,
    supportReport: n.report,
    frontierRef: hash("frontier"),
    sampleRef: "sample",
    step,
    target,
    placement: "disposable-off-team",
    disposableLease: hash("lease"),
    clock,
    expires: 90,
    requires: "pre-ack-open-writer",
  } as const;
  const release = {
    ref: hash("release"),
    offerRef: offer.ref,
    attempt: trial,
    lease: offer.disposableLease,
    uses: 1,
    clock,
    expires: 90,
  } as const;
  const accepted = {
    receiverRef: "receiver",
    receiverEpoch: "receiver-epoch",
    cursor: 3,
    message: "msg",
    account: "default",
    room: "room",
    rpc: "f-rpc",
    requestKey: "f-key",
    requestRef: "wire",
    wireEpoch: 1,
  };
  const pending = {
    ref: accepted.receiverRef,
    attempt: trial,
    clock,
    nativeHi: 23,
    observedAt: 23,
    state: "original-pending",
  } as const;
  let spends = 0;
  const owner: ProspectiveAuthority = {
    before: () => ({
      ref: offer.frontierRef,
      clock,
      window: {
        attempt: trial,
        mode: "pressure",
        now: 20,
        cutoff: 110,
        maxSampleAge: 70,
        safetyMs: 5,
        volume: target.volume,
        writer: target.writer,
        healthyControl: true,
        externallyArmed: true,
        pressureHeld: false,
        receiverAccepted: false,
        writerWindowComplete: false,
        stepsLeft: 1,
        budget: {
          attempt: trial,
          sampleRef: "sample",
          volume: target.volume,
          writer: target.writer,
          reliefReserveRef: "reserve",
          profileAdjustedSpaceRef: "space",
          backingHeadroomRef: "headroom",
          remaining: step,
        },
      },
      sample: {
        attempt: trial,
        ref: "sample",
        volume: target.volume,
        writer: target.writer,
        usable: true,
        writable: true,
        continuous: true,
        observedAt: 18,
        data: "fits",
        metadata: "fits",
        headroom: "comfortable",
        reclaim: false,
        growth: false,
        globalReserveInUse: false,
        stalled: false,
      },
      steps: [step],
      consumedSamples: [],
    }),
    offers: () => [offer],
    releases: () => [release],
    occurrences: () => [
      {
        ref: hash("occurrence"),
        phase: "accepted-before-ack",
        offerRef: offer.ref,
        releaseRef: release.ref,
        lease: offer.disposableLease,
        target,
        accepted,
        clock,
        earliest: 24,
        latest: 25,
        binding: "current-open-generation-at-accepted-request",
        openedWriterReceipt: hash("opened"),
        requestJoinReceipt: hash("joined"),
      },
    ],
    spend: (claim) =>
      ++spends === 1
        ? {
            receipt: hash("spent"),
            offerRef: claim.offerRef,
            releaseRef: claim.releaseRef,
            occurrenceRef: claim.occurrenceRef,
          }
        : undefined,
  };
  return {
    owner,
    target,
    accepted,
    pending,
    spends: () => spends,
    freeze: (t = target) => selectReleasedStorage(owner, n, t, clock, 21, () => {}),
  };
}

it("nominates from this live checkpoint without authority or a release", () => {
  const n = nominated();
  expect(n.choice).toBe("inspect-file");
  expect(n.control.mainFile).toBe("41:17");
  expect(n.supportRefs).toHaveLength(2);
});
it("changes the nomination when valid support evidence changes with the same eligible choices", () => {
  const a = nominateStorage(checkpoint(one), choices),
    b = nominateStorage(checkpoint(two), choices);
  expect(a.nomination?.cut).toBe(one);
  expect(b.nomination?.cut).toBe(two);
  expect(b.nomination?.choice).toBe("inspect-volume");
  expect(b.admittedMenu).toEqual([]);
});
it("closes on a missing member or a substituted READY, observation, or report pin", () => {
  const cp = checkpoint();
  expect(
    nominateStorage(
      { ...cp, members: { ...cp.members, "store-live.json": new Uint8Array() } },
      choices,
    ).nomination,
  ).toBeNull();
  for (const k of ["readySha256", "observationSha256", "reportSha256"] as const)
    expect(
      nominateStorage({ ...cp, pins: { ...cp.pins, [k]: hash("wrong") } }, choices).nomination,
    ).toBeNull();
});
it("rejects a different trial or expired healthy checkpoint", () => {
  const cp = checkpoint();
  for (const pins of [
    { ...cp.pins, trial: "other" },
    { ...cp.pins, supervisorNowNs: "5000" },
  ])
    expect(nominateStorage({ ...cp, pins }, choices).nomination).toBeNull();
});
it("rejects missing or inconsistent storage witnesses even when the member bytes are repinned", () => {
  for (const field of ["mainFile", "fsid", "writeHandles"]) {
    const cp = checkpoint(one, (d) => {
      delete d["store-live.json"]![field];
    });
    expect(nominateStorage(cp, choices).nomination).toBeNull();
  }
});
it("produces one effect-free handoff for a distinct pending F on the same target", () => {
  const n = nominated(),
    b = book(n),
    finish = b.freeze();
  expect(b.spends()).toBe(0);
  const h = finish(b.accepted, b.pending, 26);
  expect(h.claim.nomination).toEqual(n);
  expect(h.claim.accepted.rpc).toBe("f-rpc");
  expect(b.spends()).toBe(1);
  expect(() => finish(b.accepted, b.pending, 27)).toThrow();
});
it("rejects a replayed C request and reuse of a spent release", () => {
  const n = nominated(),
    b = book(n);
  expect(() => b.freeze()({ ...b.accepted, rpc: n.control.rpc }, b.pending, 26)).toThrow();
  expect(() => b.freeze()({ ...b.accepted, requestKey: n.control.run }, b.pending, 26)).toThrow();
  expect(b.spends()).toBe(0);
  b.freeze()(b.accepted, b.pending, 26);
  expect(() => b.freeze()(b.accepted, b.pending, 26)).toThrow();
});
it("rejects a substituted writer, generation, inode, FSID or process birth", () => {
  const b = book(nominated());
  for (const key of ["writer", "generation", "mainFile", "fsid", "processBirth"] as const)
    expect(() => b.freeze({ ...b.target, [key]: "substituted" })).toThrow();
  expect(b.spends()).toBe(0);
});
it("rejects a different clock, a released acceptance, or a missing pre-ACK observation", () => {
  const b = book(nominated());
  expect(() => b.freeze()(b.accepted, { ...b.pending, clock: "mapped" }, 26)).toThrow();
  expect(() => b.freeze()(b.accepted, { ...b.pending, state: "released" }, 26)).toThrow();
  const missing = { ...b.owner, occurrences: () => [] };
  expect(() =>
    selectReleasedStorage(missing, nominated(), b.target, "fixture", 21, () => {})(
      b.accepted,
      b.pending,
      26,
    ),
  ).toThrow();
  expect(b.spends()).toBe(0);
});

it("refuses a missing or competing eligible singleton rather than choosing by array position", () => {
  const cp = checkpoint();
  expect(nominateStorage(cp, []).nomination).toBeNull();
  expect(nominateStorage(cp, [...choices, { id: "also-main", member: one }]).nomination).toBeNull();
});

it("refuses a repinned report whose writer source or generation differs from its sealed rows", () => {
  for (const key of ["writerSource", "generation"] as const) {
    const cp = checkpoint(),
      report = JSON.parse(Buffer.from(cp.report).toString("utf8"));
    report.healthyWriterJoin[key] = "different";
    const bytes = enc(report);
    expect(
      nominateStorage(
        { ...cp, report: bytes, pins: { ...cp.pins, reportSha256: hash(bytes) } },
        choices,
      ).nomination,
    ).toBeNull();
  }
});
