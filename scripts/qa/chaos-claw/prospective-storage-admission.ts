import type { Nomination } from "./healthy-storage-nomination.ts";
import { pressureChoices, type Sample, type Step, type Window } from "./pressure-frontier.ts";

export type Target = Readonly<{
  attempt: string;
  session: string;
  key: string;
  store: string;
  volume: string;
  fsid: string;
  pid: number;
  processBirth: string;
  bootProcess: string;
  mount: string;
  mainFile: string;
  writer: string;
  generation: string;
  inventory: string;
  call: string;
  nonce: string;
}>;
export type PendingCut = Readonly<{
  clock: string;
  attempt: string;
  ref: string;
  nativeHi: number;
  observedAt: number;
  state: "original-pending" | "released" | "unknown";
}>;
export type Accepted = Readonly<{
  receiverRef: string;
  receiverEpoch: string;
  cursor: number;
  message: string;
  account: string;
  room: string;
  rpc: string;
  requestKey: string;
  requestRef: string;
  wireEpoch: number;
}>;
type Before = Readonly<{
  ref: string;
  clock: string;
  window: Window;
  sample: Sample;
  steps: readonly Step[];
  consumedSamples: readonly string[];
}>;
type Offer = Readonly<{
  ref: string;
  kind: "W3";
  cut: string;
  supportReport: string;
  frontierRef: string;
  sampleRef: string;
  step: Step;
  target: Target;
  placement: "disposable-off-team";
  disposableLease: string;
  clock: string;
  expires: number;
  requires: "pre-ack-open-writer";
}>;
type Release = Readonly<{
  ref: string;
  offerRef: string;
  attempt: string;
  lease: string;
  uses: 1;
  clock: string;
  expires: number;
}>;
type Occurrence = Readonly<{
  ref: string;
  phase: "accepted-before-ack";
  offerRef: string;
  releaseRef: string;
  lease: string;
  target: Target;
  accepted: Accepted;
  clock: string;
  earliest: number;
  latest: number;
  binding: "current-open-generation-at-accepted-request";
  openedWriterReceipt: string;
  requestJoinReceipt: string;
}>;
export type W3Claim = Readonly<{
  nomination: Nomination;
  frontierRef: string;
  sampleRef: string;
  step: Readonly<Step>;
  offerRef: string;
  releaseRef: string;
  occurrenceRef: string;
  lease: string;
  openedWriterReceipt: string;
  requestJoinReceipt: string;
  target: Target;
  accepted: Accepted;
  clock: string;
  notAfter: number;
}>;
export type W3Handoff = Readonly<{ claim: W3Claim; spendReceipt: string }>;
export type ChoiceAudit =
  | Readonly<{
      kind: "frozen";
      frontierRef: string;
      offerRef: string;
      releaseRef: string;
      step: string;
    }>
  | Readonly<{ kind: "spend-unconfirmed"; claim: W3Claim }>
  | Readonly<{ kind: "spent"; handoff: W3Handoff }>;

// Trusted controller-owned views, not callbacks hydrated from specimen files. Each view reads
// independently authenticated immutable records already present at the cut; no waits or sensing.
// spend compares the exact claim against live lease, release, occurrence and current generation,
// and burns the one use globally/atomically, including across worker restarts. No physical effect.
// A lost or uncertain reply cannot be retried. The physical controller must validate the returned
// receipt against this exact claim at entry and reject replay or change before any effect.
export type ProspectiveAuthority = Readonly<{
  before(): Before | undefined;
  offers(): readonly Offer[];
  releases(): readonly Release[];
  occurrences(): readonly Occurrence[];
  spend(
    claim: W3Claim,
  ):
    | Readonly<{ receipt: string; offerRef: string; releaseRef: string; occurrenceRef: string }>
    | undefined;
}>;
const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/u.test(v);
const id = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 512;
const positions = [
  "attempt",
  "session",
  "key",
  "store",
  "volume",
  "fsid",
  "pid",
  "processBirth",
  "bootProcess",
  "mount",
  "mainFile",
  "writer",
  "generation",
  "inventory",
  "call",
  "nonce",
] as const;
const requestFields = [
  "receiverRef",
  "receiverEpoch",
  "cursor",
  "message",
  "account",
  "room",
  "rpc",
  "requestKey",
  "requestRef",
  "wireEpoch",
] as const;
function sameTarget(a: Target, b: Target) {
  return (
    positions.every((k) =>
      k === "pid"
        ? Number.isSafeInteger(a[k]) && a[k] > 0 && a[k] === b[k]
        : id(a[k]) && a[k] === b[k],
    ) && /^\d+:[1-9]\d*$/u.test(a.mainFile)
  );
}
function sameRequest(a: Accepted, b: Accepted) {
  return requestFields.every((k) =>
    k === "cursor" || k === "wireEpoch"
      ? Number.isSafeInteger(a[k]) && a[k] >= 0 && a[k] === b[k]
      : id(a[k]) && a[k] === b[k],
  );
}
export class AdmissionGap extends Error {}
function requireOne(v: unknown, gap: string): asserts v {
  if (!v) throw new AdmissionGap(gap);
}
const distinct = (...ids: string[]) => ids.every(digest) && new Set(ids).size === ids.length;

export function selectReleasedStorage(
  owner: ProspectiveAuthority,
  nomination: Nomination,
  target: Target,
  clock: string,
  now: number,
  note: (e: ChoiceAudit) => void,
) {
  const c = nomination.control;
  requireOne(
    c.attempt === target.attempt &&
      c.session === target.session &&
      c.key === target.key &&
      c.pid === target.pid &&
      c.birth === target.processBirth &&
      c.source === target.writer &&
      c.generation === target.generation &&
      c.mainFile === target.mainFile &&
      c.fsid === target.fsid,
    "current C target disagrees with live evidence",
  );
  const before = owner.before();
  requireOne(before, "missing host frontier sample");
  const f = structuredClone(before);
  const offers = structuredClone(owner.offers()),
    releases = structuredClone(owner.releases());
  requireOne(offers.length === 1 && releases.length === 1, "missing or competing W3 offer/release");
  const [o] = offers,
    [r] = releases;
  requireOne(
    o &&
      r &&
      o.kind === "W3" &&
      o.placement === "disposable-off-team" &&
      o.requires === "pre-ack-open-writer" &&
      o.cut === nomination.cut &&
      o.step.id === nomination.choice &&
      o.supportReport === nomination.report &&
      o.frontierRef === f.ref &&
      o.sampleRef === f.sample.ref &&
      distinct(f.ref, o.ref, r.ref, o.disposableLease) &&
      r.uses === 1 &&
      r.offerRef === o.ref &&
      r.lease === o.disposableLease &&
      r.attempt === target.attempt &&
      sameTarget(target, o.target),
    "unbound W3 offer/release",
  );
  const w = f.window,
    s = f.sample;
  requireOne(
    id(clock) &&
      f.clock === clock &&
      o.clock === clock &&
      r.clock === clock &&
      w.attempt === target.attempt &&
      w.volume === target.volume &&
      w.writer === target.writer &&
      w.now <= now &&
      Number.isFinite(now) &&
      Number.isFinite(o.expires) &&
      Number.isFinite(r.expires) &&
      w.receiverAccepted === false &&
      w.pressureHeld === false,
    "not a fresh pre-acceptance frontier",
  );
  const next = pressureChoices(w, s, f.steps, new Set(f.consumedSamples));
  const offeredStep = o.step;
  requireOne(
    next.kind === "choices" &&
      next.from === o.sampleRef &&
      next.options.filter(
        (x) =>
          x.id === offeredStep.id &&
          x.maxMs === offeredStep.maxMs &&
          x.maxDataBytes === offeredStep.maxDataBytes &&
          x.maxMetadataBytes === offeredStep.maxMetadataBytes &&
          x.maxBackingBytes === offeredStep.maxBackingBytes,
      ).length === 1,
    "released step absent from this frontier",
  );
  const notAfter = Math.min(
    o.expires,
    r.expires,
    s.observedAt + w.maxSampleAge,
    w.cutoff - w.safetyMs - offeredStep.maxMs,
  );
  requireOne(now < notAfter, "expired W3 choice");
  const targetCopy = Object.freeze({ ...target }),
    step = Object.freeze({
      id: offeredStep.id,
      maxMs: offeredStep.maxMs,
      maxDataBytes: offeredStep.maxDataBytes,
      maxMetadataBytes: offeredStep.maxMetadataBytes,
      maxBackingBytes: offeredStep.maxBackingBytes,
    });
  note({ kind: "frozen", frontierRef: f.ref, offerRef: o.ref, releaseRef: r.ref, step: step.id });
  let consumed = false;
  return (accepted: Accepted, pending: PendingCut, at: number): W3Handoff => {
    requireOne(!consumed, "choice already closed");
    consumed = true;
    requireOne(
      pending.clock === clock &&
        pending.attempt === c.attempt &&
        pending.ref === accepted.receiverRef &&
        pending.state === "original-pending" &&
        pending.observedAt === pending.nativeHi &&
        accepted.rpc !== c.rpc &&
        accepted.requestKey !== c.run &&
        id(accepted.requestKey) &&
        now <= pending.nativeHi &&
        pending.nativeHi <= at &&
        at < notAfter,
      "replayed or non-pending occurrence",
    );
    const acceptedAt = pending.nativeHi;
    const rows = structuredClone(owner.occurrences());
    const x = rows[0];
    requireOne(
      rows.length === 1 &&
        x &&
        x.phase === "accepted-before-ack" &&
        x.clock === clock &&
        acceptedAt <= x.earliest &&
        x.earliest <= x.latest &&
        x.latest <= at &&
        x.offerRef === o.ref &&
        x.releaseRef === r.ref &&
        x.lease === o.disposableLease &&
        x.binding === "current-open-generation-at-accepted-request" &&
        sameTarget(targetCopy, x.target) &&
        sameRequest(accepted, x.accepted) &&
        distinct(
          f.ref,
          o.ref,
          r.ref,
          o.disposableLease,
          x.ref,
          x.openedWriterReceipt,
          x.requestJoinReceipt,
        ),
      "missing independent pre-ACK occurrence/writer binding",
    );
    const claim = Object.freeze({
      nomination,
      frontierRef: f.ref,
      sampleRef: o.sampleRef,
      step,
      offerRef: o.ref,
      releaseRef: r.ref,
      occurrenceRef: x.ref,
      lease: o.disposableLease,
      openedWriterReceipt: x.openedWriterReceipt,
      requestJoinReceipt: x.requestJoinReceipt,
      target: targetCopy,
      accepted: Object.freeze({ ...accepted }),
      clock,
      notAfter,
    });
    note({ kind: "spend-unconfirmed", claim });
    const spent = owner.spend(claim);
    requireOne(
      spent &&
        distinct(
          f.ref,
          o.ref,
          r.ref,
          o.disposableLease,
          x.ref,
          x.openedWriterReceipt,
          x.requestJoinReceipt,
          spent.receipt,
        ) &&
        spent.offerRef === o.ref &&
        spent.releaseRef === r.ref &&
        spent.occurrenceRef === x.ref,
      "single-use host spend unconfirmed",
    );
    const handoff = Object.freeze({ claim, spendReceipt: spent.receipt });
    note({ kind: "spent", handoff });
    return handoff;
  };
}
