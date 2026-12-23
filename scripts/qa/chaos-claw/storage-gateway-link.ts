// Optional parent side of one mock-only direct QA Gateway. Never launches/probes a Gateway or a tool.
import { createHash } from "node:crypto";
import { readlinkSync } from "node:fs";
import type { Duplex } from "node:stream";
import { answerCommitFeed, type AnswerCommitEvidence } from "./storage-answer-commits.js";
import {
  attestControl,
  observeExisting,
  type ControlEvidenceOwners,
  type ExpectedControl,
} from "./storage-control-evidence.js";
import {
  bounded,
  defer,
  digits,
  id,
  lifetime,
  must,
  now,
  record,
  ref,
  sha,
  wire,
  type Frame,
} from "./storage-gateway-wire.js";
import type { Capture } from "./storage-input-stamp.js";
import type { StorageWindow, StoragePlan } from "./storage-outcome.js";
import {
  requireStoragePlacement,
  type Placement,
  type RetentionQuery,
  type CompletedWriter,
  type EvidenceFile,
  type RecordOwners,
} from "./storage-records.js";

const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const MAX = 128 * 2049;
type Peer = {
  pid: number;
  ppid: number;
  boot: string;
  birth: string;
  pidNs: string;
  mntNs: string;
  timeNs: string;
};
type Created = { key: string; session: string };
type C = { session: string; run: string; sendRef: string; terminalRef: string };
type Pair = { admission: number; identity: number };
type Gate = {
  listenerPort: number;
  attempt: string;
  sessionKey: string;
  fullCall: string;
  callIdentityRef: string;
  fileInventoryRef: string;
  pid: number;
  boot: string;
  birth: string;
  session: string;
  mainFile: string;
  evidence: string;
  pidNs: string;
  mntNs: string;
  timeNs: string;
};
type ControlProof = Pair & {
  decodedSlot?: number;
  commandId?: string;
  answerEventId?: string;
  wireEntry?: string | null;
  placementRef?: string;
  evidence: string;
  attempt: string;
  session: string;
  run: string;
  sendRef: string;
  terminalRef: string;
  prefixSha256: string;
  source: string;
  actor: number;
  request: number;
  generation: string;
  mainFile: string;
};
export type WriterLinkOptions = {
  attempt: string;
  nonce: string;
  fullCall: string;
  callIdentityRef: string;
  data: EvidenceFile;
  seal: EvidenceFile;
  endNs: string;
  signal: AbortSignal;
  observePhases?: boolean;
  answerCommitDigests?: Readonly<Record<"C" | "F" | "R", string>>; // optional, independent of the F transport
  // Independent controller: selected session/store plus actual same live listener/process/file, NOT the hello alone.
  attestReservedSink(q: {
    attempt: string;
    dev: string;
    ino: string;
    signal: AbortSignal;
  }): Promise<
    | {
        attempt: string;
        dev: string;
        ino: string;
        sinkFsid: string;
        designatedFsid: string;
        sinkDomain: string;
        designatedDomain: string;
        evidence: string;
      }
    | undefined
  >;
  attestServing(q: {
    listenerPort: number;
    attempt: string;
    sessionKey: string;
    session: string;
    fullCall: string;
    callIdentityRef: string;
    peer: Readonly<Peer>;
    signal: AbortSignal;
  }): Promise<Gate | undefined>;
  controlEvidence: ControlEvidenceOwners & ExpectedControl;
  existing?: Readonly<{ agentId: "qa"; key: string; sessionId: string }>; // existing mode never falls back to create
  attestRetention(q: RetentionQuery, signal: AbortSignal): Promise<Placement | undefined>;
};
function peer(v: unknown, pid: number): Peer {
  must(
    record(v) &&
      v.pid === pid &&
      v.ppid === process.pid &&
      id(v.boot) &&
      digits(v.birth) &&
      typeof v.pidNs === "string" &&
      /^pid:\[\d+\]$/u.test(v.pidNs) &&
      typeof v.mntNs === "string" &&
      /^mnt:\[\d+\]$/u.test(v.mntNs) &&
      typeof v.timeNs === "string" &&
      v.timeNs === readlinkSync("/proc/self/ns/time"),
  );
  return {
    pid,
    ppid: process.pid,
    boot: v.boot,
    birth: v.birth,
    pidNs: v.pidNs,
    mntNs: v.mntNs,
    timeNs: v.timeNs,
  };
}
async function size(d: EvidenceFile) {
  const st = await d.file.stat({ bigint: true });
  must(
    st.isFile() &&
      st.nlink === 1n &&
      (st.mode & 0o077n) === 0n &&
      String(st.dev) === d.dev &&
      String(st.ino) === d.ino &&
      st.size <= BigInt(MAX),
  );
  return Number(st.size);
}
async function bytes(d: EvidenceFile, openPrefix = false) {
  const n = await size(d);
  must(n > 0);
  const b = Buffer.alloc(n);
  for (let i = 0; i < n;) {
    const r = await d.file.read(b, i, n - i, i);
    must(r.bytesRead > 0);
    i += r.bytesRead;
  }
  const end = await size(d);
  must(openPrefix ? end >= n : end === n);
  return b;
}
const key = (q: RetentionQuery) =>
  JSON.stringify([q.attempt, q.mainFile, q.dev, q.ino, q.point, q.sha256 ?? null]);
function exactPlacement(q: RetentionQuery, x: Placement | undefined, prior?: Placement) {
  const a = requireStoragePlacement({ retention: () => x }, q, prior);
  must(
    [
      a.evidence,
      a.mainFsid,
      a.sinkFsid,
      a.mainVolume,
      a.sinkVolume,
      a.mainDomain,
      a.sinkDomain,
    ].every(ref),
  );
  return {
    query: { ...q },
    evidence: a.evidence,
    mainFsid: a.mainFsid,
    sinkFsid: a.sinkFsid,
    mainVolume: a.mainVolume,
    sinkVolume: a.sinkVolume,
    mainDomain: a.mainDomain,
    sinkDomain: a.sinkDomain,
  }; // never send an unfiltered host object
}
export function checkedFinishDigest(
  q: unknown,
  b: Buffer,
  sink: Pick<EvidenceFile, "dev" | "ino">,
  attempt: string,
  mainFile: string,
  prefix: Buffer,
) {
  must(
    record(q) &&
      q.point === "retained" &&
      q.attempt === attempt &&
      q.mainFile === mainFile &&
      q.dev === sink.dev &&
      q.ino === sink.ino &&
      sha(q.sha256) &&
      hash(b) === q.sha256 &&
      b.subarray(0, prefix.length).equals(prefix),
  );
  return q.sha256;
}
export function selectedWarmSlot(
  proof: ControlProof | undefined,
  attempt: string,
  c: C,
  mainFile: string,
  prefixDigest: string,
  slots: readonly { pair: Pair; ready: Frame; admission: Frame }[],
) {
  must(
    proof &&
      ref(proof.evidence) &&
      proof.attempt === attempt &&
      proof.session === c.session &&
      proof.run === c.run &&
      proof.sendRef === c.sendRef &&
      proof.terminalRef === c.terminalRef &&
      proof.prefixSha256 === prefixDigest &&
      proof.mainFile === mainFile,
  );
  const hits = slots.filter(
    (x) => x.pair.admission === proof.admission && x.pair.identity === proof.identity,
  );
  must(hits.length === 1);
  const m = hits[0];
  must(
    proof.source === m.admission.source &&
      proof.source === m.ready.source &&
      proof.generation === m.admission.generation &&
      proof.actor === m.admission.actor &&
      proof.request === m.admission.request,
  );
  return { pair: m.pair, proof: { ...proof } };
}
export function createStorageGatewayLink(input: WriterLinkOptions) {
  const o = Object.freeze({
    ...input,
    controlEvidence: Object.freeze({ ...input.controlEvidence }),
    existing: input.existing && Object.freeze({ ...input.existing }),
    data: { ...input.data },
    seal: { ...input.seal },
  });
  must(sha(o.controlEvidence.inputSha256) && sha(o.controlEvidence.answerSha256));
  if (o.existing)
    must(
      o.existing.agentId === "qa" &&
        o.existing.key.startsWith("agent:qa:") &&
        id(o.existing.key) &&
        id(o.existing.sessionId) &&
        id(o.controlEvidence.anchor),
    );
  must(
    id(o.attempt) &&
      id(o.nonce) &&
      /^call_[\w-]{1,59}\|fc_[\w-]{1,61}$/u.test(o.fullCall) &&
      ref(o.callIdentityRef) &&
      digits(o.endNs) &&
      o.data.file.fd >= 3 &&
      o.seal.file.fd >= 3 &&
      o.data.file.fd !== o.seal.file.fd &&
      o.data.dev + ":" + o.data.ino !== o.seal.dev + ":" + o.seal.ino,
  );
  const digests = o.answerCommitDigests && [
    o.answerCommitDigests.C,
    o.answerCommitDigests.F,
    o.answerCommitDigests.R,
  ];
  if (digests) must(o.existing && digests[0] === o.controlEvidence.answerSha256);
  const answerFeed = digests
    ? answerCommitFeed(o.attempt, digests, o.controlEvidence.capture)
    : undefined;
  let answerProjection: Promise<AnswerCommitEvidence> | undefined,
    answerPlacement: Placement | undefined;
  const ac = new AbortController(),
    hello = defer<Peer>(),
    created = new WeakMap<object, Created>(),
    resolved = new WeakMap<object, Created>();
  const local = new Set<Promise<unknown>>(),
    seen = new Map<string, Placement>(),
    phases: Frame[] = [];
  let state = "new",
    pid = 0,
    port = 0,
    reserved: "pending" | Awaited<ReturnType<WriterLinkOptions["attestReservedSink"]>>,
    io: ReturnType<typeof wire> | undefined,
    who: Peer | undefined,
    s: Created | undefined,
    store: Gate | undefined;
  let sawCreate = false,
    exclusive = false,
    remoteJoined = false,
    phaseLost = false,
    phaseCount = 0,
    expected: string | undefined;
  let reply: ReturnType<typeof defer<Frame>> | undefined,
    beforeData: Placement | undefined,
    retainedData: Placement | undefined;
  let prefix: Buffer | undefined,
    control: ControlProof | undefined,
    verifyDigest: Promise<void> | undefined,
    unlinkLife: (() => void) | undefined;
  let cancelTimer = () => {},
    stopOwned: (() => Promise<{ process: string; errors: unknown[] }>) | undefined;
  let stopped: "not-requested" | "pending" | "confirmed-stopped" | "unconfirmed" = "not-requested";
  function lost() {
    if (state === "closed" || state === "lost") return;
    state = "lost";
    ac.abort();
    reply?.reject(new Error("SR-01 closed"));
    hello.reject(new Error("SR-01 closed"));
    cancelTimer();
    unlinkLife?.();
    o.signal.removeEventListener("abort", lost);
    io?.drop();
    if (o.observePhases) phaseLost = true;
    if (stopOwned && stopped === "not-requested") {
      stopped = "pending";
      const stop = stopOwned;
      void track(
        Promise.resolve()
          .then(stop)
          .then(
            (r) => {
              stopped =
                r.process === "confirmed-stopped" && !r.errors.length
                  ? "confirmed-stopped"
                  : "unconfirmed";
            },
            () => {
              stopped = "unconfirmed";
            },
          ),
      );
    }
  }
  function check() {
    ac.signal.throwIfAborted();
    must(now() < BigInt(o.endNs));
  }
  function track<T>(task: Promise<T>) {
    local.add(task);
    void task.then(
      () => local.delete(task),
      () => local.delete(task),
    );
    return task;
  }
  function work<T>(fn: () => Promise<T>): Promise<T> {
    if (exclusive || ac.signal.aborted || state === "closed") {
      lost();
      return Promise.reject(new Error("SR-01 not available"));
    }
    exclusive = true;
    return bounded(
      track(
        (async () => {
          check();
          try {
            const out = await fn();
            check();
            return out;
          } catch {
            lost();
            throw new Error("SR-01 scope/evidence unavailable");
          } finally {
            exclusive = false;
          }
        })(),
      ),
      ac.signal,
    );
  }
  const attest = async (
    d: EvidenceFile,
    point: RetentionQuery["point"],
    sha256?: string,
    prior?: Placement,
  ) => {
    check();
    must(store);
    const q: RetentionQuery = {
      attempt: o.attempt,
      mainFile: store.mainFile,
      dev: d.dev,
      ino: d.ino,
      point,
      ...(sha256 ? { sha256 } : {}),
    };
    const x = await o.attestRetention({ ...q }, ac.signal);
    check();
    const fact = exactPlacement(q, x, prior);
    seen.set(key(q), fact);
    return fact;
  };
  const serving = async () => {
    must(who && s);
    const x = await o.attestServing({
      listenerPort: port,
      attempt: o.attempt,
      sessionKey: s.key,
      session: s.session,
      fullCall: o.fullCall,
      callIdentityRef: o.callIdentityRef,
      peer: { ...who },
      signal: ac.signal,
    });
    check();
    must(
      x &&
        ref(x.evidence) &&
        ref(x.fileInventoryRef) &&
        x.attempt === o.attempt &&
        x.sessionKey === s.key &&
        x.fullCall === o.fullCall &&
        x.callIdentityRef === o.callIdentityRef &&
        x.session === s.session &&
        /^\d+:\d+$/u.test(x.mainFile) &&
        x.listenerPort === port &&
        x.pid === pid &&
        x.boot === who.boot &&
        x.birth === who.birth &&
        x.pidNs === who.pidNs &&
        x.mntNs === who.mntNs &&
        x.timeNs === who.timeNs &&
        (!store || x.mainFile === store.mainFile),
    );
    store = { ...x };
  };
  const exchange = async (kind: string, body: Frame, want: string) => {
    check();
    must(io && !reply);
    const r = defer<Frame>();
    reply = r;
    expected = want;
    await io.send(kind, body);
    return bounded(r.promise, ac.signal);
  };
  const digestChallenge = async (m: Frame) => {
    must(state === "finishing" && store && s && beforeData && !retainedData && record(m.query));
    const q = m.query,
      b = await bytes(o.data);
    check();
    must(prefix);
    const h = checkedFinishDigest(q, b, o.data, o.attempt, store.mainFile, prefix);
    retainedData = await attest(o.data, "retained", h, beforeData);
    must(io);
    check();
    await io.send("placement", { fact: retainedData });
  };
  function receive(m: Frame) {
    check();
    if (m.kind === "hello") {
      must(state === "attached" && !who);
      who = peer(m.who, pid);
      hello.resolve(who);
      state = "hello";
      return;
    }
    if (m.kind === "answer-slot") {
      must(answerFeed && s);
      answerFeed.row(m.slot, m.line);
      return;
    }
    if (m.kind === "answer-seal") {
      must(answerFeed && state === "closing");
      answerFeed.seal(m);
      return;
    }
    if (m.kind === "phase" || m.kind === "phase-loss") {
      must(o.observePhases && s && !["new", "attached", "hello", "closed"].includes(state));
      if (m.kind === "phase-loss") {
        phaseLost = true;
        return;
      }
      const r = m.row;
      must(
        record(r) &&
          ++phaseCount <= 18 &&
          r.stage === "request" &&
          r.session === s.session &&
          id(r.run) &&
          [
            "chat.send.response",
            "chat.send.detail.persist.stage",
            "chat.send.detail.persist.transcript",
          ].includes(String(r.name)) &&
          Number.isSafeInteger(r.seq) &&
          Number.isFinite(r.ts) &&
          Number.isFinite(r.startedAt) &&
          Number.isFinite(r.endedAt) &&
          Number.isFinite(r.durationMs) &&
          digits(r.receivedNs),
      );
      phases.push({
        name: r.name,
        seq: r.seq,
        ts: r.ts,
        stage: r.stage,
        session: r.session,
        run: r.run,
        startedAt: r.startedAt,
        endedAt: r.endedAt,
        durationMs: r.durationMs,
        receivedNs: r.receivedNs,
        parentObservedNs: String(now()),
      });
      return;
    }
    if (m.kind === "digest") {
      must(!verifyDigest && state === "finishing");
      verifyDigest = track(digestChallenge(m));
      void verifyDigest.catch(lost);
      return;
    }
    must(reply && expected === m.kind);
    const r = reply;
    reply = undefined;
    expected = undefined;
    if (m.kind === "closed") {
      must(
        state === "closing" &&
          m.joined === true &&
          m.phaseCount === phaseCount &&
          m.phaseLost === phaseLost &&
          remoteJoined,
      );
      io?.end();
    }
    r.resolve(m);
  }
  cancelTimer = lifetime(o.endNs, lost);
  o.signal.addEventListener("abort", lost, { once: true });
  if (o.signal.aborted) lost();
  const armReceipt = (receipt: object, mode: "create" | "resolve") =>
    work(async () => {
      await bounded(hello.promise, ac.signal);
      must(state === "hello" && who && record(receipt));
      const old = mode === "resolve",
        vault = old ? resolved : created;
      must(Boolean(o.existing) === old && vault.has(receipt));
      s = vault.get(receipt)!;
      vault.delete(receipt);
      must(
        receipt.ok === true &&
          receipt.key === s.key &&
          (old
            ? receipt.agentId === "qa" &&
              !["candidates", "ambiguous", "missing", "error"].some((k) =>
                Object.hasOwn(receipt, k),
              ) &&
              (!Object.hasOwn(receipt, "sessionId") || receipt.sessionId === s.session)
            : receipt.sessionId === s.session),
      );
      state = "arming";
      await serving();
      must(store && (await size(o.data)) === 0 && (await size(o.seal)) === 0);
      const scope = {
        attempt: o.attempt,
        agent: "qa",
        key: s.key,
        physical: s.session,
        mainFile: store.mainFile,
      };
      const parent = old
        ? observeExisting(scope, o.controlEvidence.anchor, o.controlEvidence.parentPath)
        : undefined;
      beforeData = await attest(o.data, "before");
      if (answerFeed) {
        const j = o.controlEvidence.journal;
        must(
          j.dev + ":" + j.ino !== o.data.dev + ":" + o.data.ino &&
            j.dev + ":" + j.ino !== o.seal.dev + ":" + o.seal.ino,
        );
        answerPlacement = await attest(j, "before");
      }
      must(
        reserved &&
          reserved !== "pending" &&
          reserved.sinkFsid === beforeData.sinkFsid &&
          reserved.designatedFsid === beforeData.mainFsid &&
          reserved.sinkDomain === beforeData.sinkDomain &&
          reserved.designatedDomain === beforeData.mainDomain,
      );
      const plan = {
        attempt: o.attempt,
        session: s.session,
        mainFile: store.mainFile,
        account: "default",
        room: "qa-storage-" + o.attempt,
        nonce: o.nonce,
        call: o.fullCall,
        controlAnswerDigest: o.controlEvidence.answerSha256,
      };
      const a = await exchange(
        "arm",
        {
          plan,
          before: beforeData,
          endNs: o.endNs,
          timeNs: who.timeNs,
          observePhases: !!o.observePhases,
          ...(digests && { answers: digests }),
          ...(old && { existing: { key: s.key, anchor: o.controlEvidence.anchor } }),
        },
        "armed",
      );
      must(
        a.session === s.session &&
          a.mainFile === store.mainFile &&
          a.phases === !!o.observePhases &&
          (a.answers === true) === !!digests,
      );
      if (parent) {
        const r = a.existing;
        must(
          record(r) &&
            r.agent === "qa" &&
            r.key === parent.key &&
            r.physical === parent.physical &&
            r.mainFile === parent.mainFile &&
            r.leaf === parent.leaf &&
            r.high === parent.high &&
            id(r.tx) &&
            id(r.connection) &&
            r.tx !== parent.tx &&
            r.connection !== parent.connection &&
            r.anchor === o.controlEvidence.anchor &&
            r.anchorSeq === parent.anchorSeq &&
            r.anchorDigest === parent.anchorDigest,
        );
      }
      state = "armed";
      return {
        attempt: o.attempt,
        session: s.session,
        mainFile: store.mainFile,
        servingRef: store.evidence,
        placementRef: beforeData.evidence,
        reservedSinkRef: reserved.evidence,
        fileInventoryRef: store.fileInventoryRef,
        callIdentityRef: o.callIdentityRef,
        registeredPhases: !!o.observePhases,
      };
    });
  const hook = {
    attempt: o.attempt,
    nonce: o.nonce,
    prepareSink() {
      return work(async () => {
        must(state === "new" && !reserved);
        reserved = "pending";
        must((await size(o.data)) === 0 && (await size(o.seal)) === 0);
        const r = await o.attestReservedSink({
          attempt: o.attempt,
          dev: o.data.dev,
          ino: o.data.ino,
          signal: ac.signal,
        });
        check();
        must(
          r &&
            r.attempt === o.attempt &&
            r.dev === o.data.dev &&
            r.ino === o.data.ino &&
            ref(r.evidence) &&
            ref(r.sinkFsid) &&
            ref(r.designatedFsid) &&
            r.sinkFsid !== r.designatedFsid &&
            ref(r.sinkDomain) &&
            ref(r.designatedDomain) &&
            r.sinkDomain !== r.designatedDomain &&
            (await size(o.data)) === 0,
        );
        reserved = { ...r };
        return o.data.file.fd;
      });
    },
    attach(
      childPid: number,
      listenerPort: number,
      channel: Duplex,
      signal: AbortSignal,
      stop: () => Promise<{ process: string; errors: unknown[] }>,
    ) {
      check();
      must(
        state === "new" &&
          reserved &&
          reserved !== "pending" &&
          Number.isInteger(listenerPort) &&
          listenerPort > 0 &&
          listenerPort <= 65535 &&
          Number.isSafeInteger(childPid) &&
          childPid > 1 &&
          !signal.aborted,
      );
      pid = childPid;
      port = listenerPort;
      stopOwned = stop;
      state = "attached";
      io = wire(channel, o.attempt, receive, lost);
      signal.addEventListener("abort", lost, { once: true });
      unlinkLife = () => signal.removeEventListener("abort", lost);
    },
    // Only gateway-child.call receives this callback, not a public client method constructing a receipt.
    created(childPid: number, x: unknown) {
      if (o.existing) {
        lost();
        return;
      }
      if (
        childPid !== pid ||
        !record(x) ||
        x.ok !== true ||
        x.runStarted !== false ||
        Object.hasOwn(x, "runError") ||
        !id(x.key) ||
        !id(x.sessionId) ||
        !record(x.entry) ||
        x.entry.sessionId !== x.sessionId
      )
        return;
      if (sawCreate) {
        lost();
        return;
      }
      sawCreate = true;
      created.set(x, { key: x.key, session: x.sessionId });
    },
    resolved(childPid: number, req: Readonly<{ agentId: "qa"; sessionId: string }>, x: unknown) {
      if (!o.existing) return;
      if (
        childPid !== pid ||
        !["attached", "hello"].includes(state) ||
        sawCreate ||
        req.agentId !== "qa" ||
        req.sessionId !== o.existing.sessionId ||
        !record(x) ||
        x.ok !== true ||
        x.agentId !== "qa" ||
        x.key !== o.existing.key ||
        !id(x.key) ||
        ["candidates", "ambiguous", "missing", "error"].some((k) => Object.hasOwn(x, k)) ||
        (Object.hasOwn(x, "sessionId") && x.sessionId !== req.sessionId)
      ) {
        lost();
        return;
      }
      sawCreate = true;
      resolved.set(x, { key: x.key, session: req.sessionId });
    },
    lost,
  };
  return {
    fixtureOption: hook,
    signal: ac.signal,
    armAfterCreate: (receipt: object) => armReceipt(receipt, "create"),
    armAfterResolve: (receipt: object) => armReceipt(receipt, "resolve"),
    readyAfterControl(c: C) {
      return work(async () => {
        must(
          state === "armed" &&
            s &&
            s.session === c.session &&
            id(c.run) &&
            ref(c.sendRef) &&
            ref(c.terminalRef),
        );
        await serving();
        must(store);
        const r = await exchange("after-C", { run: c.run }, "candidates");
        must(Array.isArray(r.slots) && r.slots.length > 0 && r.slots.length <= 64);
        const b = await bytes(o.data, true);
        // Retain the complete newline-delimited prefix only; a concurrent tail is not a record.
        await o.data.file.sync();
        check();
        const last = b.lastIndexOf(10);
        must(last >= 0);
        prefix = b.subarray(0, last + 1);
        const digest = hash(prefix);
        const lines = prefix.toString("utf8").slice(0, -1).split("\n");
        must(lines.length <= 128);
        const slots = r.slots.map((pair) => {
          must(
            record(pair) &&
              Number.isSafeInteger(pair.admission) &&
              Number.isSafeInteger(pair.identity),
          );
          const a = Number(pair.admission),
            i = Number(pair.identity);
          must(0 <= i && i < a && a < lines.length);
          const ready: Frame = JSON.parse(lines[i]),
            admission: Frame = JSON.parse(lines[a]);
          must(
            ready.attempt === o.attempt &&
              admission.attempt === o.attempt &&
              ready.kind === "ready" &&
              ready.seq === i &&
              admission.kind === "control-admitted" &&
              admission.seq === a &&
              ready.source === admission.source &&
              id(ready.source) &&
              ["shared-host", "thread"].includes(String(ready.role)) &&
              ready.pid === pid &&
              ready.boot === who?.boot &&
              ready.processBirth === who?.birth &&
              ready.pidNs === who?.pidNs &&
              ready.mountNs === who?.mntNs &&
              Number.isSafeInteger(ready.tid) &&
              digits(ready.taskBirth) &&
              admission.mainFile === store!.mainFile &&
              admission.openedRole === "main" &&
              id(admission.generation) &&
              Number.isSafeInteger(admission.actor) &&
              Number.isSafeInteger(admission.request),
          );
          return { pair: { identity: i, admission: a }, ready, admission };
        });
        const raw = lines.map((l) => JSON.parse(l) as Frame);
        const proof = await attestControl(
          o.controlEvidence,
          {
            attempt: o.attempt,
            agent: "qa",
            key: s.key,
            physical: s.session,
            mainFile: store.mainFile,
          },
          { ...c },
          o.controlEvidence,
          raw,
          digest,
          slots,
          ac.signal,
          attest,
        );
        check();
        const match = selectedWarmSlot(proof, o.attempt, c, store.mainFile, digest, slots);
        const selected = await exchange("select", { ...match.pair }, "ready-F");
        must(
          selected.admission === match.pair.admission && selected.identity === match.pair.identity,
        );
        must(who && digits(who.birth));
        state = "ready-F";
        control = match.proof;
        return { ...control, processBirth: who.birth };
      });
    },
    finishWriter() {
      return work(async (): Promise<CompletedWriter> => {
        must(state === "ready-F" && control && s && beforeData);
        await serving();
        must(store);
        state = "finishing";
        const msg = await exchange("finish", {}, "seal");
        must(verifyDigest);
        await verifyDigest;
        check();
        must(
          msg.joined === true &&
            typeof msg.b64 === "string" &&
            msg.b64.length <= 2750 &&
            retainedData,
        );
        remoteJoined = true;
        const seal = Buffer.from(msg.b64, "base64");
        must(seal.toString("base64") === msg.b64 && seal.length <= 2048);
        const v: Frame = JSON.parse(seal.toString("utf8")),
          b = await bytes(o.data);
        must(
          Object.keys(v).length === 11 &&
            Object.keys(v).every((k) =>
              [
                "format",
                "attempt",
                "session",
                "mainFile",
                "dev",
                "ino",
                "transportComplete",
                "bytes",
                "sha256",
                "admitted",
                "retained",
              ].includes(k),
            ) &&
            v.format === "sr01-writer-finish-v3" &&
            v.transportComplete === true &&
            v.attempt === o.attempt &&
            v.session === s.session &&
            v.mainFile === store.mainFile &&
            v.dev === o.data.dev &&
            v.ino === o.data.ino &&
            v.bytes === b.length &&
            v.sha256 === hash(b) &&
            v.admitted === beforeData.evidence &&
            v.retained === retainedData.evidence &&
            v.sha256 === retainedData.query.sha256,
        );
        const finalRows = b
          .toString("utf8")
          .trimEnd()
          .split("\n")
          .map((l) => JSON.parse(l) as Frame);
        const g = finalRows.filter((x) => x.kind === "admitted");
        must(
          g.length === 1 &&
            g[0].source === control.source &&
            g[0].actor === control.actor &&
            g[0].generation === control.generation &&
            g[0].request !== control.request &&
            g[0].mainFile === store.mainFile,
        );
        const cs = finalRows.filter(
          (row) =>
            row.kind === "control-decoded" &&
            row.session === s!.session &&
            row.run === control!.run &&
            row.answerDigest === o.controlEvidence.answerSha256,
        );
        must(
          cs.length === 1 &&
            cs[0].seq === control.decodedSlot &&
            cs[0].command === control.commandId &&
            cs[0].event === control.answerEventId &&
            cs[0].actor === control.actor &&
            cs[0].request === control.request &&
            cs[0].source === control.source &&
            finalRows.filter(
              (row) =>
                row.kind === "control-admitted" &&
                row.controlSlot === cs[0].seq &&
                row.source === control!.source,
            ).length === 1,
        );
        const prior = await attest(o.seal, "before");
        must((await size(o.seal)) === 0);
        for (let i = 0; i < seal.length;) {
          check();
          const r = await o.seal.file.write(seal, i, seal.length - i, i);
          must(r.bytesWritten > 0);
          i += r.bytesWritten;
        }
        await o.seal.file.sync();
        must((await bytes(o.seal)).equals(seal));
        const retainedSealSha256 = hash(seal);
        await attest(o.seal, "retained", retainedSealSha256, prior);
        state = "sealed";
        return { descriptor: o.data, seal, retainedSealSha256 };
      });
    },
    // No mapping here. Raw redacted, request-stage only. Missing records never disprove a branch.
    phaseRows() {
      return {
        observations: structuredClone(phases),
        overflow: phaseLost,
        closed: state === "closed",
      };
    },
    closeAfterReturn(r: C) {
      return work(async () => {
        must(
          state === "sealed" &&
            s &&
            control &&
            r.session === s.session &&
            id(r.run) &&
            r.run !== control.run &&
            ref(r.sendRef) &&
            ref(r.terminalRef),
        );
        await serving();
        state = "closing";
        await exchange("close", {}, "closed");
        check();
        state = "closed";
        cancelTimer();
        unlinkLife?.();
        o.signal.removeEventListener("abort", lost);
        return { writerIO: "joined", listener: "detached" } as const;
      });
    },
    // Call after closeAfterReturn, before capture.close/scoring. Only merges this field, never a verdict.
    projectAfterClose(
      plan: StoragePlan,
      w: StorageWindow,
      owners: Pick<RecordOwners, "physical">,
      calibrations: Capture["calibrations"] = o.controlEvidence.capture.calibrations,
    ): Promise<AnswerCommitEvidence> {
      const absent = (): AnswerCommitEvidence => ({
        commits: {},
        omissions: ["answer feed unavailable or outside original deadline"],
        support: {},
      });
      if (state !== "closed" || !s || !store || !retainedData?.query.sha256 || !answerFeed)
        return Promise.resolve(absent());
      if (answerProjection) return answerProjection;
      const end = new AbortController(),
        stop = () => end.abort();
      let clear = () => {};
      try {
        clear = lifetime(o.endNs, stop);
        o.signal.addEventListener("abort", stop, { once: true });
        if (o.signal.aborted) stop();
        end.signal.throwIfAborted();
        const p = answerFeed.project({
          plan,
          w,
          scope: { attempt: o.attempt, session: s.session, key: s.key, mainFile: store.mainFile },
          journal: o.controlEvidence.journal,
          fFile: o.data,
          fSha256: retainedData.query.sha256,
          closed: true,
          signal: end.signal,
          owners,
          calibrations,
          retained: async (d, h) => {
            const prior = answerPlacement;
            must(prior && d === o.controlEvidence.journal);
            end.signal.throwIfAborted();
            const result = await attest(d, "retained", h, prior);
            end.signal.throwIfAborted();
            return result.evidence;
          },
        });
        answerProjection = bounded(track(p), end.signal)
          .then((result) => {
            check();
            return result;
          })
          .catch(absent)
          .finally(() => {
            clear();
            o.signal.removeEventListener("abort", stop);
          });
      } catch {
        clear();
        o.signal.removeEventListener("abort", stop);
        answerProjection = Promise.resolve(absent());
      }
      return answerProjection;
    },
    retention(q: RetentionQuery) {
      return structuredClone(seen.get(key(q)));
    },
    cancel: lost,
    async join() {
      // Use the existing absolute deadline, even after link loss. Never close borrowed FDs on the caller's behalf.
      const timer = new AbortController();
      let cancel = () => {};
      try {
        cancel = lifetime(o.endNs, () => timer.abort());
        await bounded(Promise.allSettled([...local]), timer.signal);
        return {
          parentIO: local.size ? "unknown" : "joined",
          childIO: remoteJoined ? "joined" : "unknown",
          ownedGateway: stopped,
          link: state,
        };
      } catch {
        return {
          parentIO: local.size ? "unknown" : "joined",
          childIO: remoteJoined ? "joined" : "unknown",
          ownedGateway: stopped,
          link: state,
        };
      } finally {
        cancel();
      }
    },
  };
}
